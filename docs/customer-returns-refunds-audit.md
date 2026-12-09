# Casaio Phase 5.1 — Customer Returns & Refunds Audit

**Audit type:** Read-only source and test inspection  
**Scope:** Customer cancellation, returns, refunds, order/shipment state, authorization, and financial integrity  
**Result:** Existing full-order cancellation and Razorpay refund reconciliation are implemented. Customer-initiated returns, partial item/quantity refunds, and seven-day return eligibility are not implemented.

## 1. Executive summary

Casaio has a customer cancellation endpoint at `POST /api/orders/[orderId]/cancel`. It supports cancellation of the entire order before supplier work begins. Prepaid Razorpay cancellation reserves one durable refund attempt, requests a full refund of the recorded order total, and waits for provider evidence before marking the order cancelled and restoring stock. Legacy COD orders can be cancelled without a refund. Customer order details expose cancellation and refund status.

There is no return-request API, return-request data model, item/quantity return UI, return decision workflow, return pickup workflow, inspection workflow, or seven-day eligibility calculation. The public Returns & Refunds page explicitly says eligibility, return shipping, exchanges, and refund timing are unspecified. The confirmed seven-day/carrier-confirmed-delivery business policy is not enforced by the current return code because no return workflow exists.

Refund safeguards are substantial for durable attempts: the amount comes from the stored order total, the active attempt is reserved transactionally, provider identity/amount/currency are checked, retries reuse the frozen request and idempotency key, signed webhooks are reconciled, and inventory is restored only after a processed refund. The admin refund screen is a reconciliation tool; it does not submit refunds.

Two material integrity issues need attention before broad cancellation/refund operations are relied on:

1. **High — admin order-status override bypasses cancellation and payment integrity.** The admin UI offers `cancelled`; its route accepts any `OrderStatus` and directly writes `orderStatus` without refund, cancellation state, inventory handling, shipment handling, or transition validation.
2. **High — the legacy refund webhook fallback does not validate amount or currency.** For an order with no durable refund-attempt history, a matching signed refund event can set payment to `refunded` and cancel the order without confirming the refund was the full INR order amount. A partial provider refund could therefore be presented as a full cancellation/refund.

Other important limitations include no partial refunds, no safe customer retry after a provider-confirmed refund failure, and no cancellation check against carrier shipment delivery evidence. Return-specific work should begin with a shared state/data model and transaction rules, after owner decisions listed below.

## 2. Existing implementation inventory

| Area | Current implementation |
|---|---|
| Order/payment types | `src/types/order.ts`: `CancellationStatus` is `none`, `processing`, `completed`, or `failed`; payment statuses include pending, authorized, captured, refund pending, refund failed, and refunded. Order items contain supplier fulfilment and optional supplier-reported tracking fields. |
| Customer cancellation UI | `src/app/(customer)/account/orders/[orderId]/page.tsx`: shows a Cancel Order action when `isCustomerCancellationEligible` allows it; confirmation is for the whole order. |
| Cancellation eligibility helper | `src/lib/orders/cancellation-eligibility.ts`: client-side visibility helper; the route remains authoritative. |
| Cancellation/refund endpoint | `src/app/api/orders/[orderId]/cancel/route.ts`: customer authentication, ownership, eligibility, inventory restoration, and prepaid refund processing. |
| Refund attempt ledger | `src/lib/payment/refund-attempts.ts`: transaction-based reservation and state transitions under `orders/{orderId}/refundAttempts/{attemptId}`. |
| Refund webhook | `src/app/api/payment/webhook/route.ts`: HMAC signature validation, durable-attempt correlation, and a legacy order-only fallback. |
| Admin refund reconciliation | `src/app/api/admin/payment-reconciliation/route.ts` and `src/app/(admin)/admin/refunds/page.tsx`: admin-only provider inspection and reconciliation; no refund submission/retry action. |
| Customer refund display | `src/lib/orders/refund-display.ts` and order detail page: pending, processed, failed, captured, and other payment status text. |
| Inventory restoration | `src/lib/orders/cancellation-inventory.ts`: aggregates product/variant quantities and rejects inconsistent or unavailable inventory rather than restoring guessed quantities. |
| Return policy content | `src/app/(shop)/returns-refunds/page.tsx`: says return eligibility, return-shipping responsibility, exchange terms, and refund timing are not specified; directs customers to contact Casaio before making arrangements. |
| Carrier tracking | `src/app/api/delivery/tracking-webhook/route.ts`, `src/lib/shipments/shiprocket-events.ts`, `src/types/shipment.ts`: authenticated Shiprocket event ingestion and shipment-level carrier delivery timestamp. |
| Firestore client rules | `firestore.rules`: order documents cannot be created or updated directly by browser clients; nested documents have no permissive return/refund rule. Server Admin SDK routes remain trusted and must enforce their own authorization. |

