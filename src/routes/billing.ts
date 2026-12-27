/**
 * PRIX Hardened Billing Routes (Razorpay + PayPal + One-Time Upgrades)
 *
 * Thin registration entry point delegating to:
 *   - `./billing/checkout`          (Razorpay & PayPal checkout, verification, upgrades)
 *   - `./billing/subscription`      (pause / resume / suspend / activate / cancel)
 *   - `./billing/razorpay-webhook`  (Razorpay HMAC webhook handler)
 *   - `./billing/paypal-webhook`    (PayPal signature-verified webhook handler)
 *
 * Lifecycle spec: `docs/billing-cases.md`
 * Webhook config: `docs/billing-config.md`
 */

import {registerCheckoutRoutes} from './billing/checkout'
import {registerPayPalWebhookRoute} from './billing/paypal-webhook'
import {registerRazorpayWebhookRoute} from './billing/razorpay-webhook'
import {registerSubscriptionRoutes} from './billing/subscription'

export function registerBillingRoutes(router: any, logger: {error: (msg: string) => void}): void {
  registerCheckoutRoutes(router, logger)
  registerSubscriptionRoutes(router, logger)
  registerRazorpayWebhookRoute(router, logger)
  registerPayPalWebhookRoute(router, logger)
}
