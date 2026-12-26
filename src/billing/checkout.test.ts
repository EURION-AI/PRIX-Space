import {minor, resolveOwner} from './checkout'
import {settlePayment} from './ledger'
import {planKey, PRICING, UPGRADE_PRICE_CENTS, type Region} from './constants'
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