There are no files or routes for `returnRequests`, return approval, return rejection, return cancellation, return receipt/inspection, or return pickup. Search of `src`, rules, tests, and docs found no implemented seven-day return-window calculation.

## 3. Current cancellation behavior

### Eligibility and scope

`isCustomerCancellationEligible` in `src/lib/orders/cancellation-eligibility.ts` only controls whether the customer UI shows the button. It requires order status `pending` or `confirmed`, no processing/completed cancellation, at least one item, and every item to be in a pre-supplier-work status. For Razorpay it additionally requires persisted `captured`, a payment ID, and no payment reconciliation flag. Historical COD is eligible only while its payment status is pending.

The server repeats the authoritative checks in `src/app/api/orders/[orderId]/cancel/route.ts` and `reserveCancellationRefundAttempt` in `src/lib/payment/refund-attempts.ts`. It authenticates the customer and checks `customerId`; an unowned order is returned as not found. Cancellation applies to the whole order. It is rejected once any item has progressed beyond pending/awaiting assignment/assigned/rejected, or the order status is outside pending/confirmed. One item progressing therefore blocks cancellation of every item in a multi-supplier order.

There is no individual item or quantity cancellation. A delivered carrier shipment is not directly consulted by the cancellation transaction; see the state-interaction findings below.

### COD and inventory

For historical unpaid COD orders, the endpoint transactionally moves the order to cancellation processing, validates coupon reservation state where applicable, builds grouped inventory/variant restorations, and atomically writes the cancelled order/items, inventory, coupon adjustments, and timeline. Repeated and concurrent requests are guarded by the persisted cancellation state and transaction. No Razorpay refund attempt is created for COD.

New checkout is prepaid-only, but the order types and order-history UI retain COD compatibility for historical orders.

### Prepaid Razorpay

The endpoint reads the customer-owned order and calls `reserveCancellationRefundAttempt`. Its transaction verifies the order is pending/confirmed, every item is pre-work, the payment is Razorpay `captured`, a payment ID exists, and there is no payment reconciliation requirement. It freezes a **full-order** request using `pricing.totalAmount` converted to paise, INR currency, normal speed, a deterministic cancellation receipt, and a generated per-attempt idempotency key. The order points to one active attempt and enters `cancellationStatus: processing` before any external request.

Before submitting, the route fetches the captured payment and all provider refunds. It checks payment ID, captured state, amount, INR currency, `amount_refunded`, existing refund receipts, and ambiguity. An existing matching refund is reconciled. Uncertain provider state fails closed. Submission uses the frozen body and `X-Refund-Idempotency` header. If a response is lost, the attempt remains durable and retry reuses its body/key rather than creating a new attempt. A pending refund remains in processing; provider-confirmed processed evidence completes cancellation and restores inventory; provider-confirmed failure leaves the order active and does not restore inventory.

The Razorpay API’s idempotency-header semantics and retention window are provider-contract dependencies; this audit did not call Razorpay or verify account/API behavior externally.

## 4. Current refund behavior

### Durable attempt and status lifecycle

