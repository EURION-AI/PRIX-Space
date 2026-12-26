# PRIX Billing Lifecycle & Edge Cases Specification

This document is the single source of truth for subscription lifecycle handling, payment provider edge cases, idempotency rules, and database invariants across **Razorpay** and **PayPal**.

## 1. Subscription State Machine

```mermaid
stateDiagram-v2
    [*] --> none
    none --> pending: checkout initiated / authenticated
    pending --> active: verify-payment / subscription.activated / charged
    active --> paused: user pause / subscription.paused / SUSPENDED
    paused --> active: user resume / subscription.resumed / RE-ACTIVATED
    active --> past_due: payment failed / subscription.pending / SALE.DENIED
    past_due --> active: retry succeeds (charged / SALE.COMPLETED)
    past_due --> halted: retries exhausted (subscription.halted)
    active --> cancel_at_period_end: user requests cancel
    paused --> cancel_at_period_end: user requests cancel
    cancel_at_period_end --> cancelled: provider confirms CANCELLED
    active --> cancelled: provider-side cancel (dashboard/bank)
    halted --> expired: plan_expires_at passes
    cancelled --> expired: plan_expires_at passes
    cancel_at_period_end --> expired: plan_expires_at passes
    expired --> active: user starts a new subscription
    cancel_at_period_end --> active: user re-subscribes (preserves remaining days)
    cancelled --> active: user re-subscribes (preserves remaining days)
    halted --> active: user re-subscribes
```

### Column Semantics (`public.users`)
| Column | Purpose |
|---|---|
| `plan` | Effective entitlement tier (`free`, `starter`, `pro`, `pro_plus`, `team`) |
| `subscription_id` | Provider subscription ID — **retained** on cancel/halt so late webhooks match accurately and support can trace disputes |
| `subscription_provider` | `razorpay`, `paypal`, or `reward` |
| `subscription_status` | Exact lifecycle state (`none`, `pending`, `active`, `paused`, `past_due`, `cancel_at_period_end`, `cancelled`, `halted`, `expired`) |
| `cancel_at_period_end` | `TRUE` when user retains access until `plan_expires_at` and will NOT auto-renew |
| `paused_at` | Timestamp when subscription entered `paused` / `SUSPENDED` |
| `last_payment_error` | Latest failure/dispute summary (safe short string, cleared on successful charge) |
| `plan_started_at` | Start of current plan activation |
| `plan_expires_at` | End of paid entitlement window (always extended via `GREATEST(COALESCE(plan_expires_at, NOW()), NOW()) + INTERVAL '30 days'`) |
| `queued_plan` | Affiliate reward plan queued to activate when the current paid period expires |

---

## 2. Full Edge-Case Matrix

### A. Start, Verify & Duplicate Delivery Races
1. **Verify endpoint + Webhook race (double-count & +60 days)**
   - *Risk:* First checkout hits both `/razorpay/verify-payment` and `subscription.charged` webhook. Different `event_id` keys would insert two `revenue_events` and add 60 days instead of 30.
   - *Fix:* Unified idempotency key (`rzp_pay_<payment_id>` on Razorpay; `pp_sale_<sale_id>` on PayPal) **plus** partial unique index `(provider, provider_payment_id)` on `revenue_events`.
2. **Duplicate webhook retries**
   - *Risk:* Provider retries on timeout/5xx.
   - *Fix:* Atomic `INSERT INTO processed_webhooks ... ON CONFLICT (event_id) DO NOTHING RETURNING event_id` inside the same Postgres transaction.
3. **Out-of-order webhooks (e.g., `subscription.charged` before `subscription.activated`)**
   - *Fix:* Both `charged` and `activated` safely promote status to `active` and clear `paused_at` / `last_payment_error`.
4. **Checkout started, never completed (abandoned checkout)**
   - *Fix:* No `users` mutation happens on `/checkout`. Only `verify-*` or verified webhooks mutate entitlements.

### B. Pause, Resume, Cancel & Restart Cycles
5. **Start → Pause → Resume**
   - `subscription.paused` / `BILLING.SUBSCRIPTION.SUSPENDED`: sets `subscription_status = 'paused'`, `paused_at = NOW()`. Keeps `plan` & `plan_expires_at` untouched (user already paid for current cycle).
   - `subscription.resumed` / `BILLING.SUBSCRIPTION.RE-ACTIVATED` / `ACTIVATED`: sets `subscription_status = 'active'`, `paused_at = NULL`, `cancel_at_period_end = FALSE`.
   - Pause/resume endpoints verify ownership, provider match, and status before calling Razorpay/PayPal.
6. **Start → Cancel (at cycle end)**
   - Calls provider cancel (`cancel_at_cycle_end: 1` for Razorpay; `/cancel` for PayPal).
   - Sets `subscription_status = 'cancel_at_period_end'`, `cancel_at_period_end = TRUE`.
   - **Retains** `subscription_id` & `subscription_provider` so support/webhooks still match.
7. **Cancel → Start again before `plan_expires_at`**
   - Allowed when `subscription_status` is `cancel_at_period_end`, `cancelled`, `halted`, `expired`, or `none`.
   - New activation extends `plan_expires_at` from `GREATEST(COALESCE(plan_expires_at, NOW()), NOW()) + 30 days` so remaining paid time is **never lost**.
