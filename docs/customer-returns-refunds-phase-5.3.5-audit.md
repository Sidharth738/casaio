# Casaio Phase 5.3.5 — Refund Architecture and Accounting Audit

**Audit date:** 2026-12-07  
**Scope:** Read-only audit of the current checkout/payment, cancellation/refund, customer return, order-pricing, and supplier data architecture. No application behavior was changed and no Razorpay or Shiprocket API was called.

## 1. Executive summary

Casaio currently has two separate capabilities:

1. A durable **whole-order Razorpay cancellation refund** workflow for eligible, captured, pre-fulfilment orders. It reserves one refund attempt in a Firestore transaction, freezes the request body and idempotency key, reconciles existing provider refunds before submission, and uses signed refund webhooks and transaction-guarded state transitions.
2. A **customer return-request and admin decision** workflow. It can claim individual purchased units and records case history, but stops at approval/rejection. There is no item receipt/inspection workflow, no partial-refund allocation, no refund reservation for return cases, and no return refund submission.

The current cancellation design is intentionally single-attempt and whole-order. `payment.activeRefundAttemptId` points to one cancellation attempt, while `payment.refundedAmountPaise` is an optional cumulative field. Neither field by itself can reserve balances for several simultaneous or sequential partial refunds. The return unit claims prevent two return cases from claiming the same physical unit, but they do not reserve money and are not coupled to the cancellation refund transaction.

**Readiness for partial refunds: not ready.** Before enabling them, Casaio needs an order/payment-wide financial ledger shared by cancellation and return refunds, immutable per-unit refund basis, a verified captured-amount snapshot, an inspection gate, and owner/accounting decisions for discounts, tax, and shipping. Existing unresolved refund attempts, payment reconciliation flags, legacy webhook-review cases, incomplete payment evidence, and historical records must block automatic submission until reconciled.

### Highest-priority findings

- The order model does **not** persist `capturedAmountPaise` or a payment currency snapshot. Verification compares the Razorpay payment to the order total and `INR`, but the captured amount itself is not written as a durable financial ledger fact.
- Order discounts, inclusive GST, and shipping are order-level totals. There is no authoritative per-unit discount/tax/shipping allocation for a partial return.
- Product wholesale cost is private product data and is explicitly excluded from `OrderItem`; seller commission is stored on seller profiles, but supplier earnings/settlement accounting is not implemented.
- Cancellation is reserved as a single full-order refund. Returns have per-unit claims, but there is no common transaction boundary between a return allocation and cancellation refund accounting.
- `approved` is terminal in the return state machine. No `received`, `inspection_passed`, `inspection_failed`, or `refund_authorized` state exists; current approval is not evidence that an item was received or inspected.
- The normal refund API can support partial refunds generally, but Razorpay documents method/gateway exceptions, payment-age and merchant-balance constraints. Casaio’s payment-method/account eligibility must be confirmed with Razorpay.
- In the current cancellation-attempt success transitions, the provider refund ID and `payment.status='refunded'` are persisted, but `payment.refundedAmountPaise` is not updated. The legacy webhook path does write that field. Future accounting must not treat this optional field as a complete refund ledger.

## 2. Existing source architecture

The source code below is the current evidence. The earlier Phase 5.3 design document describes the pre-implementation state of customer returns; the current repository now includes customer request APIs/UI and an admin decision queue, while the documented inspection/refund boundaries remain accurate.