The attempt states in `src/types/order.ts` are `not_submitted`, `submission_unknown`, `provider_identified`, `succeeded`, and `failed`. `refund-attempts.ts` allows only declared transitions and validates that evidence matches the stored order, payment ID, INR amount, refund ID, and optional receipt/order note. A stale/missing active pointer with attempt history is treated as inconsistent rather than creating another refund attempt.

The request amount is not supplied by the browser. It is calculated server-side as the entire order payable total. This implementation does not support partial refunds, per-item refund allocation, shipping/tax/discount apportionment, or multiple independent refund cases for an order.

The Razorpay webhook verifies `x-razorpay-signature` using HMAC-SHA256 and constant-time comparison before parsing events. For durable attempts, it correlates payment and refund IDs, requires the active attempt mapping, and routes evidence through the transactional transition helper. Duplicate/contradictory terminal events do not regress an already-final durable attempt. Early refund events while the refund ID is not yet persisted request redelivery rather than guessing a mapping.

### Timeout, retry, and admin reconciliation

When refund submission is ambiguous, the route reports pending/review and retains its active attempt. A later customer cancellation request may query provider state and reuse that attempt. Admin `POST /api/admin/payment-reconciliation` is explicitly read/reconcile-only: it fetches payment/refund records, requires a unique matching provider refund, validates amount/currency/identity, and records an idempotent operator audit. It never creates or retries a refund.

### Customer display

The order-detail page displays cancellation/refund messaging and a masked/recorded refund reference as available. It tells customers to contact support for refund failure or unresolved status. It does not expose a customer return-request tracker because no return request exists.

### Terminal failure limitation

After provider confirms `failed`, the attempt is terminal, payment becomes `refund_failed`, cancellation becomes failed, and the order remains active. The customer eligibility helper requires payment `captured`, so the customer cannot restart cancellation through the UI. The admin tool only inspects/reconciles and cannot submit a new refund. Safe recovery therefore requires an operator to investigate the provider and use an approved out-of-band support/accounting process; there is no coded retry/refund-reissue path.

## 5. Customer returns

**Implemented:** A public Returns & Refunds information page and links from customer policy/order content. The page asks customers to contact Casaio before sending an item or making arrangements.

**Missing:**

- Authenticated return request creation and ownership checks.
- Item/quantity selection for mixed-supplier orders.
- Reason and description validation.
- Supporting-photo upload/path authorization.
- Duplicate/replay protection.
- Customer cancellation of a return request.
- Admin review, approve/reject, reason, and immutable decision history.
- Return-window start/end calculation and enforcement.
- Carrier-confirmed delivery mapping from shipment units to eligible order-item quantities.
- Return label/pickup/tracking, receipt, and inspection statuses.
- Refund initiation after a return decision/inspection.
- Partial refund accounting and remaining refundable balance.
- Customer-facing return status history and notifications.

The current public policy text explicitly leaves eligibility, return postage, exchanges, and refund timing unresolved. The business decision that the return window is seven days is known, but its clock semantics and enforcement are absent.

## 6. State interactions and reliable delivery evidence

The current schema has three different delivery/status sources that must not be conflated:

1. `OrderItem.trackingDetails.deliveredAt` and `fulfillmentStatus: delivered` are supplier/order workflow data. The seller fulfillment endpoint lets an authorized supplier advance item fulfilment to delivered. They are not the confirmed carrier-delivery basis.
2. `Order.orderStatus` can be derived from supplier item statuses by `computeOverallOrderStatus`, or manually changed by an admin route. It is a customer-facing aggregate, not carrier proof.
3. `CasaioShipment.carrierConfirmedDeliveredAt` is written by the tracking webhook after its configured shared-key check, unique AWB match, event normalization, and transaction-time AWB recheck. `providerDeliveryTimestamp` is retained separately because provider timestamp timezone semantics are not assumed. Event state changes are deduplicated and out-of-order/correction events can set reconciliation-required state.

For a future seven-day policy, the best existing evidence is the authenticated shipment event’s `carrierConfirmedDeliveredAt` (application receipt time) tied to the exact order-item parcel/unit association. For an item split across shipments, eligibility must wait for every relevant quantity/unit to be delivered, and must fail closed when a shipment is in delivery review, returned-to-origin, cancelled, or reconciliation-required. The code does not currently implement that mapping as return eligibility.

