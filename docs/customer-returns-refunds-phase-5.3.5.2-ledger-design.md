# Casaio Phase 5.3.5.2 — Shared Refund Ledger Architecture Design

**Prepared:** 2026-12-07  
**Status:** Read-only design proposal. No application code or production state was changed.

## 1. Executive summary

Casaio should replace the current cancellation-only refund pointer and aggregate refund field as the financial authority with one **per-order, per-captured-payment refund account**. The account must be shared by full cancellation refunds and future partial return refunds. Every refund operation reserves integer INR paise in a Firestore transaction before contacting Razorpay. Its immutable request, provider ID, per-unit allocations, and append-only financial events are linked to that account.

The account document is the transaction serialization point. It records the verified captured amount/currency and the current processed/reserved totals. A Firestore transaction checks the remaining amount, return-unit ownership, order/case state, existing operations, and reconciliation status before creating a reservation. The provider call happens only after that transaction commits. Pending, unknown, provider-accepted, and reconciliation-required operations continue to reserve funds. A browser timeout can never release a reservation.

The design must keep refund **amounts blocked** while coupon allocation, GST/credit-note treatment, outbound shipping refundability, reverse-shipping responsibility, and supplier commission adjustments are unresolved. No amount is inferred from defaults. A complete legacy payment/refund history is a prerequisite for automatic refund eligibility; incomplete history becomes reconciliation-required/manual-only.

## 2. Current architecture and source map

The following are current code findings, not proposed behavior:

