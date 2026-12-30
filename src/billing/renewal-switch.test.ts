const mockQuery = jest.fn()
const mockClientQuery = jest.fn()
const mockConnect = jest.fn(async () => ({
  query: mockClientQuery,
  release: jest.fn()
}))

jest.mock('../supabase', () => ({
  db: {
    query: (...args: any[]) => mockQuery(...args),
    getPool: () => ({connect: mockConnect})
  }
}))

const mockRazorpayFetch = jest.fn()
const mockGetRazorpayPlan = jest.fn()
jest.mock('./razorpay', () => {
  const actual = jest.requireActual('./razorpay')
  return {
    ...actual,
    razorpayFetch: (...args: any[]) => mockRazorpayFetch(...args),
    getOrCreateRazorpayPlan: (...args: any[]) => mockGetRazorpayPlan(...args)
  }
})

const mockPayPalFetch = jest.fn()
const mockGetPayPalPlan = jest.fn()
jest.mock('./paypal', () => ({
  paypalFetch: (...args: any[]) => mockPayPalFetch(...args),
  getOrCreatePayPalPlan: (...args: any[]) => mockGetPayPalPlan(...args)
}))

import {RazorpayRequestError} from './razorpay'
import {schedulePostUpgradeRenewal} from './renewal-switch'

beforeEach(() => {
  jest.clearAllMocks()
  mockClientQuery.mockResolvedValue({rows: [], rowCount: 1})
})

function baseRow(overrides: Record<string, any> = {}) {
  return {
    plan: 'pro_plus',
    subscription_id: 'sub_123',
    subscription_provider: 'razorpay',
    subscription_status: 'active',
    renewal_switch_status: null,
    renewal_switch_plan: null,
    renewal_approval_url: null,
    sub_quote_id: 'quote_1',
    base_plan: 'pro',
    base_region: 'IN',
    base_amount: 49900,
    base_currency: 'INR',
    scheduled_plan: null,
    ...overrides
  }
}

test('Razorpay card subscription schedules plan change at cycle_end', async () => {
  mockQuery.mockResolvedValueOnce({rows: [baseRow()]})
  mockGetRazorpayPlan.mockResolvedValueOnce('plan_rzp_pro_plus')
  mockRazorpayFetch.mockResolvedValueOnce({id: 'sub_123'})

  const res = await schedulePostUpgradeRenewal(42, 'razorpay', 'sub_123', 'pro_plus', 'IN')
  expect(res).toEqual({status: 'scheduled', plan: 'pro_plus'})
  expect(mockRazorpayFetch).toHaveBeenCalledWith(
    '/subscriptions/sub_123',
    'PATCH',
    {plan_id: 'plan_rzp_pro_plus', schedule_change_at: 'cycle_end'}
  )
  const calls = mockClientQuery.mock.calls.map(c => String(c[0]))
  expect(calls.some(q => q.includes("renewal_switch_status = 'scheduled'"))).toBe(true)
  expect(calls.some(q => q.includes('SET scheduled_plan = $2'))).toBe(true)
})

test('Razorpay UPI mandate cancels at cycle end and marks manual_required', async () => {
  mockQuery.mockResolvedValueOnce({rows: [baseRow()]})
  mockGetRazorpayPlan.mockResolvedValueOnce('plan_rzp_team')
  mockRazorpayFetch
    .mockRejectedValueOnce(new RazorpayRequestError('subscriptions cannot be updated when payment mode is UPI', 400))
    .mockResolvedValueOnce({id: 'sub_123', status: 'active'})

  const res = await schedulePostUpgradeRenewal(42, 'razorpay', 'sub_123', 'team', 'IN')
  expect(res).toEqual({status: 'manual_required', plan: 'team', error: 'upi_mandate_fixed_amount'})
  expect(mockRazorpayFetch).toHaveBeenNthCalledWith(
    2,
    '/subscriptions/sub_123/cancel',
    'POST',
    {cancel_at_cycle_end: 1}
  )
  const calls = mockClientQuery.mock.calls.map(c => String(c[0]))
  expect(calls.some(q => q.includes("renewal_switch_status = 'manual_required'"))).toBe(true)
})

test('PayPal revise returning approval link stores approval_required safely', async () => {
  mockQuery.mockResolvedValueOnce({
    rows: [baseRow({subscription_provider: 'paypal', base_region: 'US', base_amount: 599, base_currency: 'USD'})]
  })
  mockGetPayPalPlan.mockResolvedValueOnce('P-PROPLUS')
  mockPayPalFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    data: {
      plan_id: 'P-PROPLUS',
      links: [{rel: 'approve', href: 'https://www.sandbox.paypal.com/webapps/billing/subscriptions/update?ba_token=BA-1'}]
    }
  })

  const res = await schedulePostUpgradeRenewal(42, 'paypal', 'sub_123', 'pro_plus', 'US')
  expect(res.status).toBe('approval_required')
  expect(res.approvalUrl).toContain('sandbox.paypal.com')
})

test('PayPal revise without approval link schedules automatically', async () => {
  mockQuery.mockResolvedValueOnce({
    rows: [baseRow({subscription_provider: 'paypal', base_region: 'US', base_amount: 599, base_currency: 'USD'})]
  })
  mockGetPayPalPlan.mockResolvedValueOnce('P-PROPLUS')
  mockPayPalFetch.mockResolvedValueOnce({ok: true, status: 200, data: {plan_id: 'P-PROPLUS', links: []}})

  const res = await schedulePostUpgradeRenewal(42, 'paypal', 'sub_123', 'pro_plus', 'US')
  expect(res).toEqual({status: 'scheduled', plan: 'pro_plus', approvalUrl: null})
})

test('PayPal transient 503 marks pending_retry without cancelling subscription', async () => {
  mockQuery.mockResolvedValueOnce({
    rows: [baseRow({subscription_provider: 'paypal', base_region: 'US', base_amount: 599, base_currency: 'USD'})]
  })
  mockGetPayPalPlan.mockResolvedValueOnce('P-TEAM')
  mockPayPalFetch.mockResolvedValueOnce({ok: false, status: 503, data: {}})

  const res = await schedulePostUpgradeRenewal(42, 'paypal', 'sub_123', 'team', 'US')
  expect(res.status).toBe('pending_retry')
  expect(mockPayPalFetch).toHaveBeenCalledTimes(1)
})

test('skips duplicate call when already scheduled for the same target plan', async () => {
  mockQuery.mockResolvedValueOnce({
    rows: [baseRow({renewal_switch_status: 'scheduled', renewal_switch_plan: 'pro_plus'})]
  })
  const res = await schedulePostUpgradeRenewal(42, 'razorpay', 'sub_123', 'pro_plus', 'IN')
  expect(res).toEqual({status: 'scheduled', plan: 'pro_plus', approvalUrl: null})
  expect(mockRazorpayFetch).not.toHaveBeenCalled()
})