Multi-supplier orders may have separate Casaio shipments. Current cancellation is order-wide, so it cannot cancel only one supplier’s shipment/items. Carrier events update shipment records and do not by themselves advance each order item’s supplier fulfillment status. Consequently, a stale order-level/item state can disagree with a carrier shipment state. Cancellation currently checks order and item states but not shipment documents; if a matching delivered shipment coexists with stale pre-work item states, it could permit cancellation after carrier delivery. Live Shiprocket booking remains disabled by the project’s operations guard, but the state-model gap should be fixed before enabling live booking/returns.

Supplier delivery reports cannot currently open a return or start the seven-day window because no return eligibility code exists. They must remain insufficient evidence when that code is added.

## 7. Security and financial-integrity findings

### High — Admin order status can bypass cancellation/refund workflow

`src/app/api/admin/orders/[id]/route.ts` (`PATCH`, lines 6–50) accepts an `OrderStatus` and directly updates `orderStatus` and the timeline. The admin orders page exposes `cancelled` and `delivered` in its selector. This route does not enforce transitions, use a Firestore transaction, set `cancellationStatus`, issue/verify a refund, update item states, restore inventory, check carrier delivery, or write a cancellation-specific audit. An administrator can therefore label a captured order cancelled while leaving the captured money and stock untouched; the UI can then hide the customer cancellation action. It can also label an order delivered without carrier evidence. Remove `cancelled` from generic status override and route cancellation through the guarded workflow; prohibit generic `delivered` unless its separate meaning is clear and audited.

### High — Legacy refund webhook accepts partial/mismatched financial evidence

In `src/app/api/payment/webhook/route.ts` lines 122–220, the fallback for orders with no active durable attempt and empty refund-attempt history matches the captured payment ID and saved refund ID. It checks the event name and provider status, but does not require event amount to equal the full expected order amount or currency to be INR before setting `payment.status: refunded`; during cancellation it can also mark the order cancelled and restore inventory. A valid signed partial refund tied to the matching payment/refund ID could be misrepresented as a full refund/cancellation. The durable-attempt branch validates exact amount/currency; the legacy branch should fail closed unless it validates equivalent full-refund evidence. Add a regression test for partial amount and wrong currency in the legacy fallback.

### Medium — Cancellation does not check carrier shipment state

`src/app/api/orders/[orderId]/cancel/route.ts` and `reserveCancellationRefundAttempt` validate `orderStatus` and item fulfillment statuses but do not read shipment documents. Since shipment delivery is recorded independently in `shipments/{id}.carrierConfirmedDeliveredAt`, stale supplier/item status could pass cancellation checks after a carrier-confirmed delivery. Before enabling shipment booking broadly, include shipment/parcel state in eligibility or atomically mirror authoritative carrier state to an order projection used by the transaction. Test a delivered carrier shipment with stale pre-work item status.

### Medium — Provider-confirmed refund failure has no customer/admin retry flow

`failed` is terminal in `refund-attempts.ts`. The active pointer remains, the order remains active with `refund_failed`, and neither the customer cancellation route nor the read-only admin reconciliation UI can start a new approved refund. This is conservative against duplicate refunds but requires a documented operator support procedure and a deliberately authorized remediation design.

### Medium — Refund request retries depend on provider idempotency contract

Concurrent/retried cancellation calls can receive the same reserved attempt and use the same frozen idempotency key/body. The application relies on `X-Refund-Idempotency` to prevent duplicate provider execution if requests race or the first response is lost. Tests model this header, but no account/provider call was made in this audit. Confirm the endpoint’s support and key retention semantics with Razorpay before relying on it for long-delayed retries.

### Medium — Refund state history is not a complete immutable event ledger

