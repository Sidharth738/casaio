# Casaio Phase 5.2.1 — Admin cancellation and legacy refund review

## Scope and files

This phase adds an admin cancellation queue and a legacy refund webhook review queue. It does not implement customer returns, create a separate refund retry mechanism, or alter order pricing.

Changed files:

- `src/app/api/orders/[orderId]/cancel/route.ts` — customer endpoint now delegates to shared cancellation services.
- `src/lib/orders/cancellation-refund.ts` — existing verified/idempotent Razorpay cancellation refund path, reusable by the admin route.
- `src/lib/orders/cancellation-cod.ts` — existing COD cancellation transaction, reusable for historical COD orders.
- `src/lib/payment/refund-attempts.ts` — stores cancellation actor/reason metadata when a refund attempt is first reserved.
- `src/app/api/admin/orders/[orderId]/cancel/route.ts` — admin-only preview and cancellation operation with required reason and idempotency key.
- `src/app/api/admin/orders/cancellations/route.ts` — admin-only candidate queue and item-state projection.
- `src/lib/orders/admin-cancellation.ts` — shared conservative eligibility predicate.
- `src/app/(admin)/admin/cancellations/page.tsx` — review item/supplier/status states and submit a cancellation reason.
- `src/app/api/admin/refund-webhook-review/route.ts` — admin-only listing and note recording for unresolved signed-webhook events.
- `src/lib/payment/refund-webhook-review.ts` — version-checked append-only review history and state projection.
- `src/app/(admin)/admin/refund-webhook-review/page.tsx` and `src/app/(admin)/admin/layout.tsx` — review UI and navigation.
- `src/lib/orders/admin-cancellation.test.mjs`, `src/lib/orders/admin-cancellation-route.test.mjs`, `src/lib/orders/coupon-cancellation-route.test.mjs`, `src/lib/payment/refund-attempts.test.mjs`, `src/lib/payment/refund-webhook-review.test.mjs`, `tests/firestore.rules.test.mjs` — focused coverage and browser access-denial assertions.

## Admin cancellation

Both admin endpoints require an active admin session through `requireServerRole`. The candidate list is limited to pending/confirmed orders and displays each item's title, supplier label, quantity, and fulfilment state before confirmation. POST requires a 10–500 character reason and an `Idempotency-Key`.

Cancellation eligibility is checked server-side and again by the existing cancellation transaction/reservation. Every item must remain before supplier work; any assigned/accepted/processing/packed/dispatched item blocks the whole order. Carrier-confirmed delivery blocks cancellation. A supplier-entered delivery status alone is not carrier evidence. Payment must be captured Razorpay or historical pending COD, with no open payment reconciliation. Multi-supplier orders are handled as one conservative unit: if any item has started, the whole order is blocked.

Razorpay cancellation reuses the existing single durable refund-attempt and frozen provider request/idempotency key. The admin route can invoke the provider operation only when an administrator submits the action; no provider request was made during this implementation. Uncertain outcomes remain in the refund reconciliation workflow. COD cancellation uses the existing inventory/coupon transaction and is retained only for historical compatibility. No generic order-status update path was changed.

An immutable `adminCancellationActions` subcollection record stores the administrator UID, reason, previous order/payment/cancellation state, and server timestamp. On first Razorpay attempt reservation, order cancellation metadata also records the actor. The frozen Razorpay request notes continue to use their original value to avoid changing provider request identity.

## Legacy refund review

The queue reads the existing `refundWebhookReview` evidence records and shows the stored event, masked payment/refund references, recorded amount/currency/status, reason, timestamp, and order reference when mapped. A remaining amount is shown only when the linked order's payment ID matches and the existing cumulative `refundedAmountPaise` plus total amount are valid; otherwise it is explicitly unavailable.

Review notes are stored separately in immutable `refundWebhookReviewActions` documents. `refundWebhookReviewState` is a small versioned pointer updated transactionally. The source event is not modified. The only supported outcome is `reviewed_unresolved`; the UI cannot classify a refund as paid/failed, change financial fields, invoke Razorpay, or retry a refund. `expectedVersion` prevents concurrent reviewers from overwriting a newer action.

## Authorization and rules

Server routes use active admin authorization. Firestore Admin SDK is used for financial writes. Browser access to source review evidence, review state/actions, and cancellation audit records remains denied by the existing Firestore default-deny rules; no rules relaxation or production settings change was made. Added Rules tests assert that customer, seller, and admin browser clients cannot read or write those server-only records.

## Validation and limitations

- TypeScript: passed (`npm.cmd exec -- tsc --noEmit`).
- Targeted ESLint: passed after fixes.
- Focused tests: 81 passed across cancellation eligibility/routes, COD coupon cancellation, durable refund attempts, refund webhook lifecycle, and legacy review history. Node 22.16.0 initially failed in `uv_os_get_passwd` during TSX startup; a temporary external test-only preload selected TSX's temp folder without changing OS permissions, then was removed.
- Firestore Rules emulator: attempted from an isolated temporary directory; Firebase CLI stopped at startup with `EPERM` reading `C:\Users\sidha\.config\configstore\firebase-tools.json`. No permission workaround or user config change was made. Rules emulator behavior remains unverified.
- Scoped `git diff --check` on changed tracked source/test files: passed. Whole-tree `git diff --check` reports a trailing blank line in the pre-existing modified `firestore-debug.log`; it was left untouched as required.

No live Razorpay or Shiprocket call, refund submission, production order cancellation, migration, deployment, staging, or commit was performed. `.env.local` and `firestore-debug.log` were not opened or edited by this phase.

Remaining limitation: customers/admins cannot use this workflow to cancel a partially supplier-processed or carrier-delivered order; these require a separately defined return/support process. An uncertain refund must be handled through the existing admin refund reconciliation screen. Emulator security results require a safe isolated log/config arrangement before they can be claimed.