8. **Double-billing prevention (Start while already active/paused/past_due)**
   - Checkout routes return **`409 Conflict`** if the user already has a live `subscription_id` in status `active`, `paused`, or `past_due` (and `plan_expires_at` is in the future).
   - Users must cancel their current subscription before starting a new one (or use `/subscription/upgrade` for Starter → Pro).
9. **Stale webhook from Sub A clobbering Sub B**
   - *Risk:* User cancels Sub A, buys Sub B, then delayed `cancelled`/`halted`/`suspended`/`expired` arrives for Sub A.
   - *Fix:* Every lifecycle webhook update checks `AND (subscription_id IS NULL OR subscription_id = $subId)`. Sub A's late webhook is logged/ignored for `users` and never touches Sub B.
10. **Cancel → Expired user who never visits the frontend**
    - *Risk:* If expiry only ran in `GET /api/auth/user`, expired users could keep triggering PR reviews via GitHub webhooks forever.
    - *Fix:* Both `src/routes/auth.ts` AND `src/eligibility.ts` call the same expiry check/downgrade logic (`plan_expires_at <= NOW()`). Promotes `queued_plan` if present, otherwise downgrades to `free`, resets `ai_budget_cap_usd = 0`, `subscription_status = 'expired'`.

### C. Upgrades, Renewals & Multi-Tier Integrity
11. **PayPal monthly renewals (`PAYMENT.SALE.COMPLETED`)**
    - *Risk:* Previously unhandled, causing paying PayPal users to expire after 30 days.
    - *Fix:* Handles `PAYMENT.SALE.COMPLETED`, resolves user via `billing_agreement_id` or `custom_id`, extends `plan_expires_at` by 30 days (`GREATEST`), updates `usage_limit_cap` and `ai_budget_cap_usd`, clears `last_payment_error`, and logs `subscription_renewed`.
12. **One-time `starter → pro` upgrade followed by Razorpay renewal**
    - *Risk:* Old Starter subscription's `notes.plan` is `'starter'`. Next `subscription.charged` would silently downgrade the user back to Starter.
    - *Fix:* Renewal handler locks the row (`FOR UPDATE`), ranks tiers (`free < starter < pro < pro_plus < team`), and preserves the higher existing plan when `currentRank > webhookPlanRank` (if user is still within their paid window).
13. **Plan tier enforcement (`pro_plus` & `team`)**
    - *Risk:* `eligibility.ts` previously only handled `free`, `starter`, `pro` and let `pro_plus`/`team` fall through with no cap or budget check.
    - *Fix:* Explicit `pro_plus` (1,500/mo) and `team` (3,000/mo) branches with `evaluateBudgetMode()`.
14. **Cross-provider cancellation / mismatch**
    - Attempting to cancel/pause/resume a PayPal subscription on Razorpay endpoints (or vice versa) returns `400 Bad Request`.
15. **Security guards on checkout & verify**
    - Constant-time HMAC verification for Razorpay payments, orders, and webhooks.
    - PayPal webhook signature verification via `/v1/notifications/verify-webhook-signature`.
    - Owner check (`notes.userId` / `custom_id`) blocks IDOR hijacking.
    - Provider `plan_id` match blocks plan spoofing.
    - Redirect allowlist blocks open redirects on PayPal `return_url` / `cancel_url`.

### D. Payment Failures, Refunds & Disputes
16. **Failed payment / Dunning (`payment.failed`, `subscription.pending`, `PAYMENT.SALE.DENIED`, `BILLING.SUBSCRIPTION.PAYMENT.FAILED`)**
    - Sets `subscription_status = 'past_due'`, records short `last_payment_error`, and inserts a `payment_failed` event into `revenue_events` (`amount = 0` or metadata holds attempted amount).
    - If a retry later succeeds (`subscription.charged` / `PAYMENT.SALE.COMPLETED`), status returns to `active` and `last_payment_error` clears.
17. **Retries exhausted (`subscription.halted`)**
    - Sets `subscription_status = 'halted'`, `cancel_at_period_end = TRUE`. User keeps any remaining paid days until `plan_expires_at`, then downgrades to `free`.
18. **Refunds (`refund.created`, `refund.processed`, `PAYMENT.SALE.REFUNDED`)**
    - Logged in `revenue_events` as `refund_issued` with negative amount (deduplicated via `provider_payment_id` = `refund_<id>`) for accurate net revenue reporting. Does not auto-nuke `plan` without explicit policy so support can review partial vs. full refunds.
19. **Chargebacks / Disputes (`payment.dispute.created`, `PAYMENT.SALE.REVERSED`)**
    - Logged in `revenue_events` as `chargeback_received` (deduplicated via `provider_payment_id`) and sets `last_payment_error = 'dispute_opened'`.

### E. Provider-Specific Quirks
20. **Razorpay `total_count: 120` completion (`subscription.completed`)**
    - Treated identically to `cancelled` (`cancel_at_period_end = TRUE`, `subscription_status = 'cancelled'`).
21. **PayPal `billing_agreement_id` vs `custom_id`**
    - On `PAYMENT.SALE.COMPLETED`, PayPal often omits `custom_id` on renewal sales and only sends `billing_agreement_id`. Handler resolves the user by `subscription_id = billing_agreement_id` as the primary lookup and `custom_id` as fallback.
22. **Razorpay signature mismatch (`order_id|payment_id` vs `payment_id|subscription_id`)**
    - Separate HMAC helpers prevent accidental cross-use.