The attempt document is durably updated in place and contains creation/update/provider timestamps. `refundReconciliationAudit` records operator reconciliation actions with server timestamps, but automatic attempt transitions and every webhook event do not receive immutable per-transition audit records. The order timeline mainly records cancellation completion. This limits reconstruction of actor, transition, and provider-event chronology, especially after a disputed/partial refund.

### Low — Return policy remains materially incomplete

The site says the rules are incomplete and asks customers to contact support. No return promise is implemented, but launch needs the policy decisions and a customer service process before advertised returns can be operationalized.

### Confirmed protections

- Firestore client rules deny direct order writes; return/refund writes are server-only by default.
- Customer cancellation route checks authenticated ownership server-side.
- Suppliers cannot approve returns or issue refunds through the inspected supplier fulfilment route; supplier fulfillment requires captured Razorpay payment and rejects cancelled/processing-cancellation orders.
- Browser clients do not supply a refund amount.
- Durable refund reservations and transitions use Firestore transactions; attempt history prevents silently creating a second attempt after a missing pointer.
- New prepaid refunds only proceed for persisted captured Razorpay payment with matching amount/currency evidence.
- COD cancellation remains a no-refund path and does not delete historical COD data.
- Admin refund reconciliation is role-protected and does not submit refunds.

## 8. Financial model and historical compatibility

Order pricing stores subtotal, discount, shipping fee, tax amount, total, and optional payable-items total/tax metadata. Current refund request generation ignores item-level allocation and requests the entire `pricing.totalAmount` in INR. There is no persisted per-item refund amount, remaining refundable balance, return fee, return shipping allocation, or partial refund ledger.

Historical COD remains represented as `payment.method: cod` and is readable in customer order history. Cancellation restores inventory without an online refund. Historical order items may lack newer stable item IDs/package snapshots; the cancellation stock helper uses product ID, quantity, and optional variant SKU and fails rather than guessing if variant inventory cannot be mapped.

Do not retroactively invent carrier-delivery dates or return eligibility for legacy orders. Orders without authenticated carrier-confirmed evidence should require manual policy handling, not automatic inclusion in a return window.

Supplier earnings/settlements are not implemented. Return/refund design must ensure refunded items never create earnings or eligibility, but no earnings ledger currently exists to reconcile.

## 9. Confirmed and unresolved business decisions

| Decision | State |
|---|---|
| New orders are prepaid through Razorpay; COD is disabled for new orders | Confirmed |
| Historical COD orders remain readable and can use the existing no-refund cancellation path | Confirmed in project behavior/context |
| Return window is seven days | Confirmed business decision; not enforced in code |
| Carrier-confirmed tracking, not supplier-reported delivery, is required | Confirmed business decision; shipment field exists, return gate absent |
| Return window begins at carrier-confirmed delivery | Needs owner confirmation; appears intended but exact rule must be explicit |
| Seven days means calendar days or 168 elapsed hours; timezone/boundary | Needs owner confirmation |
| Partial item and partial quantity returns | Needs owner confirmation |
| Eligible reasons and evidence/photo requirements; defective/damaged exception | Needs owner confirmation |
| Return freight paid by Casaio/customer; reverse pickup provider and serviceability | Needs owner and shipping-provider confirmation |
| Whether inspection is required before refund; who performs and records it | Needs owner confirmation |
| Refund timing language and whether returns/exchanges are offered | Needs owner confirmation; current public page says unspecified |
| Refundability of original shipping, discounts, GST/tax, and coupon benefit | Requires qualified accountant/tax adviser and owner decision; do not infer from current full-order refund code |
| Cancellation cut-off before supplier acceptance, packing, booking, AWB/pickup, or dispatch | Needs owner confirmation; current code uses supplier work state and omits shipment state |
| Supplier involvement/approval in return decisions | Needs owner confirmation; current code has no supplier return role |
| Returned-stock inspection, restock/disposal, variant inventory treatment | Needs owner/operations confirmation |
| Razorpay refund idempotency-header semantics and retention | Needs Razorpay Support/API-contract confirmation |

## 10. Existing tests and coverage gaps

Tests inspected (not run for this read-only audit):