| Area | Current implementation and evidence |
|---|---|
| Order/payment schema | [`src/types/order.ts`](../src/types/order.ts#L35) defines `RefundAttemptState`, the full-order `RefundAttempt`, `OrderItem`, aggregate `OrderPricing`, and `OrderPayment`. `OrderItem` has stable `itemId` for new orders, `unitPrice`, `quantity`, `totalPrice`, seller identity, and package snapshots; it has no per-unit tax/discount/shipping allocation or wholesale-cost snapshot. `OrderPayment` has payment/refund IDs, optional `refundedAmountPaise`, a single `activeRefundAttemptId`, and reconciliation flags, but no durable captured amount/currency or multi-refund account. |
| Verified capture | [`src/app/api/payment/verify/route.ts`](../src/app/api/payment/verify/route.ts#L108) fetches the Razorpay payment and checks `isCapturedPaymentForOrder` against order ID, amount derived from `pricing.totalAmount`, and expected currency. It then transactionally records captured status/payment ID and `paidAt` at lines 155–176. The provider payment amount/currency are validated but not persisted as a capture snapshot. |
| Capture webhook | [`src/app/api/payment/webhook/route.ts`](../src/app/api/payment/webhook/route.ts#L513) accepts `payment.captured` only when the signed event entity says captured and its amount/currency match the order total and INR; the transaction records payment ID/status. Additional capture IDs and late captures in refund states create reconciliation flags. |
| Cancellation refund reservation | [`src/lib/payment/refund-attempts.ts`](../src/lib/payment/refund-attempts.ts#L179) `reserveCancellationRefundAttempt` transactionally checks customer ownership, payment/cancellation state, supplier work, shipment delivery, reconciliation, active attempt, and old attempt history. It reserves the whole `pricing.totalAmount` in paise, writes one `refundAttempts/{attemptId}` document, and stores the pointer on the order. |
| Cancellation refund processing | [`src/lib/orders/cancellation-refund.ts`](../src/lib/orders/cancellation-refund.ts#L31) pages through all provider refunds; `processOnlineCancellation` at line 51 reuses the reserved attempt, fetches payment and refund history, and fails closed on mismatches/unknown balances. It persists `submission_unknown` before sending the request and posts the frozen body with `X-Refund-Idempotency` at lines 164–183. A timeout marks reconciliation required and does not create a new attempt/key. |
| Refund state machine | [`src/lib/payment/refund-attempts.ts`](../src/lib/payment/refund-attempts.ts#L293) `transitionRefundAttempt` requires the active pointer, order/payment match, exact provider refund ID, amount, currency, receipt/note evidence, and a declared transition. Successful whole-order cancellation also checks supplier work and carrier-confirmed delivery before cancelling and restoring inventory. |
| Cancellation entry points | [`src/app/api/orders/[orderId]/cancel/route.ts`](../src/app/api/orders/%5BorderId%5D/cancel/route.ts#L7) authenticates the customer and dispatches to online refund or legacy COD cancellation. [`src/app/api/admin/orders/cancellations/route.ts`](../src/app/api/admin/orders/cancellations/route.ts#L7) provides the admin queue; the admin action uses the same cancellation/refund service with admin attribution. COD remains readable for historical orders. |
| Refund webhooks | [`src/app/api/payment/webhook/route.ts`](../src/app/api/payment/webhook/route.ts#L79) verifies the raw-body HMAC signature. `refund.processed`/`refund.failed` at line 109 match payment ID, active attempt and saved refund ID; the active attempt branch validates provider evidence and calls `transitionRefundAttempt`. Older/unmapped refunds are handled conservatively through a legacy review path. |
| Legacy refund review | [`src/lib/payment/refund-webhook-review.ts`](../src/lib/payment/refund-webhook-review.ts#L17) writes review evidence and versioned admin actions. [`src/app/api/admin/refund-webhook-review/route.ts`](../src/app/api/admin/refund-webhook-review/route.ts#L17) lists records and accepts an admin review note/outcome; this is not a provider refund retry or a general financial-ledger reconciliation engine. |
| Return request creation | [`src/lib/returns/repository.ts`](../src/lib/returns/repository.ts#L50) `submitReturnRequest` verifies order ownership and stable item/unit selection, evaluates delivery/payment evidence server-side, and transactionally creates a return case, selected-unit snapshots, audit event, and deterministic `returnUnitClaims`. Different cases cannot claim a unit whose claim is active or consumed. |
| Return decisions | [`src/lib/returns/repository.ts`](../src/lib/returns/repository.ts#L182) `transitionReturnRequest` uses admin authorization at the route and expected-version compare-and-set, appends an event, and releases unit claims on rejection. Approval leaves unit claims active. [`src/app/api/admin/returns/[returnId]/decision/route.ts`](../src/app/api/admin/returns/%5BreturnId%5D/decision/route.ts#L9) validates an active admin, target state, expected version, reason, and evidence reference. |
| Return state/evidence | [`src/lib/returns/domain.ts`](../src/lib/returns/domain.ts#L4) defines the 168-hour window and current transitions. `approved` has no outgoing transition; the model has no receipt, inspection, or refund state. Eligibility currently requires stable item identity, one shipment association, carrier-delivered state, and a trustworthy provider delivery timestamp. Current stored delivery time is treated as an unverified webhook receipt timestamp, so requests are generally sent to `evidence_review`, not automatically approved as eligible. |
| Browser security | `firestore.rules` denies direct client access to return requests and unit claims (see rules near `match /returnRequests` and `match /returnUnitClaims`); return reads/writes use authenticated server APIs. The application uses the Admin SDK, so route-level authorization and transaction tests remain necessary in addition to Rules emulator tests. |
| Customer policy/design records | `docs/customer-returns-refunds-phase-5.3-design.md`, `docs/customer-returns-refunds-phase-5.3.2.md`, `docs/customer-returns-refunds-phase-5.3.3.md`, and `docs/customer-returns-refunds-phase-5.3.4.md` describe the staged returns work. The Phase 5.3.4 report explicitly says approval is not refund issuance and no inspection/refund transitions were added. |

## 3. Current data model and authoritative evidence

### Order-time item and pricing data

New order item prices are derived from server-side product/variant data in `validatePurchasableProduct` in `src/lib/orders/checkout-validation.ts` (around lines 225–384). The `costPerItem` wholesale cost is explicitly not attached to `OrderItem`. `prepareNewOrderItems` in `src/lib/orders/order-items.ts` assigns stable item IDs and preserves validated package snapshots.

`OrderPricing` stores aggregate rupee values: `subtotal`, `discountAmount`, `shippingFee`, `taxAmount`, `totalAmount`, and (for new orders) `payableItemsTotal`, `taxRate`, and `preTaxAmount` (`src/types/order.ts`, lines 105–118). Coupon terms and total discount are stored at order level, not as a per-item/per-unit allocation. The actual order write stores `pricing`, `shippingQuoteSnapshot`, and `couponApplied` in `src/app/api/orders/create/route.ts` around lines 606–736.

Current calculation in `calculateAuthoritativePricing` (`src/lib/orders/checkout-validation.ts`, lines 398–460):

```text
discountedItemsPaise = max(0, itemSubtotalPaise - orderDiscountPaise)
taxAmountPaise       = round(discountedItemsPaise × 18 / 118)  // included component
totalAmountPaise     = discountedItemsPaise + shippingFeePaise
```

This code treats item prices as tax-inclusive and extracts an 18% GST component from the discounted item amount; shipping is added outside that calculation. This is a statement about current code, not a tax conclusion. No item-specific place-of-supply/tax breakdown is available. A qualified Indian tax adviser must determine the refund and credit-note treatment before it is encoded.

The payment verification/webhook logic checks the Razorpay captured amount against `pricing.totalAmount` converted to paise and INR. Therefore the full payment basis can be reconstructed for supported newer records, but there is no persisted `capturedAmountPaise` evidence or stable capture currency field. Historical orders may not have enough evidence to prove their captured amount, currency, payment ID, or cumulative refunds.

### What currently proves delivery or refund status

- Return eligibility relies on a specific carrier-confirmed shipment association and its delivery status. Supplier-entered order/item status is not enough. The saved `carrierConfirmedDeliveredAt` is presently webhook-receipt time whose provider event-time semantics are unverified; the return repository marks it `unverified_webhook_receipt`, so it becomes manual evidence review.
- Current captured status, a non-empty Razorpay payment ID, and absence of `payment.reconciliationRequired` gate return eligibility evidence. This does not prove refund budget remains.
- A completed current cancellation can be evidenced by its refund attempt plus exact Razorpay refund ID/provider status. Legacy orders may instead rely on `payment.razorpayRefundId` and `refundedAmountPaise`, but either can be absent. Missing/invalid cumulative balance is deliberately routed to review in the webhook path.
- A return `approved` state proves an admin decision only. It does not prove item receipt, passed inspection, refundable amount, or that a refund was sent.

### Supplier financial inputs

`Product.costPerItem` exists as private product data (`src/types/product.ts`), and `SellerProfile.commissionRatePercent` exists (`src/types/seller.ts`). Current order validation deliberately omits wholesale cost from order snapshots, and no earnings ledger, earning calculation, settlement period, or refund clawback path was found. The current seller profile rate must not be treated as a historical order-time commission snapshot. Supplier earnings cannot be reconstructed safely for future returns without an approved, immutable cost/commission basis at order time.

## 4. Current cancellation/refund flow and coexistence

For eligible online cancellation, `processOnlineCancellation` first verifies the caller owns the order, then `reserveCancellationRefundAttempt` locks the order into `cancellationStatus='processing'` and creates one attempt. The request is the full order total in paise, INR, normal speed, with a cancellation receipt and a generated idempotency key. Before submission, the service fetches the Razorpay payment and paginates all refunds. It reconciles an already-created matching refund, rejects ambiguous existing refunds, and only submits if the provider reports the expected captured payment with no refunded amount. A network ambiguity leaves the same attempt in `submission_unknown`; retry uses the same key and identical JSON body.

The state machine is fail-closed for its own cancellation operation. However:

- It is scoped to a **single attempt** at `payment.activeRefundAttemptId`, not a set of reservations and a remaining-balance transaction.
- A full cancellation refund reserves the complete total; a partial-return attempt needs several independent allocations to share a cumulative cap. Reusing the pointer would serialize/overwrite one active attempt or return an attempt unrelated to the second return case.
- The cancellation reservation checks attempt history and open payment reconciliation, but it does not consume/release the per-unit `returnUnitClaims` collection.
- The return transaction reserves units but does not reserve `payment` balance, read refund attempt history, or lock against cancellation.
- There is no active partial-return refund operation today, so no current code path can submit a return refund. This absence avoids an active direct double-refund path today; it is not a safe foundation for adding one without integration.

### Can a cancelled order also have a return claim?

`submitReturnRequest` does not explicitly reject `orderStatus='cancelled'`, `cancellationStatus='completed'`, or `payment.status='refunded'`. Instead it marks a non-captured/reconciled payment as a manual-review reason. If delivery evidence and stable unit identity permit the request, the current design can create an `evidence_review` case and active unit claims even though no refund is available. There is no return refund endpoint, so this does not currently issue a second refund. The future refund authority must reject or manually reconcile a cancelled/refunded order and must never infer remaining money from the return case alone.

### Legacy refund webhook behavior

The signed webhook branch matches an active cancellation attempt to the stored payment/refund IDs and exact amount/currency. The legacy branch computes expected full-order amount from order total. It requires `refundedAmountPaise` to be present and valid; partial amounts or prior cumulative refunds are put into reconciliation review, and processed partial legacy events increment the recorded cumulative amount once under a deterministic review-document transaction. A full legacy refund can set payment status to refunded.

This means legacy partial refund signals are not automatically applied to a per-item allocation; they are retained for review. Also, the durable `transitionRefundAttempt` success path currently writes the refund ID/status but does not set `refundedAmountPaise`, unlike the older full-webhook branch. Therefore the cumulative field is not a complete source of truth even for all current cancellation success paths. A new ledger must reconcile existing attempt documents and provider records rather than assume the cumulative field is complete.

## 5. Proposed per-unit refund allocation model

This is a technical proposal only. It does not choose Casaio’s customer policy or tax treatment.

### Immutable allocation basis

At order placement, preserve or derive a versioned financial snapshot for each purchased physical unit from trusted order-time values:

- order ID, payment ID, currency, stable order item ID, unit index, product/variant/supplier references;
- customer-facing unit selling amount in integer paise before order discount;
- deterministic order-discount allocation in paise;
- item tax component and pre-tax component only after adviser-approved method;
- refundable merchandise basis after discount/tax treatment;
- supplier cost and commission basis in separate restricted fields, only after an earnings policy is approved;
- allocation algorithm version and source pricing revision.

Store these as immutable `orderFinancialSnapshots`/per-unit `refundAllocations` documents or immutable order-time fields. Later catalog, coupon, supplier commission, or tax configuration edits must not change historical allocations. Keep seller-private costs inaccessible to customer projections and customers’ return APIs.

### Discount allocation candidate (requires owner/accountant approval)

If the owner and accountant approve proportional allocation, a deterministic integer-paise algorithm can allocate the aggregate coupon discount across all purchased units in proportion to each unit’s order-time tax-inclusive selling amount:

1. Convert each unit basis and the order discount to safe integer paise.
2. For each unit, compute `floor(totalDiscountPaise × unitBasisPaise / sumUnitBasisPaise)` using integer arithmetic that avoids unsafe multiplication/overflow (or a decimal/bigint routine with explicit bounds).
3. Assign leftover paise by largest fractional remainder, with stable tie-break `(orderItemId, unitIndex)`.
4. Validate the sum exactly equals the original discount and no unit receives a discount greater than its eligible unit basis.
5. Freeze the per-unit result once at order time. All later sequential returns use that same snapshot; never redistribute a returned unit’s discount across the remaining units.

This is only one mathematically reproducible candidate. Coupon terms, promotion economics, tax base, and consumer policy may require a different allocation. Do not ship it without owner/accountant approval.

### Tax allocation

Current GST is an aggregate 18% included component of the discounted item total and is not allocated per item. A proportional split of aggregate tax among units could be technically deterministic, but cannot establish the correct tax rate, taxable base, or credit-note treatment. An Indian tax adviser must decide: applicable treatment for returned goods; whether full/partial cancellation requires credit notes and which fields; tax treatment of coupon discount, shipping, and refund; and how historical orders lacking line-level tax data are handled. Until then, no jurisdiction-specific tax refund amount should be auto-calculated.

### Shipping allocation

The customer pays the accepted checkout quote, held at order level; the confirmed policy says Casaio absorbs any actual carrier-cost difference after packing. For multiple supplier groups, shipments are separate but the customer-facing shipping amount is combined. There is no per-item shipping allocation in `OrderPricing` and the minimal `shippingQuoteSnapshot` does not provide a finalized return-cost/refund allocation.

Possible policy choices requiring owner/accountant confirmation:

- **One item or partial quantity:** whether any portion of paid outbound shipping is refundable; if yes, how it is apportioned among units and separate supplier shipments.
- **Full-order return:** whether the accepted outbound shipping charge is refundable and whether this differs by reason, fault, or statutory remedy.
- **Multi-supplier orders:** whether shipping is assigned by supplier quote, by item value/weight, equally per supplier, or treated as a non-item order-level amount.
- **Reverse shipping:** who pays, how manual pickup/postage is recorded, and whether it affects customer refund or supplier earnings.
- **Carrier actual-cost variance:** because Casaio absorbs quote variance, actual expense must not silently change the promised customer refund amount after purchase.

Do not infer “shipping is always refundable” or “shipping is never refundable.” Store the original quote and any approved allocation version separately from actual carrier expense and reverse-logistics cost.

### Refund cap

All amounts must be integer INR paise and pass `Number.isSafeInteger`/non-negative validation. For a payment ledger:

```text
available = verifiedCapturedPaise - processedRefundedPaise - outstandingReservedPaise
candidateRefundPaise <= available
processedRefundedPaise + outstandingReservedPaise + candidateRefundPaise <= verifiedCapturedPaise
```

The cap must be checked transactionally in one order/payment-wide authority, not by independently summing a stale order field in each return route. Treat a provider-confirmed refund not yet fully posted locally as reserved/reconciliation-required, not as free balance.

## 6. Multiple returns and transactionally safe reservation

### Data model proposal

Suggested logical documents (naming is illustrative; schema must be finalized before code):

1. `orders/{orderId}/refundAccount/current` — authoritative payment-level snapshot: Razorpay payment ID, verified captured amount/currency, cumulative processed amount, outstanding reserved amount, ledger revision, reconciliation state, last reconciled provider timestamp. This is the single concurrency gate shared by cancellations and returns.
2. `orders/{orderId}/refundAllocations/{allocationId}` — immutable per-unit original basis and approved refundable amounts; keyed deterministically by `(itemId, unitIndex)`. Track allocation lifecycle with append-only events or an associated current reservation pointer; do not overwrite its financial inputs.
3. `orders/{orderId}/refundCases/{caseId}` — ties one admin-authorized refund operation to the return case and selected unit allocation IDs, approved reason/inspection/disposition, fixed amount, currency, request version, and operator.
4. `orders/{orderId}/refundAttempts/{attemptId}` — one immutable provider request per distinct refund operation: payment ID, exact amount, same serialized request body, unique receipt, unique idempotency key, creation/submission state, provider refund ID/status and evidence. The current subcollection already exists for cancellation attempts and can be evolved compatibly.
5. `orders/{orderId}/refundEvents/{eventId}` — append-only normalized provider and operator events, deduplicated by provider refund ID/event identity and status transition. Never store raw secrets; minimize raw provider payload retention.
6. A separate explicit legacy-reconciliation record for unmatched refunds and `refundWebhookReview` evidence. Mark the refund account blocked until every relevant provider refund is reconciled.

### Reservation and release rules

- Case request and admin approval do not debit the refund account. Ordinary refund eligibility starts only after the item is received and inspection passes (per supplied business policy).
- A server-side admin authorization transaction verifies the return state/version, inspection evidence, exact selected unit claims, no prior refund allocation for those units, captured payment state, no open reconciliation, and available payment balance.
- That transaction writes an immutable allocation/case amount, reserves the amount, creates the refund attempt and fixed idempotency key/body, and advances a ledger revision atomically.
- `reserved`, `submission_pending`, `submission_unknown`, `provider_accepted`, and `reconciliation_required` all continue to consume available refund balance. No browser timeout, provider timeout, missing webhook, or ambiguous read releases funds.
- Provider `processed` plus exact payment/refund/amount/currency match moves the amount from reserved to processed, consumes unit allocations, appends a ledger event, and closes the refund case in one transaction.
- Release reservation only after authoritative terminal `failed` provider evidence is matched to the exact operation and all provider/ledger totals reconcile. If an external refund exists but cannot be mapped, block the payment and require finance/admin reconciliation.
- A cancelled order’s full-order refund and all partial-return refunds must use the same payment account transaction. Full cancellation must reserve the remaining whole balance and be mutually exclusive with partial return submissions; no separate legacy path may bypass the shared gate.
- Separate refund requests for different units may proceed sequentially or concurrently only if the transaction atomically reserves distinct units and checks the shared remaining balance. Start with per-payment serialization if there is any provider/account uncertainty.

### Case states and customer/finance meanings

Keep these concepts distinct:

| State | Meaning | Reserves refund balance? |
|---|---|---:|
| Return requested / evidence review / under review | Customer requested a remedy; evidence or admin review pending | No |
| Return approved | Admin accepted the return request only | No |
| Item received | Casaio has recorded physical receipt | No, until inspection and refund authorization |
| Inspection passed / failed | Recorded condition/disposition decision | No by itself |
| Refund authorized | Admin approved the exact amount and basis, but no provider operation persisted yet | Reserve in the same transaction that creates the attempt |
| Reserved | Immutable amount allocated to this operation | Yes |
| Submission pending / unknown | Provider request submitted or outcome ambiguous | Yes |
| Provider accepted/pending | Razorpay refund ID/status is known but not final | Yes |
| Processed | Provider reports final processed state and local ledger transaction committed | Amount moves to processed; unit consumed |
| Failed | Exact provider operation is authoritatively terminal failed and reservation released | No after reconciled release |
| Reconciliation required | Provider and local state disagree or are incomplete | Yes; fail closed |

“Approved” and “refund issued” must remain separate customer-facing statuses. Do not promise a refund date from a pending provider state.

## 7. Razorpay provider findings

This section is based on current Razorpay-hosted API/webhook documentation, not a live account check. Casaio credentials, enabled events, payment-method mix, and account-specific eligibility were not inspected.

- The normal Refund API is `POST /v1/payments/:id/refund`; Razorpay’s docs state that refunds are initiated only for captured payments. The amount is an integer in the smallest unit of the payment currency. A successful response includes a refund ID, payment ID, amount, currency, and status. Documented refund statuses are `pending`, `processed`, and `failed`; `processed` is described as final. See [Create a Normal Refund](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/create-normal/) and [Refunds API overview](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/).
- Razorpay documents partial refunds, but also documents that some gateways/payment methods support only full refunds. It documents errors for refund amount exceeding captured amount, fully refunded payment, minimum INR 1.00, payment not captured, insufficient merchant balance, and normal refunds on payments older than six months. Thus “the API supports partial refunds generally” does **not** prove that every Casaio payment method or every Casaio account payment is eligible. Confirm method-specific partial refund behavior, age limits, balance/funding policy, and current account capabilities with Razorpay. Same normal refund endpoint documentation includes these constraints: [Create a Normal Refund](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/create-normal/).
- Razorpay documents `X-Refund-Idempotency` for normal refunds: use one unique key per operation and the same key plus identical body for an ambiguous retry; a different body with the same key conflicts, and an in-flight duplicate may return HTTP 409. The key must be at least 10 characters and use alphanumeric characters, hyphen, or underscore. See [Create a Normal Refund (Idempotent Request)](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/normal-refunds-idempotent/). Current cancellation code follows this contract by persisting a stable attempt/key/body first.
- Refunds for a payment can be fetched with `GET /v1/payments/:id/refunds`; docs say the default returns only the last 10 and `count`/`skip` can paginate. Casaio’s cancellation flow explicitly paginates before submission. See [Fetch Multiple Refunds for a Payment](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/fetch-multiple-refund-payment/).
- Razorpay webhook delivery is asynchronous and at-least-once; duplicate events are expected and events may arrive out of order. `x-razorpay-event-id` is a unique event identity. This is documented in [Webhook Best Practices](https://hdfcbank-collectnow-docs.razorpay.com/webhooks/best-practices/) and [Payments Webhook Events](https://hdfcbank-collectnow-docs.razorpay.com/webhooks/payments/). The payment event docs also show that a captured payload carries payment amount, currency, `amount_refunded`, and `refund_status`, and warn an authorization snapshot need not represent the payment’s later state.
- Current application webhook handling verifies HMAC over the raw body and uses exact refund/payment IDs plus transaction state transitions. The route does not persist the Razorpay `x-razorpay-event-id` header as a general event ledger; duplicate handling instead depends on active attempt state or deterministic legacy refund evidence keys. A future general ledger should persist a provider event ID when supplied and still be idempotent by refund ID/status because event delivery is at-least-once.
- Razorpay normal refund docs say a normal refund may take 5–7 working days; do not surface that as a Casaio guarantee without confirming account/payment-method behavior and approving customer policy. The docs also describe refund API idempotency separately from receipt behavior; Casaio must preserve both a unique receipt for each distinct refund and the unique idempotency header per request.

### Provider confirmations required

Ask Razorpay Support or verify in the authenticated Dashboard/test account before implementation or rollout:

1. Does Casaio’s account support multiple sequential and concurrent partial refunds for each enabled method (cards, UPI, net banking, etc.)? Are there method/gateway exceptions or per-payment limits?
2. Is `X-Refund-Idempotency` enabled for Casaio’s account, region, and exact normal-refund endpoint? What are its persistence/scope rules and behavior after a long outage?
3. How should Casaio reconcile `pending`, `processed`, `failed`, and any reversal/adjustment events? Which refund webhook events must be configured, and does the refund event contain enough stable data to correlate the case?
4. What is the actual account refund-age limit, merchant-balance requirement, funding/negative-balance behavior, and whether a refund can be created against this payment type?
5. Confirm whether provider refund list pagination returns every refund required for reconciliation and how to identify out-of-band Dashboard refunds.

No answer above was verified against production account settings in this audit.

## 8. Security, race, and failure analysis

| Scenario | Current evidence/limitation | Safe required outcome in a future ledger |
|---|---|---|
| Two admins approve returns for overlapping units | Return case transitions use expected-version CAS, and submitted cases already have deterministic per-unit claims. Claims prevent a second request from claiming an active/consumed unit. Approval itself does not calculate/reserve a refund. | At refund authorization, transactionally verify the exact unit claim belongs to this case and has not already been consumed/reserved. Only one allocation wins. |
| Two refund operations for different units of the same payment | No return refund operation exists. Current cancellation uses one active pointer only; it is not a multi-attempt reservation account. | Serialize/check all operations against one payment ledger; cumulative processed + outstanding reserved + new amount cannot exceed verified capture. |
| Cancellation races with return refund | Presently no return refund endpoint, but the unit claims and cancellation state are separate. `submitReturnRequest` can create manual-review claims for a non-captured/refund state and does not explicitly reject cancelled order status. | Cancellation and returns must share the same account transaction and policy; full cancellation reserves remaining balance atomically and blocks return refunds after full refund/cancellation. |
| Browser/API retry after refund timeout | Current cancellation marks `submission_unknown`, retains same attempt and retries same key/body after provider reconciliation. | Reuse the same attempt identity, receipt, idempotency key, and byte-equivalent body. Never create a new refund attempt until the prior result is resolved. |
| Process crash after Razorpay accepts refund but before Firestore update | Current cancellation path can leave provider-side refund and local unknown state; subsequent operation fetches provider payment/refunds and matches the frozen receipt. This is a sound recovery pattern for its one attempt. | Retain amount reservation, query provider by payment/refund, reconcile exact amount and ID, apply one transaction; do not release on timeout. |
| Duplicate refund webhook | Current active attempt transitions are transactional/idempotent. Legacy evidence uses a deterministic document key and checks it transactionally. | Deduplicate provider event IDs and also make refund ID/status application idempotent; a duplicate must not increase the cumulative amount twice. |
| Out-of-order `refund.failed` / `refund.processed` | Current active state transitions prevent terminal succeeded/failed downgrades; legacy webhook checks terminal order state/status. Razorpay itself warns webhook event order is not guaranteed. | Fetch authoritative current refund state when event ordering conflicts; use monotone state rules; never let stale failure undo processed funds or vice versa. |
| Partial refund webhook with no matching current attempt | Current legacy route puts partial/unmapped/mismatched/unknown-balance records into `refundWebhookReview` and opens reconciliation instead of automatically claiming item allocations. | Persist and block the payment account; map only by unique exact provider ID/payment/amount/receipt/notes; ambiguous records require manual review. |
| Provider reports processed but Firestore update fails | The provider action cannot be rolled back by the Firestore failure. Current durable attempt and webhook retry are recovery mechanisms, not proof every local state was committed. | Keep funds reserved/unknown until a retried signed webhook or provider fetch applies the state; no second refund or unit release. |
| Unknown status, invalid amount/currency, capture amount missing | Existing cancellation marks reconciliation required on provider mismatches. Historical records may lack amount/refund balance. | Block new refunds and fulfillment/accounting decisions until a human resolves provider evidence. |
| Candidate refund exceeds remaining payment | Current cancellation requests full order amount only and checks `amount_refunded`; legacy webhook checks cumulative amount against order total. There is no general concurrent return balance cap. | Transactionally enforce the captured-payment cap in paise across every cancellation/return refund attempt. |
| Legacy order with no stable `itemId`, capture amount, or known prior refunds | Return repository routes missing stable IDs to manual review; cancellation attempt needs a known expected order total and provider evidence. Legacy partial refund events go to review. | No automatic partial refund; reconcile order, payment and all provider refunds manually; create a backfill only from authoritative evidence, never infer acceptance or financial events. |

### Confirmed controls

- Customer ownership is checked before cancellation reservation and return request creation.
- Admin return decisions are route-authenticated, version checked, reasoned, and appended to an event history.
- Return unit claims are deterministic and transactionally created; rejected cases release their active unit claims; approved cases retain them.
- Refund attempt state changes validate the payment/order/attempt pointer and provider amount/currency/ID evidence.
- Unknown cancellation submission is not treated as failure and does not free the attempt.
- Browser clients do not directly read/write return collections under current Firestore rules.

### Current gaps

- No shared refund account or append-only double-entry/financial event ledger.
- No durable captured amount/currency snapshot on order.
- `refundedAmountPaise` can be absent and is not updated by every current full refund success path.
- The cancellation refund attempt schema is hard-coded to full-order cancellation receipt/reason and uses one active pointer.
- A return unit claim is not a refund allocation or a reserved amount.
- No inspection state or evidence-backed inspection API.
- No `consumed` transition for unit claims after an actual return refund (there is no refund integration).
- No return-to-refund case mapping or provider refund ID per return.
- No complete reconciliation control that blocks all new refunds until every `refundWebhookReview` record for the payment is resolved.
- Return request repository does not explicitly exclude cancelled/refunded orders; those may become manual-review cases if delivery/unit conditions pass. Future refund endpoints must re-check payment/account eligibility at operation time.

## 9. Supplier earnings interaction

Supplier earnings are not implemented. Existing `Product.costPerItem` is private catalog data and can later change; `OrderItem` deliberately excludes it. Seller `commissionRatePercent` is a mutable profile setting, not a frozen transaction record. No supplier earnings ledger or settlement batch was found.

Before an earnings phase, freeze at order time at minimum: supplier ID, product/variant identity, quantity, wholesale cost per unit (if that is the agreed basis), customer selling price, discount allocation, tax allocation, paid shipping quote allocation (if relevant), and commission rule/version. Keep private financial values in server-only fields/collections.

Future settlement should distinguish:

1. Earning recorded from a captured order.
2. Earning pending delivery/return-window completion.
3. Earning eligible after carrier-confirmed delivery and the configured seven-day return window, with no open return, refund, cancellation, or payment reconciliation.
4. Settlement approved by admin.
5. Amount marked paid externally, with external reference and append-only audit.

An approved return awaiting receipt/inspection should hold the corresponding unit earning. A successful refund should post an immutable reversal/clawback tied to the refunded unit and refund attempt. Policy is needed for already-paid supplier earnings, negative balances, commissions, outbound/reverse freight, partial refunds, and supplier fault. Do not silently deduct a later refund from unrelated future earnings without approved terms and accounting design.

## 10. Inspection and refund timing design

The supplied operating policy requires Casaio admin control, physical inspection before ordinary refund eligibility, manual reverse pickup initially, and no automatic restocking. Current software has no receipt/inspection/refund transition. Recommended sequence:

```text
Return requested → evidence/admin review → approved
→ manual reverse logistics / item received
→ inspection passed | inspection failed
→ approved remedy and exact refund allocation
→ transactionally reserve balance + units + provider attempt
→ provider submission (pending / unknown / identified)
→ exact provider processed evidence
→ mark amount processed, consume unit claim, close case
```

Inspection failure should not automatically reject/close or return inventory without an approved decision matrix. Damaged, defective, wrong-item and other-reason remedies need owner/legal policy. A passed inspection alone also does not set a refund amount; the approved allocation and available-capture cap must be checked in the same transaction that creates the attempt.

## 11. Decision register

### Technical decisions (established from code/provider documentation)

- Current cancellation refund is full-order only and has one active attempt pointer.
- Current returns can reserve unit claims but cannot issue refunds.
- Order-time data has unit selling price and quantity but lacks per-unit discount, tax, shipping, wholesale cost, captured amount and a multi-refund financial ledger.
- Current GST extraction is tax-inclusive, 18%, applied to discounted merchandise total, with shipping outside that calculation; this describes code only.
- Razorpay documents normal partial refund capability, captured-only refunds, integer smallest-unit amounts, refund IDs/statuses, pagination, and `X-Refund-Idempotency`; payment-method exceptions exist. Account applicability must be confirmed.
- Provider webhooks are at-least-once and may be out of order; local state must be idempotent and reconcile from provider data.

### Business decisions — Casaio owner

| Decision | Why it blocks implementation |
|---|---|
| Are partial quantity refunds permitted, and can separate returns be submitted for the same order? | Defines unit claiming, customer terms, and refund case lifecycle. |
| Which reason codes qualify for refund, replacement, or another remedy? How are damaged/wrong/defective goods treated? | Current reasons collect data but do not define financial remedy. |
| What evidence is required and who pays reverse shipping? | Determines inspection/logistics and customer amount. |
| When does the refund window start, exact boundary, and how do delivery corrections affect it? | Provider delivery-time semantics are currently unverified. |
| What happens after failed inspection, missing return parcel, partial item condition, or customer refusal? | Determines rejection and disposition paths. |
| Are outbound shipping charges refundable for partial, one-item, and full-order returns? How are multiple supplier charges allocated? | Checkout has one combined customer shipping amount; no line-level allocation. |
| Does Casaio allow only one refund operation per payment at a time? | Conservative serialization reduces races and provider conflicts. |
| What customer communication/status and response-time language is approved? | Provider pending state is not a customer guarantee. |
| How should historical COD and old/ambiguous payment orders be handled? | Must not rewrite history or treat COD as a Razorpay payment. |

### Accounting/legal decisions — qualified Indian tax adviser/accountant

| Decision | Why it blocks implementation |
|---|---|
| Correct GST treatment for whole and partial product returns, including taxable value and credit-note requirements. | Existing aggregate inclusive GST cannot establish a compliant per-item refund. |
| Treatment and allocation of coupon/discount for GST and refund basis. | Discount is only stored as an order-level amount. |
| Tax treatment of outbound shipping, reverse shipping and shipping refund. | Shipping is an aggregate customer charge; actual carrier cost can differ. |
| Required invoice/credit-note fields and audit retention. | Current order/refund records are operational, not an approved tax-accounting ledger. |
| Supplier cost/commission treatment, earnings reversal, already-paid settlements, and negative balances. | No immutable cost/commission snapshot or earnings ledger exists. |
| Historical refund migration/reconstruction standards. | Some orders lack capture/refund detail and may require external records. |

## 12. Recommended implementation phases

1. **Decisions and provider confirmation:** resolve the owner/accountant register; obtain written Razorpay confirmation for partial refunds and idempotency on Casaio’s account/payment methods; verify refund event subscriptions and account funding/age limitations.
2. **Read-only legacy data inventory:** classify orders by captured payment ID, amount/currency proof, prior refund attempts, cumulative refund field, legacy review cases, return unit claims, and reconciliation state. Produce counts and sample anonymized cases; do not backfill financial facts from assumptions.
3. **Financial snapshots:** design and test immutable per-unit selling/discount/tax/shipping basis plus restricted supplier cost/commission basis. Decide whether new checkout orders get per-unit records in the same transaction; mark ambiguous historical records manual-only.
4. **Shared refund account and reservation engine:** create one order/payment authority used by cancellation and return refunds. Transactionally reserve units and paise, prevent cumulative over-refund and concurrent full/partial operations, and append immutable financial events.
5. **Inspection and admin approval:** add server-owned receipt/inspection/disposition records. Keep return approval separate from exact refund authorization; require strong admin role checks, expected versions, and immutable audit history.
6. **Provider adapter and reconciliation:** create a single server-side normal-refund adapter using frozen request, unique receipt and `X-Refund-Idempotency`; implement webhook/API convergence, event deduplication, exact provider matching, pending/unknown reservation retention, and admin reconciliation. Keep live operation feature-disabled until tests and provider confirmation pass.
7. **Customer and supplier projections:** expose only safe statuses, never mark refund processed before verified terminal provider evidence; separately implement supplier earnings only after financial snapshots and return/refund links are proven.
8. **Controlled rollout:** emulator and deterministic concurrency tests, provider test-mode verification (not production), audited dry-run migration for only records with authoritative source evidence, then an owner-approved limited rollout. No automatic bank transfers are in scope.

## 13. Exact blockers before partial-refund implementation

Partial refund coding should not start until all of these are resolved:

1. Approved discount allocation method and rounding/remainder behavior.
2. Accountant-approved GST/credit-note approach for partial and full returns.
3. Owner-approved outbound and reverse shipping refund/responsibility policy.
4. Exact partial quantity, reason/remedy, inspection-failure, and refund-timing rules.
5. Authoritative captured amount/currency and prior refund evidence, including policy for legacy orders where that evidence is missing.
6. Shared cancellation/return refund reservation design and transition plan; no old cancellation path may bypass the new cap.
7. Razorpay confirmation for Casaio account support across enabled payment methods, refund idempotency scope, provider status/webhook behavior, age limits, and balance requirements.
8. Reconciliation procedure for out-of-band dashboard refunds, `refundWebhookReview` items, duplicate/out-of-order events, and provider/Firestore divergence.
9. Supplier earnings treatment decisions before any future earnings become eligible against returnable/refundable units.

## 14. Test strategy for the implementation phase

### Domain/allocation

- Integer paise inputs, safe-integer overflow, zero/minimum refund, exact sums, proportional discount allocation and deterministic tie-breaks.
- Repeated/sequential partial quantities across several items/suppliers; aggregate discount/tax/shipping allocation caps.
- Unit snapshot immutability after catalog/coupon/tax/commission edits.
- Legacy order without stable item ID, captured amount/currency, or complete refund history fails closed/manual review.

### Transactions and concurrency

- Two simultaneous return cases cannot claim the same item/unit.
- Two admin actions with stale case version: exactly one state transition/event wins.
- Two distinct approved refunds racing against the same captured balance: reservations serialize and total cannot exceed capture.
- Full cancellation racing with one or more partial return refunds: one shared account determines the winner; no double reservation.
- Duplicate reservation request returns same attempt/key/body; a new independent refund receives a unique key/receipt only after prior balance is safely released/processed.
- Rejected request releases only its own pre-submission allocation; ambiguous/pending provider states never release funds or unit claims.

### Provider/reconciliation

- API pending/processed/failed, invalid ID/amount/currency/payment, method-not-supported, over-capture, provider 409, timeout, crash after acceptance, and insufficient balance.
- Same idempotency key plus identical body on safe retry; no new attempt on unknown status.
- Duplicate `refund.processed`, duplicate `refund.failed`, processed then late failed, failed then later authoritative processed/correction, out-of-order webhook and webhook-before-response.
- Provider refund list pagination beyond 10 records; out-of-band/dashboard refund; missing refund ID mapping; legacy review record blocks new reservations.
- Provider processed while Firestore update fails, followed by retry/reconciliation without duplicate ledger posting.

### Security and projections

- Customer cannot submit amount, payment ID, eligibility, inspection state, provider status, policy revision, or refund ID.
- Customer access is order-owned; suppliers cannot read/write refund cases or costs; admins require active admin authorization.
- Firestore Rules deny browser writes to financial ledger, allocations, attempts, and events.
- Customer projection does not expose supplier-private cost/commission, raw provider payload, reconciliation notes, or internal event metadata.
- COD/historical orders remain readable and cannot enter Razorpay refund path.

## 15. Audit boundaries and result

- Read-only source and documentation inspection was performed. No application code, package/configuration, Firestore rule, or environment file was changed.
- No Razorpay or Shiprocket API call, refund, shipment, production write, migration, deployment, staging, or commit was performed.
- Account-specific Razorpay capabilities, webhook dashboard configuration, balances, and actual historical refund completeness remain unverified.
- This report is a technical/accounting design audit, not tax, legal, or financial advice.
