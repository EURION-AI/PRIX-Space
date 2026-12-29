import {minor, resolveOwner} from './checkout'
import {settlePayment} from './ledger'
import {
  planKey,
  PRICING,
  UPGRADE_PRICE_CENTS,
  VALID_UPGRADE_PAIRS,
  getUpgradeAmountMinor,
  getUpgradeTag,
  parseUpgradeTag,
  type Region
} from './constants'
import {assertUpgradeEligible} from './security'
import {readFileSync, existsSync} from 'node:fs'
import {resolve} from 'node:path'
import ts from 'typescript'

test.each([
  ['450', 'JPY', 450],
  ['450.00', 'JPY', 450],
  ['2.99', 'USD', 299],
  ['3.5', 'USD', 350]
])('minor %s %s', (value, currency, expected) => {
  expect(minor(value, String(currency))).toBe(expected)
})
test.each(['NaN', '0', '-1', '4.1', '4.001', '1e5', '1.2.3'])('invalid yen %s', v =>
  expect(() => minor(v, 'JPY')).toThrow()
)
test.each([[], [{github_id: 1}, {github_id: 2}]])('owner resolution fails closed %#', async (...rows) => {
  await expect(resolveOwner({query: async () => ({rows})}, 'paypal', 'I')).rejects.toThrow()
})
test('duplicate ledger identity cannot grant access even after pruning', async () => {
  const query = jest
    .fn()
    .mockResolvedValueOnce({rows: [{}]})
    .mockResolvedValueOnce({
      rows: [{status: 'pending', amount: 450, currency: 'JPY', kind: 'subscription', plan: 'starter'}]
    })
    .mockResolvedValueOnce({rowCount: 0})
    .mockResolvedValueOnce({rowCount: 1})
  expect(await settlePayment({query}, 'paypal', 1, 'I', 'sale', 450, 'JPY', new Date())).toBe(false)
  expect(query.mock.calls.some(([s]) => s.trim().startsWith('UPDATE'))).toBe(false)
})
test('upgrade changes tier without changing renewal or granting another period', async () => {
  const query = jest
    .fn()
    .mockResolvedValueOnce({
      rows: [
        {
          plan: 'starter',
          subscription_id: 's',
          subscription_provider: 'paypal',
          plan_expires_at: new Date(Date.now() + 86400000)
        }
      ]
    })
    .mockResolvedValueOnce({
      rows: [
        {
          id: 'q',
          status: 'pending',
          amount: 450,
          currency: 'JPY',
          kind: 'upgrade',
          plan: 'pro',
          parent_subscription: 's'
        }
      ]
    })
    .mockResolvedValue({rowCount: 1})
  await settlePayment({query}, 'paypal', 1, 'order', 'capture', 450, 'JPY', undefined, true)
  const update = query.mock.calls.find(([s]) => s.startsWith('UPDATE users'))
  expect(update?.[1][0]).toBe('pro')
  expect(update?.[0]).not.toMatch(/plan_expires_at|subscription_id/)
})
test.each(VALID_UPGRADE_PAIRS)('valid upgrade pair %p computes exact positive difference across all regions', ({from, to}) => {
  expect(assertUpgradeEligible(from, to).ok).toBe(true)
  expect(parseUpgradeTag(getUpgradeTag(from, to))).toEqual({from, to})
  for (const region of Object.keys(PRICING) as Region[]) {
    const diff = getUpgradeAmountMinor(from, to, region)
    expect(diff).toBe(PRICING[region][to].price - PRICING[region][from].price)
    expect(diff!).toBeGreaterThan(0)
  }
})
test('rejects same-tier, downgrade, and free-tier upgrades', () => {
  expect(assertUpgradeEligible('free', 'pro').ok).toBe(false)
  expect(assertUpgradeEligible('pro', 'pro').ok).toBe(false)
  expect(assertUpgradeEligible('pro_plus', 'pro').ok).toBe(false)
  expect(assertUpgradeEligible('team', 'starter').ok).toBe(false)
  expect(getUpgradeAmountMinor('pro', 'starter', 'IN')).toBeNull()
  expect(parseUpgradeTag('pro_to_starter')).toBeNull()
})
test('settlePayment supports pro -> pro_plus and rejects mismatched from_plan', async () => {
  const query = jest
    .fn()
    .mockResolvedValueOnce({
      rows: [
        {
          plan: 'pro',
          subscription_id: 'sub_p',
          subscription_provider: 'razorpay',
          subscription_status: 'active',
          plan_started_at: new Date(Date.now() - 10000),
          plan_expires_at: new Date(Date.now() + 86400000)
        }
      ]
    })
    .mockResolvedValueOnce({
      rows: [
        {
          id: 'q_pp',
          status: 'pending',
          amount: 25000,
          currency: 'INR',
          kind: 'upgrade',
          from_plan: 'pro',
          plan: 'pro_plus',
          parent_subscription: 'sub_p',
          created_at: new Date()
        }
      ]
    })
    .mockResolvedValue({rowCount: 1})
  await settlePayment({query}, 'razorpay', 1, 'ord_1', 'pay_1', 25000, 'INR', undefined, true)
  const update = query.mock.calls.find(([s]) => s.startsWith('UPDATE users'))
  expect(update?.[1][0]).toBe('pro_plus')
  expect(update?.[0]).not.toMatch(/plan_expires_at|subscription_id/)

  // Mismatched source plan must throw
  const badQuery = jest
    .fn()
    .mockResolvedValueOnce({
      rows: [
        {
          plan: 'pro_plus',
          subscription_id: 'sub_p',
          subscription_provider: 'razorpay',
          subscription_status: 'active',
          plan_started_at: new Date(Date.now() - 10000),
          plan_expires_at: new Date(Date.now() + 86400000)
        }
      ]
    })
    .mockResolvedValueOnce({
      rows: [
        {
          id: 'q_bad',
          status: 'pending',
          amount: 110000,
          currency: 'INR',
          kind: 'upgrade',
          from_plan: 'pro',
          plan: 'team',
          parent_subscription: 'sub_p',
          created_at: new Date()
        }
      ]
    })
    .mockResolvedValue({rowCount: 1})
  await expect(
    settlePayment({query: badQuery}, 'razorpay', 1, 'ord_2', 'pay_2', 110000, 'INR', undefined, true)
  ).rejects.toThrow('Upgrade period ended')
})
const frontend = resolve(process.env.PRIX_FRONTEND_DIR || '../prix-frontend-old', 'src/lib/pricing.ts')
if (existsSync(frontend) || process.env.PRIX_FRONTEND_DIR) {
  test('all frontend prices, currencies and upgrade labels match provider units', () => {
    const moduleExports: any = {}
    const code = ts.transpileModule(readFileSync(frontend, 'utf8'), {
      compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}
    }).outputText
    require('node:vm').runInNewContext(code, {exports: moduleExports})
    expect(moduleExports.PRICING).toEqual(PRICING)
    for (const region of Object.keys(PRICING) as Region[]) {
      const value = moduleExports.UPGRADE_PRICE[region].replace(/[^0-9.]/g, '')
      expect(minor(value, PRICING[region].pro.currency)).toEqual(UPGRADE_PRICE_CENTS[region])
      expect(planKey('paypal', 'pro', region)).toContain(String(PRICING[region].pro.price))
    }
  })
}