- `src/lib/orders/cancellation-eligibility.test.mjs`: UI eligibility for status, captured Razorpay, COD, and pre-work fulfillment states.
- `src/lib/payment/refund-attempts.test.mjs`: reservation idempotency/concurrency, allowed transitions, evidence mismatch, terminal state behavior, failed transactions, ineligible payment, and missing pointer with attempt history.
- `src/lib/payment/refund-lifecycle.test.mjs`: signed refund webhook, duplicate/out-of-order webhook, early event retry, timeout retry key/body reuse, existing provider refund reconciliation, ownership, cancellation/fulfillment race, inventory restoration, and COD cancellation.
- `tests/prepaid-refund-lifecycle.emulator.test.mjs`: emulator-backed captured cancellation, duplicate request, ambiguous submission, webhook matching, invalid evidence, admin read-only reconciliation, and provider failures using a fake provider.
- `src/lib/orders/coupon-cancellation-route.test.mjs` and `tests/coupon-order-lifecycle.emulator.test.mjs`: COD coupon release and concurrent cancellation/coupon invariants.
- `src/lib/orders/refund-display.test.mjs`: customer status presentation.
- `src/lib/shipments/tracking-webhook-route.test.mjs`, `src/lib/shipments/shiprocket-events.test.ts`, and `src/lib/shipments/webhook-auth.test.ts`: tracking authentication, unique AWB/event dedupe, status mapping, and delivery corrections.
- `tests/firestore.rules.test.mjs`: rules coverage includes order write denial; no return request collection exists to test.

Missing focused coverage:

- Legacy refund webhook partial amount and wrong-currency rejection.
- Admin generic status override cannot bypass cancellation/refund or mark delivered without trusted evidence.
- Cancellation rejects carrier-confirmed delivered shipment even when item/order status is stale.
- Seven-day boundary tests using carrier receipt time, including exactly-at-deadline, timezone, late webhook, and corrected/reversed delivery.
- Customer return ownership, suspended/unauthenticated user, invalid item/quantity, reason, file upload, duplicate/replay, and request cancellation.
- Return requests for one item/quantity in a multi-supplier order and multiple shipments per item.
- Admin approve/reject audit trail and concurrent decision conflict.
- Refund balance cap across multiple partial refund cases; cumulative refund cannot exceed captured amount.
- Refund/return/cancellation/webhook and stock-restoration races under a Firestore emulator.
- Historical records lacking `itemId`, shipment linkage, or carrier delivery evidence.
- Explicit test that supplier-reported `deliveredAt` never starts return eligibility.

## 11. Recommended phased implementation roadmap

### Phase A — State and financial model

**Likely files:** `src/types/order.ts`, new `src/types/return.ts`, new `src/lib/returns/*`, `src/lib/payment/refund-attempts.ts`, `src/app/api/admin/orders/[id]/route.ts`, `src/app/(admin)/admin/orders/page.tsx`, `firestore.rules` only if a client-readable return projection is approved.

Define separate item/quantity return cases, immutable accepted delivery evidence, explicit return/refund states, decision actor/reason timestamps, cumulative refundable paise, and audit history. Decide whether new return/refund records are server-only. Remove/guard generic admin `cancelled`/`delivered` status override so it cannot bypass financial or carrier-state transitions. Define how legacy orders without delivery proof are handled; do not backfill an invented delivery date.

**Tests:** pure transition/eligibility tests; Firestore transaction tests for cumulative amount caps, duplicate IDs, missing evidence, concurrent case reservations, and legacy order refusal.

**Dependencies:** all unresolved business/financial decisions in section 9. This is a blocker to coding the monetary formulas.

### Phase B — Customer return request

**Likely files:** new `src/app/api/orders/[orderId]/returns/route.ts`, `src/app/(customer)/account/orders/[orderId]/page.tsx`, new return form/state helpers and tests; Storage Rules only if photo uploads are confirmed and a private upload path is designed.