| Concern | Current source and behavior |
|---|---|
| Payment and order types | [`src/types/order.ts`](../src/types/order.ts#L35): `RefundAttempt` is cancellation-specific; `OrderPayment.activeRefundAttemptId` is a single pointer; `refundedAmountPaise` is optional; no persisted `capturedAmountPaise` or capture currency snapshot exists. `OrderItem` has `itemId`, order-time `unitPrice`, `quantity`, and `totalPrice`, but no unit-level discount/tax/shipping allocation. |
| Trusted payment verification | [`src/app/api/payment/verify/route.ts`](../src/app/api/payment/verify/route.ts#L108) fetches a Razorpay payment and checks captured state, payment/order IDs, amount against `pricing.totalAmount`, and currency. It records payment ID/status/paid time in the transaction but not a dedicated verified capture record. [`src/app/api/payment/webhook/route.ts`](../src/app/api/payment/webhook/route.ts#L513) validates signed captured-payment events against order amount and INR. |
| Cancellation reservation | [`src/lib/payment/refund-attempts.ts`](../src/lib/payment/refund-attempts.ts#L179) `reserveCancellationRefundAttempt` validates customer ownership, order/cancellation state, captured payment, fulfillment, shipment delivery, active attempt, attempt history, and reconciliation; it reserves the full order total and sets `payment.activeRefundAttemptId`. |
| Cancellation provider call/recovery | [`src/lib/orders/cancellation-refund.ts`](../src/lib/orders/cancellation-refund.ts#L31) `fetchAllRefunds` paginates provider history. `processOnlineCancellation` at line 51 validates the payment and existing refunds, persists `submission_unknown` before sending, uses one frozen request body/key, and reconciles exact provider evidence. It does not create a replacement order or refund attempt on timeout. |
| Attempt state machine | [`src/lib/payment/refund-attempts.ts`](../src/lib/payment/refund-attempts.ts#L293) `transitionRefundAttempt` validates the order pointer, payment ID, provider refund ID, amount, currency, receipt/notes, and allowed transitions in a Firestore transaction. Success finalizes whole-order cancellation and inventory restoration only if the cancellation-specific conditions still hold. |
| Cancellation routes | Customer route [`src/app/api/orders/[orderId]/cancel/route.ts`](../src/app/api/orders/%5BorderId%5D/cancel/route.ts#L7) dispatches to online cancellation or historical COD cancellation. Admin queue is `src/app/api/admin/orders/cancellations/route.ts`; per-order admin action is [`src/app/api/admin/orders/[orderId]/cancel/route.ts`](../src/app/api/admin/orders/%5BorderId%5D/cancel/route.ts#L49), and both online paths call the same service with admin attribution. All Razorpay cancellation operations must be routed through the future shared account. COD must remain outside it. |
| Refund webhook | [`src/app/api/payment/webhook/route.ts`](../src/app/api/payment/webhook/route.ts#L79) verifies the raw-body HMAC. Active attempts match payment/refund IDs and exact amount/currency before calling `transitionRefundAttempt`. |
| Legacy refund webhook path | The same webhook route’s branch around lines 214–405 processes refunds without a usable active attempt. It compares against order total and `refundedAmountPaise`, records partial/ambiguous cases in `refundWebhookReview`, and opens reconciliation. It is not a per-unit refund ledger. |
| Legacy review | [`src/lib/payment/refund-webhook-review.ts`](../src/lib/payment/refund-webhook-review.ts#L17) records review evidence and versioned admin actions; `src/app/api/admin/refund-webhook-review/route.ts` exposes the queue. A note/review action does not itself create trusted provider evidence or a unit allocation. |
| Return unit claims | [`src/lib/returns/repository.ts`](../src/lib/returns/repository.ts#L50) `submitReturnRequest` transactionally claims each `(orderId,itemId,unitIndex)` and stores a unit snapshot; a different request cannot claim an active or consumed unit. `transitionReturnRequest` at line 182 version-checks admin state changes and releases claims on rejection. No refund amount is reserved there. |
| Return states and order-time prices | [`src/lib/returns/domain.ts`](../src/lib/returns/domain.ts#L98) currently ends at requested/review/approved/rejected/closed; approval is terminal. `OrderItem.unitPrice` is the immutable order-time selling basis currently available. Wholesale `costPerItem` is deliberately omitted from `OrderItem`, and seller commission is a mutable profile field. Supplier earnings are not implemented. |
| Access control | Current Firestore rules deny browser access to return claims/records; new ledger collections should also deny all direct client access. Admin SDK bypasses rules, so every API/service must still perform server authentication and role/ownership checks. |

Current cumulative-field gap: `refundedAmountPaise` is set in portions of the legacy full/partial webhook path (`src/app/api/payment/webhook/route.ts` around lines 292, 312, 337, 352, and 380), but **not** in all successful current attempt transitions (`src/lib/payment/refund-attempts.ts` around lines 413–465). It is therefore not a complete financial ledger. `activeRefundAttemptId` constrains one cancellation attempt, not multiple independently reserved refunds.

## 3. Architecture diagram

```mermaid
flowchart TD
  Customer[Customer return request] --> ReturnCase[Return case and unit claims]
  Admin[Admin approval and inspection] --> Authz[Server refund authorization]
  Cancel[Customer/admin full cancellation] --> Authz
  ReturnCase --> Authz
  Authz --> Tx[Firestore transaction]
  Tx --> Order[Order and payment state]
  Tx --> Account[Canonical refund account<br/>captured / processed / reserved / blocked]
  Tx --> Alloc[Immutable per-unit refund allocations]
  Tx --> Reserve[Refund reservation]
  Tx --> Attempt[Provider attempt and frozen request]
  Tx --> Event[Append-only ledger event]
  Attempt --> Provider[Razorpay normal refund API]
  Provider --> Webhook[Signed refund webhook]
  Provider --> Reconcile[Server-side provider fetch/reconciliation]
  Webhook --> Apply[Validated idempotent apply transaction]
  Reconcile --> Apply
  Apply --> Account
  Apply --> Event
  Apply --> Attempt
  Apply --> Alloc
  Account --> Projection[Customer-safe/admin/supplier projections]
```

The browser never writes the ledger, chooses an amount, supplies a provider status, or marks a refund processed. Provider submission/fetch occurs outside Firestore transactions; all local reservation and state application occurs in transactions.

## 4. Proposed collections and document schemas

Names below are illustrative. Prefer an order-scoped structure because one order currently has one authoritative Razorpay payment, while retaining the real provider payment ID as data. If later orders can have multiple captured payments, account identity must include the payment ID and allocation accounting must split/order against those captures explicitly.

### 4.1 Canonical account: `orders/{orderId}/refundLedger/account`

This is the **single authority and contention point** for the order’s captured payment and refund capacity.

```ts
type RefundLedgerAccount = {
  schemaVersion: 1;
  orderId: string;
  provider: 'razorpay';
  paymentId: string;
  currency: 'INR';
  capture: {
    capturedAmountPaise: number; // immutable after verified capture
    verifiedAt: FirestoreTimestamp;
    evidenceSource: 'verified_payment_fetch' | 'signed_payment_captured_webhook' | 'reconciled_provider_fetch';
    evidenceRef: string; // internal event/verification record, never a client credential
    orderTotalPaiseAtCapture: number;
  };
  processedRefundedPaise: number; // cumulative successful refunds applied once
  reservedRefundPaise: number; // sum of all nonterminal reservations
  availableRefundPaise: number; // derived/cache; must equal captured - processed - reserved
  revision: number;
  reconciliation: { required: boolean; status: 'clear' | 'open' | 'resolved'; reason?: string };
  refundSubmissionsBlocked: boolean; // policy/provider/legacy gate, fail-closed
  policyVersions?: { allocation?: string; tax?: string; shipping?: string };
  createdAt: FirestoreTimestamp;
  updatedAt: FirestoreTimestamp;
};
```

Rules:

- `capture` is written once only from trusted server verification/provider reconciliation; clients cannot write it. An amount/currency mismatch, second unexpected captured payment, missing evidence, or uncertain capture blocks refunds.
- `processedRefundedPaise` and `reservedRefundPaise` are transactionally maintained projections of immutable events/reservations. `availableRefundPaise` is derived from them and must be checked for equality; it is never independently trusted.
- Provider-reported `amount_refunded` is a separate observation, not a direct increment. Reconciliation compares it with local verified refund IDs/events. A mismatch opens a block; the system does not blindly overwrite the local ledger.
- Any financial event transaction reads and updates this document, so competing operations conflict/retry against one Firestore document revision.
- If one Casaio order has more than one captured Razorpay payment, block automated refunds until the payment-allocation model is explicitly designed. Do not guess which capture funded which item.

### 4.2 Immutable per-unit allocation: `orders/{orderId}/refundAllocations/{unitKey}`

`unitKey = SHA-256(orderId + NUL + orderItemId + NUL + unitIndex)`; create-only document identity makes the physical unit unique in the refund system.

```ts
type RefundUnitAllocation = {
  schemaVersion: 1;
  allocationId: string;
  orderId: string;
  paymentId: string;
  orderItemId: string;
  unitIndex: number;
  returnId?: string;
  supplierId?: string; // server-only finance field
  currency: 'INR';
  originalBasis: {
    itemSellingPaise: number;
    discountPaise?: number; // absent/blocked until approved rule and snapshot exist
    taxPaise?: number; // absent/blocked until accountant-approved rule exists
    outboundShippingPaise?: number; // absent/blocked until owner/accountant decision
    merchandiseRefundCapPaise?: number;
    allocationPolicyStatus: 'ready' | 'blocked';
    allocationPolicyVersion?: string;
  };
  allocatedRefundPaise?: number; // written once only after policy readiness and admin authorization
  state: 'unallocated' | 'reserved' | 'processed' | 'released' | 'manual_review';
  activeOperationId?: string;
  sourceReturnClaimId?: string;
  sourceOrderItemSnapshotHash: string;
  createdAt: FirestoreTimestamp;
};
```

No default tax, discount, or shipping amount is allowed. Before policy decisions are approved, records may have `allocationPolicyStatus='blocked'` and must not be authorized for provider submission. Allocation financial inputs are immutable; a corrected decision creates an audited superseding allocation version only before any provider submission, with the old record retained.

Return unit claims remain the return workflow’s case-ownership record. Refund allocation is a separate financial claim. The refund transaction must verify the unit claim exists, is active, belongs to the same order/customer/return case, and selected unit index matches the immutable order item. Once a refund processes, the refund allocation becomes `processed` and the return unit claim becomes `consumed` in the same local transaction. No customer browser can release either record.

### 4.3 Reservation: `orders/{orderId}/refundReservations/{operationId}`

```ts
type RefundReservation = {
  schemaVersion: 1;
  operationId: string;
  orderId: string;
  paymentId: string;
  amountPaise: number;
  currency: 'INR';
  allocationIds: string[]; // fixed unit allocation set, or explicit full-cancellation basis
  refundKind: 'cancellation_full' | 'return_partial';
  caseId?: string;
  attemptId: string;
  state: RefundOperationState;
  stateVersion: number;
  createdBy: { uid: string; role: 'admin' | 'customer'; actionId: string };
  createdAt: FirestoreTimestamp;
  updatedAt: FirestoreTimestamp;
  releasedAt?: FirestoreTimestamp;
  releaseEvidenceRef?: string;
};
```

The reservation is created in the same transaction that adds its amount to `reservedRefundPaise`. No reservation is based on a browser amount or provider call response.

### 4.4 Provider attempt: `orders/{orderId}/refundAttempts/{attemptId}`

Extend the existing subcollection compatibly, but introduce a new schema version and general operation type; do not reinterpret old cancellation-only records.

```ts
type RefundProviderAttempt = {
  schemaVersion: 2;
  attemptId: string;
  operationId: string;
  orderId: string;
  paymentId: string;
  amountPaise: number;
  currency: 'INR';
  requestBody: { amount: number; speed: 'normal'; receipt: string; notes: Record<string, string> };
  requestBodyJson: string; // frozen bytes/string for all retries of this operation
  requestHash: string;
  idempotencyKey: string; // unique per distinct provider operation
  receipt: string; // unique per distinct provider operation, per confirmed provider contract
  providerRefundId?: string;
  providerStatus?: 'pending' | 'processed' | 'failed';
  state: RefundOperationState;
  stateVersion: number;
  submissionStartedAt?: FirestoreTimestamp;
  providerObservedAt?: FirestoreTimestamp;
  lastReconciledAt?: FirestoreTimestamp;
  createdAt: FirestoreTimestamp;
  updatedAt: FirestoreTimestamp;
};
```

Every retry of the **same** operation uses the same request body, receipt, and idempotency key. A genuinely distinct refund requires its own operation ID, receipt, and idempotency key, and is permitted only after the prior operation is resolved and the account cap still permits it. A request body can never be edited after its first possible submission.

### 4.5 Append-only event journal: `orders/{orderId}/refundLedger/events/{eventKey}`

```ts
type RefundLedgerEvent = {
  schemaVersion: 1;
  eventKey: string; // deterministic operation transition/provider event identity
  orderId: string;
  operationId?: string;
  attemptId?: string;
  allocationIds?: string[];
  type:
    | 'capture_verified' | 'reservation_created' | 'submission_started'
    | 'submission_unknown' | 'provider_refund_identified'
    | 'refund_processed' | 'refund_failed_verified'
    | 'reservation_released' | 'reconciliation_opened' | 'reconciliation_resolved'
    | 'legacy_balance_imported';
  amountPaise?: number;
  currency: 'INR';
  providerPaymentId?: string;
  providerRefundId?: string;
  providerEventId?: string;
  providerStatus?: string;
  actorUid?: string;
  actorRole?: string;
  evidenceRef?: string;
  reasonCode?: string;
  createdAt: FirestoreTimestamp;
};
```

Event IDs must be stable and unique (for example a hash of the Razorpay event ID plus event type, or the verified refund ID plus normalized transition). If an event key exists, the transaction returns the prior result and does not change cumulative money a second time. A webhook event payload/signature is evidence, not a mutable event record; retain only necessary normalized fields and a safe evidence reference.

## 5. Integer-INR-paise accounting invariants

Every amount is a positive/non-negative safe integer in INR paise. Rupee floats are not accepted by refund services or provider adapters. Convert the original amount at a trusted boundary with the existing money helper, validate `Number.isSafeInteger`, and reject overflow or sub-provider-minimum amounts.

For each ledger revision:

```text
availableRefundPaise = capturedAmountPaise
                     - processedRefundedPaise
                     - reservedRefundPaise

processedRefundedPaise >= 0
reservedRefundPaise >= 0
availableRefundPaise >= 0
processedRefundedPaise + reservedRefundPaise <= capturedAmountPaise
```

For every new operation:

```text
candidateAmountPaise > 0
candidateAmountPaise <= availableRefundPaise
sum(allocation amounts) == candidateAmountPaise
each unit allocation is unique and unused
```

Full cancellation reserves the remaining authorized cancellation amount atomically under the same cap; it must not have an alternate accounting path. A refund for shipping, tax, or discounts cannot be constructed while those allocations are policy-blocked. Provider-reported totals that disagree with the local event/attempt sum freeze the account pending reconciliation.

## 6. State model and reservation semantics

### State meanings

| State | Meaning | Counts as reserved? | Permitted next handling |
|---|---|---:|---|
| `draft` | Admin/return workflow is preparing an amount; no provider request can have been sent. | No | Edit/validate draft, then transactionally reserve; abandon draft without money movement. |
| `reserved` | Immutable request and amount are committed locally; provider call has not started. | Yes | Start exactly this attempt or cancel only if a server proves no outbound call began. Prefer advancing to submission state immediately. |
| `submission_pending` | Durable submission-start marker is written; provider request may be in flight or accepted. | Yes | Process exact response, webhook, provider fetch, or mark unknown on transport ambiguity. Never release on timeout. |
| `submission_unknown` | No trustworthy outcome was obtained. | Yes | Reconcile by provider payment/refund list and exact request identity; retry only same key/body if supported and policy allows. |
| `provider_accepted` | Exact provider refund ID is known and status is pending. | Yes | Await webhook/fetch; do not submit another refund for this operation. |
| `processed` | Exact provider operation has authoritative final processed evidence and local ledger transaction has applied once. | No longer reserved; amount is committed as refunded. | Terminal, idempotent duplicate observations only. |
| `failed` | Exact provider operation has been reconciled to a terminal no-funds-moved outcome. | No, after explicit release transaction | Terminal for that attempt. Any new operation requires a fresh authorization/attempt after provider and balance reconciliation. |
| `reconciliation_required` | Provider/local facts conflict, are missing, or cannot be safely correlated. | **Yes** | Admin/finance reconciliation only; return to a normal state only through an audited transaction with verified evidence. |

### State transitions

```text
draft → reserved → submission_pending
                         ├─→ provider_accepted → processed
                         ├─→ processed              (immediate response)
                         ├─→ submission_unknown
                         ├─→ failed                 (only after verified terminal failure)
                         └─→ reconciliation_required

submission_unknown → provider_accepted | processed | failed | reconciliation_required
provider_accepted  → processed | failed | reconciliation_required
reconciliation_required → provider_accepted | processed | failed | reserved
                           only via audited provider reconciliation
```

`failed` is not a shortcut based on a browser error or a lone stale webhook. Before releasing its reservation, the server must establish that this exact provider refund is terminal and that the provider payment’s refund total/refund list reconcile to all known operations. If Razorpay cannot guarantee terminal failure or a delayed processed event remains possible, keep the account blocked and reservation held; a future event must not race against a released amount. A release transaction records provider evidence, reduces reserved paise once, marks the operation failed, and appends both failure/release events atomically.

`processed` moves amount from reserved to processed in one transaction, adds one append-only event, marks selected unit allocations processed and their claims consumed, and advances the account revision. An out-of-order failure after processed cannot downgrade it. If `processed` arrives while the local attempt is unknown, the exact refund/payment/amount/currency match can resolve the attempt and apply exactly once. If any evidence does not match, set reconciliation-required and retain the reservation.

## 7. Transaction boundaries and concurrency

### 7.1 Authorize/reserve transaction

The server service accepts identifiers and an action/idempotency key, not a client amount. Before writes, one Firestore transaction reads:

1. order and canonical refund account;
2. current verified payment/capture identity;
3. return case, current version, selected unit items and unit claims, or cancellation eligibility/fulfillment/shipment data;
4. each deterministic refund-unit allocation document;
5. target operation/idempotency document and any existing reservation;
6. reconciliation status and known attempt/event references required by bounded operation rules.

It validates active admin role for refunds; exact customer/order association as needed for cancellation initiation; captured Razorpay state and payment ID; captured currency `INR`; no payment/refund reconciliation block; no duplicate allocation; inspection pass and approved amount breakdown for ordinary return refunds; no active full cancellation/competing operation under the initial conservative serialized policy; available paise; policy versions `ready`; and no legacy unknown balance.

Writes in the same transaction:

- create immutable unit allocation(s) if not already present and authorized;
- create reservation, attempt, and frozen provider request;
- update account `reservedRefundPaise`, derived available amount, revision, and any busy-operation pointer/lease if serialization is enforced;
- update return case refund authorization projection or cancellation state without falsely marking provider outcome;
- append `reservation_created`/authorization event(s).

Transaction callbacks must have no network/provider calls and no non-idempotent side effects because Firestore may retry them. Keep unit counts bounded and avoid provider fetch inside the transaction.

### 7.2 Provider submission

After reservation commits, write/transition a durable `submission_pending` marker before making the HTTP call. If the process crashes after this marker, assume the provider may have received the request. Call Razorpay with frozen amount, currency/payment ID, unique receipt and idempotency key. Never construct a replacement refund operation because of timeout or browser retry.

### 7.3 Apply provider response/webhook/reconciliation

Normalize provider evidence server-side. Verify payment ID, refund ID, amount, INR currency, receipt/notes where present, and allowed state. Then transact on the same account document, operation, reservation, unit allocations, return/cancellation record, event key, and provider-event dedupe record. The transaction either applies the full state change once or records a reconciliation block; it never partially updates account totals.

### 7.4 Concurrency serialization

At minimum, every operation for a payment reads and writes the canonical account doc. Firestore transaction contention serializes concurrent reserve attempts; on retry, the loser sees updated available funds or an active operation and conflicts. The initial rollout should allow **one provider submission in flight per payment** until Razorpay account behavior is confirmed. This avoids a difficult race where different partial refund requests could both pass based on separate stale provider snapshots.

Distinct pending provider refunds may later be permitted only if the shared local reservations remain atomic, each provider operation has unique idempotency identity, and provider support/limits are confirmed. Local concurrency safety does not itself prove the payment method/provider accepts concurrent partial refunds.

## 8. Idempotency design

- **Client-to-Casaio request:** require an opaque client action key only for replay protection; derive a stable operation identity under the authenticated order/case. The client never chooses amount, state, provider IDs, policy revision, or timestamp.
- **Financial operation:** one immutable operation ID per distinct authorized refund. A duplicate admin/client request with the same action key returns the existing result; a different key cannot allocate an already-reserved/processed unit.
- **Razorpay request:** persist one unique `X-Refund-Idempotency` key and exact serialized body per operation. Retry that same operation only with the same key and byte-equivalent payload. Use a unique provider receipt per distinct refund operation; do not reuse the cancellation-only `cancel_{orderId}` receipt for return refunds. Confirm account-specific contract before enabling.
- **Webhook:** store provider `x-razorpay-event-id` where supplied. Also dedupe by refund ID plus normalized state because events may repeat. Deduplication is committed in the same transaction that changes balances.
- **Reconciliation:** provider list results are observations. Import each external refund once by provider refund ID. Do not add `payment.amount_refunded` repeatedly as though each response were a delta; it is cumulative provider state.
- **Event journal:** use deterministic IDs and create-only events. Reapplying the same event returns already-applied, without incrementing processed amounts or consuming units twice.

## 9. Cancellation compatibility

### Existing behavior to preserve during migration

Customer `POST /api/orders/[orderId]/cancel` authenticates ownership, then calls `processOnlineCancellation` or the separate historical COD path. Admin cancellation uses the same online refund service with actor/reason metadata. The online service reserves full `pricing.totalAmount` in an order transaction, checks captured payment and provider refund history, then submits one exact normal refund. Captured-only, pre-supplier-work, undelivered-order checks and inventory restoration are cancellation-specific and remain necessary.

The shared ledger should receive a `cancellation_full` operation with an explicit whole-order allocation, not treat cancellation as a return unit. In its reserve transaction it should atomically require that no return refund is reserved/in flight and that no partial processed refund or prior cancellation consumes the cap. Conversely, a prior partial refund makes the remaining payment insufficient for a full-total cancellation; the existing cancellation route must return a review/conflict outcome rather than submit the old full amount.

### Existing cumulative field paths

- The legacy signed webhook branch writes `payment.refundedAmountPaise` in processed partial-review and full-refund cases (including around lines 292, 312, 337, 352, and 380 in `src/app/api/payment/webhook/route.ts`). Partial cases are recorded for manual review; full legacy cancellation can finalize order cancellation.
- Current `transitionRefundAttempt` success/failure transitions in `src/lib/payment/refund-attempts.ts` set status/refund ID/attempt state but do not consistently update `payment.refundedAmountPaise`. Therefore current full cancellation success may have a durable attempt/provider ID but no cumulative amount field.
- Existing `activeRefundAttemptId` is a single pointer, and `reserveCancellationRefundAttempt` refuses to silently create a second attempt when history exists. The new design must import this attempt rather than create a second provider request.

### Safe adapter and cutover

1. Add a shared server-side refund service behind a release gate. Both customer/admin cancellation routes and future return-refund routes must call it. Do not leave a parallel online-cancellation path that can call Razorpay outside the ledger.
2. Preserve legacy `refundAttempts` reads and old order status/history. Add a `legacySource` link from the new account/operation/event to the old attempt. Do not rewrite old request bodies or reuse their keys.
3. For an active legacy attempt in `submission_unknown` or `provider_identified`, migrate the same payment ID, amount, body, key, and refund ID/status. Keep its full amount reserved until provider reconciliation succeeds. Do not submit a second request during migration.
4. For a succeeded legacy attempt, import exactly one processed event from its verified provider evidence/refund ID and amount. Reconcile against all provider refunds and `amount_refunded` before initializing available balance. If the old success path omitted `refundedAmountPaise`, the attempt/provider evidence remains necessary.
5. For a failed legacy attempt, do not immediately release based on local `state='failed'` alone. Verify current provider refund status and cumulative payment amount; if any uncertainty remains, reserve/flag reconciliation.
6. For a legacy order with no attempt but a refund ID/cumulative field, match all refunds by provider payment ID and exact refund IDs. Import only amounts with authoritative provider evidence. If records conflict or are incomplete, set account reconciliation-required and available balance to zero for automation.
7. For a payment with `refundWebhookReview` records, open `payment.reconciliationRequired`, unknown prior partial refunds, multiple captures, or no authoritative captured amount, create a blocked account and route to finance/provider reconciliation. Admin notes alone are not sufficient evidence to release.
8. For historical return unit claims, preserve cases/claims exactly. Link a unit allocation only when case/item identity is stable and financial decisions are approved. Do not infer that an approved case was received, inspected, refunded, or consumed.
9. Run a dry-run inventory first; report counts and exception categories. Use a separately approved, idempotent backfill only after review. Never run it automatically against production. Preserve all existing documents and write new provenance records rather than overwriting order history.
10. Cut over only when every active cancellation/refund operation is imported or blocked and all new refund requests have one authority. Do not dual-submit or dual-write financial totals. Keep feature disabled until reconciliation and tests pass.

Historical COD orders remain readable but are not Razorpay refund accounts. COD cancellation must retain its existing non-provider logic and cannot create a Razorpay refund ledger operation.

## 10. Reconciliation workflow

### Block conditions

Set `reconciliation.required=true`, `refundSubmissionsBlocked=true`, and available amount to zero for automation if any of these occur:

- payment/capture amount or currency missing, mismatched, or multiple captured payment IDs exist;
- provider `amount_refunded` differs from local processed totals plus known pending amounts;
- refund ID is unknown, duplicated, maps to another payment/order, or amount/currency/request identity differs;
- provider refund-list pagination is incomplete or cannot be verified;
- a legacy review event, old partial refund, active old attempt, or out-of-band dashboard refund is unresolved;
- provider status is unknown, contradictory, or potentially stale;
- allocation/case/unit claim is missing, disputed, or claimed by another case;
- tax/discount/shipping policy is blocked for the requested refund amount.

### Resolution requirements

An authorized finance/admin resolution must identify the provider payment and every refund ID, verify amounts/status/currency and cumulative total, link the evidence to a specific operation or mark it as an external legacy refund, select a supported customer/unit allocation where evidence permits, and append a reasoned resolution event. The system must not let an operator type an amount and mark it processed without provider evidence. Where a past refund cannot be linked to an item/unit, the money balance may be reconciled while affected item-level refunds remain manual-only to prevent duplicate remedies.

## 11. Security and Firestore rules

- Deny all direct browser reads/writes to refund accounts, allocations, reservations, operations/attempts, events, capture evidence, and reconciliation records. Rules should be explicit and emulator-tested.
- Return-unit claims and customer return cases remain server-owned. Customer APIs expose only safe case/refund status and amount only if owner-approved customer policy permits; never expose payment secrets, internal allocation evidence, another supplier’s data, reconciliation notes, or raw provider payloads.
- Supplier APIs must not read customer refund details or update payment/refund/accounting fields. Future supplier earnings projections are separately scoped and cannot influence refund authority.
- Every Admin SDK route must use active server-side admin authorization. Customer cancellation must verify order ownership. Every service rechecks role, order/payment/case relationship, state/version, and reconciliation gates in the transaction; UI controls are not authorization.
- The provider webhook must verify HMAC over the raw body before parsing/application. Verify exact provider payment ID, refund ID, amount, currency, operation association, and acceptable transition. Unknown/mismatched signed events are durably preserved for review and do not change money balances.
- Provider API fetch and submit credentials remain server-only. Never put secrets or raw credential-bearing provider errors into Firestore or customer output.
- Event and financial inputs must be immutable to clients and append-only to server workflows. Corrections append compensating events; they do not erase/rewrite the historic financial event.

## 12. Failure scenarios and required outcomes

| Scenario | Required outcome |
|---|---|
| Two admins authorize different returns at once | Both transact on the same account document; one commits first. The second retries, sees the updated reserved/processed balance or active serialization guard, and either reserves only the remaining safe amount or conflicts. |
| Two operations target the same physical unit | Deterministic allocation document create/claim and return-unit claim check allow at most one active/processed allocation. The loser gets conflict; it cannot refund that unit. |
| Full cancellation races a partial return refund | Same payment account transaction serializes them. The winning reservation is visible to the other; full cancellation cannot reserve the old total if any amount is already processed/reserved. |
| Browser retries after request timeout | Return existing operation/reservation using server-derived idempotency association. Do not create new attempt or release funds. |
| Server crashes after request may have reached Razorpay | Reservation remains. Reconcile by same payment and frozen unique request identity; if safely retrying, reuse exact key/body. |
| Provider response says pending | Save exact refund ID/status; keep reservation and unit allocation held. No second submission for that operation. |
| Provider says failed | Keep reserved until current provider status and payment refund balance prove terminal no-funds-moved; then append release event and release once. A failed webhook alone is not enough if late processing cannot be excluded. |
| Duplicate/out-of-order webhook | Verify signature; event/refund-state key makes same transition idempotent. Processed cannot be downgraded. Contradictory state triggers provider fetch/reconciliation and retains reservation. |
| Provider processed, Firestore update fails | Webhook retry or provider reconciliation replays exact evidence and applies once. Funds remain locally reserved/unknown until transaction succeeds. No replacement request. |
| `amount_refunded` higher than local journal | Freeze account; enumerate all refunds, including dashboard/legacy operations, and map by refund ID. Do not add unexplained difference as an item refund. |
| Provider cumulative amount lower than local processed journal | Freeze account; investigate duplicate event, wrong payment association, reversal, or data corruption. Do not decrement processed amount without verified compensating evidence. |
| Refund exceeds captured balance | Reservation transaction rejects before provider call. Provider-side cap is a backup, not application accounting. |
| Tax/discount/shipping allocation unresolved | Keep allocation blocked; do not invent or default an amount. Admin may continue nonfinancial return review but cannot authorize refund. |
| Legacy amount/refund history incomplete | `availableRefundPaise=0` for automation; manual finance reconciliation required. Historical record remains unchanged. |

## 13. Migration phases

### Phase A — Census and dry run (read-only)

Classify orders by payment method/status, Razorpay payment ID, verified capture evidence, order total, `refundedAmountPaise` validity, every `refundAttempts` record/state, active pointer consistency, provider refund IDs in known records, `refundWebhookReview` linkage/state, reconciliation flags, cancellation status, return case/unit claims, and presence of duplicate capture IDs. Produce only counts and redacted case references. Do not initialize available balance from `pricing.totalAmount - refundedAmountPaise` alone.

### Phase B — Schema and ledger engine, disabled

Implement account, allocation, reservation, attempt v2, event, and reconciliation types/repositories; validation, transaction helpers, authorization, rules, and tests. No provider submission route is enabled. Validate invariants in memory and emulator tests.

### Phase C — Evidence-backed account bootstrap

For each order, establish capture from trusted existing verification evidence or an approved provider reconciliation. Enumerate provider refunds and match exact refund IDs to old attempts/webhooks. Write new separate ledger docs with provenance. Existing ambiguous/unresolved orders become blocked. Do not change historical order documents or old attempt content.

### Phase D — Cancellation adapter cutover

Route both customer and admin online cancellations through the shared ledger. Keep legacy idempotency key/body/provider ID on existing in-flight operations. Close dual-path race before enabling new return refunds. COD remains on its existing code path and is excluded from Razorpay account totals.

### Phase E — Return inspection/allocation integration

Implement receipt, inspection, policy-gated amount calculation, admin refund authorization, unit allocation/reservation, and customer-safe status. Until financial policy revisions are approved and stored, cases can be reviewed but not submitted to Razorpay.

### Phase F — Controlled provider enablement

Only after tax/owner/provider approvals, migration review, all open attempts reconciled, and test suite passing: enable limited server-side refund operations with monitored reconciliation. No automatic bank transfer or supplier settlement is part of this design.

Every backfill should be dry-run by default, idempotent, auditable, require explicit operator confirmation for writes, report skipped/blocked counts, and never print credentials/secrets.

## 14. Test strategy

### Amount and allocation

- Safe integer paise, zero/negative/fraction/overflow, exact sum and cap equality/over-cap.
- Policy blocked for missing discount/tax/shipping versions; no fallback amount created.
- Order-time per-unit selling snapshot survives current product/price/coupon edits.
- Deterministic discount allocation candidate sums exactly across multiple products, quantities and suppliers; repeat calculation yields same unit values and remainder tie breaks.
- Sequential returns reuse fixed unit allocation; prior/refunded unit cannot allocate twice.

### Firestore transactions/concurrency

- Deterministic simultaneous reservation tests on same order/payment: only valid reservations commit; total reserved/processed never exceeds verified capture.
- Same unit across different return cases: exactly one allocation succeeds.
- Full cancellation and partial return reservation race: no double reservation, including a partial refund already processed.
- Duplicate request/action key returns the same operation/attempt.
- Transaction retry does not repeat provider calls or append duplicate events.
- Stale case/version, ownership, admin role, fulfillment/delivery, and payment state checked transactionally.

### Provider lifecycle and recovery

- Provider `pending`, `processed`, `failed`, unknown, malformed IDs/amount/currency, timeout, HTTP 409, and provider unavailable.
- Request frozen before submit; same idempotency key/body on retry; distinct operation uses distinct key/receipt.
- Browser timeout never releases; provider-accepted and ambiguous states retain capacity.
- Duplicate webhook, same refund in multiple deliveries, out-of-order events, webhook before API response, API response before webhook, and provider processed with Firestore failure.
- `amount_refunded` reconciliation with 0, partial, full, paginated >10 refunds, external Dashboard refund, duplicate refund ID, and mismatch.
- Refund marked processed only from exact authenticated webhook or verified server fetch; client payload cannot mark financial states.

### Legacy and access

- Existing succeeded/failed/unknown cancellation attempt import; attempt pointer/history mismatch; missing `refundedAmountPaise`; signed legacy full/partial review event; COD order; multiple capture IDs; missing capture evidence; incomplete provider history.
- Dry run performs no writes; confirmed migration preserves all source documents; second run is idempotent; blocked legacy records retain zero automated availability.
- Firestore Rules deny browser access to all new records; admin/customer service authorization; supplier denial; no leakage of private costs, provider payloads, or reconciliation notes.
- Regression tests prove existing full cancellation retry/idempotency and historical order reading remain intact; no live payment tests.

## 15. Exact blockers before implementation

1. Owner approval of product refund basis, discount allocation, outbound shipping refunds, reverse-shipping responsibility, inspection outcomes, refund timing, and supplier earnings adjustments. The decision register [`docs/customer-returns-refunds-phase-5.3.5.1-decisions.md`](customer-returns-refunds-phase-5.3.5.1-decisions.md) is still proposed, not approved.
2. Qualified Indian tax adviser/accountant approval for tax-inclusive/exclusive interpretation, taxable value, coupon effect, partial-return tax/credit-note treatment, shipping tax, and required references.
3. Razorpay confirmation for Casaio account/payment-method partial and multiple-refund support, idempotency scope, final failure semantics, status/webhook behavior, age limits, and merchant balance requirements.
4. Read-only census of all legacy orders/refunds/attempts/review records and captured evidence; any incomplete history must be blocked from automation.
5. Review and approval of the exact account schema, event deduplication key, reservation release proof, migration/cutover approach, admin finance roles, and operational reconciliation runbook.
6. Inspection workflow and per-unit financial snapshots must exist before return-refund submission can be enabled.

## 16. Scope and status

- This document is an architecture proposal only; collection names/types are not implemented.
- No code, rules, dependencies, environment files, or production data were changed.
- No Razorpay or Shiprocket calls, refunds, shipments, migrations, deployments, staging, or commits occurred.
- No business or tax allocation was chosen by this design. Unresolved policy remains a hard block, not a default configuration.
