# Casaio Phase 5.2 — Cancellation and Refund Integrity Remediation

**Date:** 2026-12-07

**Scope:** Generic admin order status corrections, refund webhook integrity, and carrier-delivery cancellation gates. Customer return requests were not implemented.

## Findings and root causes

1. `src/app/api/admin/orders/[id]/route.ts` previously accepted any `OrderStatus` and wrote it directly. This let an admin mark an order `cancelled` without reserving/refunding payment or restoring inventory, or mark it `delivered` without carrier evidence.
2. The Razorpay webhook’s legacy refund fallback previously matched payment and refund IDs but did not validate refund amount/currency against the Casaio order total before writing `refunded` and cancelling/restocking the order.
3. Customer cancellation checked order and item fulfilment status but did not read the separate `shipments` collection, where the trusted carrier delivery marker is stored.

## Implemented protections

### Admin order status

- Generic status updates now run transactionally and are restricted to `pending`, `confirmed`, `processing`, `shipped`, and `out_for_delivery`.
- `cancelled` and `delivered` are reserved for their authoritative workflows and receive HTTP 409 from the generic endpoint. Already terminal orders cannot be changed through this endpoint.
- `shipped` and `out_for_delivery` corrections require every active item in a multi-supplier order to have reached the corresponding fulfilment state.
- The admin order UI no longer offers `cancelled` or `delivered` as generic choices; existing terminal values remain visible as disabled workflow-controlled values.
- The route still requires an active, current-policy-accepted admin session. No role or authentication checks were weakened.

No admin cancellation replacement was added. The existing cancellation endpoint is customer-owned, so administrators must direct the customer to that workflow or support. There is no safe admin-operated cancellation workflow in the current code; generic cancellation fails closed.

### Refund webhook

- Razorpay webhook signature verification remains unchanged.
- The durable refund-attempt path continues to require the stored active attempt, order/payment/refund ID association, exact attempt amount, and INR currency. Mismatches are preserved for review and never finalize an order.
- The legacy path now requires a positive integer paise amount, INR currency, a matching saved refund ID and Razorpay payment ID, and the expected full amount derived from stored `pricing.totalAmount` using the existing rupees-to-paise conversion.
- It requires a persisted `payment.refundedAmountPaise` value to establish the remaining balance; older rows without that evidence are left in reconciliation. It rejects refunds above the remaining balance. A verified full refund records the cumulative paise amount. Duplicate full events do not repeat inventory restoration; a late failure cannot downgrade a processed refund.
- A valid partial legacy event within the remaining balance is recorded once in the server-only `refundWebhookReview` collection, adds its processed amount to `payment.refundedAmountPaise`, and sets payment reconciliation open. It does not mark the order fully refunded/cancelled or restore stock. Supplier assignment and fulfilment are blocked while payment reconciliation is required.
- Invalid, unmatched, unrelated, wrong-currency, wrong-amount, and over-balance legacy events are preserved for investigation. An event not confidently tied to the saved refund reservation does not change payment or order status.
- The browser cannot supply refund amounts, statuses, or provider identifiers.

Partial refunds remain a reconciliation-only path. Casaio has no partial-refund request workflow or operator UI for `refundWebhookReview`; do not issue another refund from the application. An authorized operator must inspect the server-only review record and confirm the provider state through the approved Razorpay Dashboard/Support process. A separate reviewed feature is needed before partial refunds can be finalized automatically.

### Shipment-aware cancellation

- Customer cancellation reads all shipment records for the order inside the same Firestore transaction that reserves or completes cancellation. Any shipment with `status: delivered` or a non-empty `carrierConfirmedDeliveredAt` blocks a new cancellation.
- Supplier-maintained `trackingDetails.deliveredAt` is not used as carrier delivery evidence.
- The prepaid refund-attempt reservation checks shipment delivery. If carrier delivery arrives after a refund was reserved but before its processed webhook is finalized, the payment is recorded as refunded but cancellation/inventory restoration is left in reconciliation; stock is not restored and the order is not falsely cancelled.
- Multiple shipments are checked at the whole-order boundary. A carrier-confirmed delivered shipment blocks whole-order cancellation; partial item cancellation remains unsupported.
- Shiprocket webhook authentication was not changed. The shipment marker is trusted only when written by the existing authenticated, AWB-matched webhook path. Existing provider-account/authentication limitations remain as described in the earlier audit.

## Refund-failure recovery limitation

Provider-confirmed failed durable attempts remain terminal. No retry/refund submission path was added. The existing admin payment-reconciliation workflow verifies existing provider records and never submits a refund. Support should not trigger another refund based on timeout or missing response; an operator must first verify the provider’s payment/refund balance and escalate any required manual correction under the approved finance procedure. Automatic or customer-triggered retries remain blocked until a separately reviewed idempotent design exists.

## Files changed

- `src/app/api/admin/orders/[id]/route.ts`
- `src/app/(admin)/admin/orders/page.tsx`
- `src/app/api/admin/orders/assignments/route.ts`
- `src/app/api/admin/orders/[id]/assignments/route.ts`
- `src/app/api/orders/[orderId]/cancel/route.ts`
- `src/app/api/payment/webhook/route.ts`
- `src/app/api/seller/orders/[orderId]/fulfillment/route.ts`
- `src/lib/orders/admin-status-override.ts`
- `src/lib/orders/admin-status-override.test.mjs`
- `src/lib/orders/admin-status-route.test.mjs`
- `src/lib/orders/assignment-route.test.mjs`
- `src/lib/orders/fulfillment-route.test.mjs`
- `src/lib/orders/fulfillment-validation.ts`
- `src/lib/orders/fulfillment-validation.test.mjs`
- `src/lib/payment/refund-attempts.ts`
- `src/lib/payment/refund-attempts.test.mjs`
- `src/lib/payment/refund-lifecycle.test.mjs`
- `src/lib/shipments/carrier-delivery.ts`
- `src/lib/shipments/carrier-delivery.test.mjs`
- `src/types/order.ts`
- `docs/customer-returns-refunds-phase-5.2.md`

## Validation

Focused tests passed: 110 tests, 0 failures, 0 skipped across admin status routes/helpers, supplier assignment and fulfilment, refund-attempt lifecycle, cancellation, payment reconciliation, and carrier-delivery helpers. TypeScript (`tsc --noEmit`) passed. Targeted ESLint passed. `git diff --check` passed on the changed tracked files; new-file whitespace was checked separately.

The Firestore Rules emulator could not be started: Firebase CLI exited with `EPERM` while opening the user's protected `firebase-tools.json` under the external user config directory. No permissions were bypassed. Firestore Rules were not changed in this phase, and emulator tests therefore remain unverified.

No live Razorpay or Shiprocket call, production data change, deployment, staging, or commit was performed.

## Remaining production risks

- The legacy refund review queue is not surfaced in the admin UI.
- Historical legacy orders without `payment.refundedAmountPaise` cannot prove their remaining balance; their refund webhook is preserved and left in reconciliation rather than finalized automatically.
- The app still has no customer return-request flow, return-window enforcement, partial-refund submission or refund-failure retry.
- There is no admin-owned cancellation workflow; generic status override intentionally cannot cancel.
- Full carrier delivery and provider evidence remain dependent on the existing Shiprocket webhook authentication and mapping configuration. No production settings were inspected or changed in this phase.