Require server-authenticated order ownership, eligible carrier-confirmed item units, allowed reason/description, bounded request body, explicit idempotency, and no client-controlled status, amount, timestamp, or policy revision. Support only the owner-approved item/quantity policy. Avoid creating an automatic refund at request submission.

**Tests:** unauthorized access, invalid quantity/reason, duplicates, multi-supplier item scope, delivery evidence, time boundaries, file access if applicable.

### Phase C — Admin decision and inspection

**Likely files:** new `/admin/returns` UI and admin return APIs, state-transition helper, audit record model, tests.

Require admin role checks, transaction/CAS transitions, mandatory rejection/approval reasons, immutable operator history, and authorized receipt/inspection capture. Do not let suppliers approve or alter refunds.

**Tests:** unauthorized role, competing decisions, state transition validation, audit immutability, supplier/customer isolation.

### Phase D — Refund execution and reconciliation

**Likely files:** `src/lib/payment/refund-attempts.ts`, `src/app/api/payment/webhook/route.ts`, `src/app/api/admin/payment-reconciliation/route.ts`, admin refund UI, payment/refund types and tests.

Use a durable attempt per return/refund case, freeze amount/body/key, and transactionally reserve from captured amount minus verified processed/pending refunds. Preserve captured payment identity and require exact INR amount/currency/refund/order correlation. Keep uncertain submissions locked for reconciliation; never create a new key after an ambiguous request. Fix and test the legacy webhook amount/currency issue before extending refunds. Separate payment state from order cancellation/return state so a partial refund does not imply the whole order is cancelled or fully refunded.

**Tests:** provider timeout and duplicate calls, webhook-before-response, mismatched/partial/over-refund evidence, cumulative cap, partial refund states, reversed/failed outcomes, provider idempotency-contract behavior, inventory and earnings exclusion.

### Phase E — Reverse shipping, tracking, and inspection logistics (conditional)

**Likely files:** new return-shipment model/routes and customer/admin tracking UI under existing `src/lib/shipments` and `src/app/api` conventions.

Only implement after reverse pickup, serviceability, cost responsibility, and Shiprocket return-flow capability are confirmed. Keep current live shipment guard disabled until provider behavior, account setup, and pickup process are confirmed. A return shipment must not overwrite outbound shipment delivery evidence.

### Phase F — Customer order history and notifications

**Likely files:** customer order detail/history pages, notification routes/templates, return projection helper/tests.

Display return/refund states separately from outbound delivery and payment capture; present provider processing as not equal to bank posting. Avoid exposing supplier-private data.

### Phase G — Security and end-to-end verification

**Likely files:** `firestore.rules`, `storage.rules` if uploads exist, emulator/rules tests, route tests, browser tests.

Test customer ownership, seller isolation, admin authorization, webhook signatures, carrier-vs-supplier delivery evidence, concurrency, idempotency, historical COD compatibility, and ensure return/refund activity cannot create supplier earnings. Run emulator-backed tests with local fake Razorpay/provider adapters only; no live transactions.

## 12. Production-readiness blockers

1. Return policy terms and refund allocation decisions remain unresolved; current public copy confirms the policy is incomplete.
2. Seven-day carrier-delivery eligibility is not implemented.
3. Generic admin order status override bypasses cancellation/refund workflow and can claim delivery without carrier evidence.
4. Legacy refund webhook fallback can accept non-full/wrong-currency refund evidence as full refund/cancellation.
5. No partial returns/refunds or multi-supplier return workflow exists.
6. Provider-confirmed refund failure has no coded safe retry/reissue path.
7. Shipment-aware cancellation and shipment/item delivery reconciliation must be completed before live carrier booking/returns.
8. Razorpay idempotency header contract and retention need provider confirmation before relying on delayed retry safety.
9. Supplier earnings/settlements do not yet exist; future implementation must exclude cancelled/refunded/returned items by verified financial state.

## Audit limitations

This was a source/test inspection only. No tests, emulator, Razorpay, Shiprocket, production data, or deployment were run/accessed. The worktree already contained extensive changes before this audit; no existing source/config/log files were changed. The only file created for the requested deliverable is this audit report.
