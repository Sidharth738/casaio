# Casaio Phase 5.3.5.5.1 — Shared Refund Ledger Readiness & Implementation Specification

**Status:** Design specification; no implementation authorized by this document.
**Readiness verdict:** **CONDITIONALLY READY FOR IMPLEMENTATION PLANNING REVIEW ONLY** after Phase 5.3.5.5.9. This is not implementation authorization, migration approval, or production approval. Phase 5.3.5.5.9 is the current normative resolution for cutover fencing, provider identity, retries, legacy mapping, finance authorization, transaction boundaries and capacity. It supersedes conflicting earlier proposal wording on those topics; earlier reports remain historical evidence. If the specified infrastructure fence, owner/accountant/provider decisions, safe legacy evidence, or measured transaction bounds cannot be satisfied, refund submission remains disabled and the account/payment stays blocked.

## 1. Scope and evidence boundary

This specification proposes one server-side accounting authority for verified Razorpay captures and all subsequent refunds, shared by existing full-order cancellations and future partial customer returns. It is based on the checked-in code and the Phase 5.3.5.1–5.3.5.4.11 decision, audit, and design documents. It does not assert that production records, current Razorpay account settings, or delivery evidence were inspected. No production data or provider API was accessed for this specification.

### Current code facts

- New checkout is prepaid Razorpay only; `PaymentMethod` still includes `cod` so historical COD orders remain readable (`src/types/order.ts`, `PaymentMethod`). COD cancellation uses a separate non-Razorpay path (`src/lib/orders/cancellation-cod.ts`).
- Order payment data has Razorpay IDs, status, an optional aggregate `refundedAmountPaise`, a single `activeRefundAttemptId`, and reconciliation flags. It has no canonical immutable captured amount/currency record (`src/types/order.ts`, `OrderPayment`).
- Existing cancellation attempts live at `orders/{orderId}/refundAttempts/{attemptId}`. They hold a full-order paise amount, INR, payment ID, frozen request/body, idempotency key, and attempt/provider state (`src/types/order.ts`, `RefundAttempt`; `src/lib/payment/refund-attempts.ts`, `reserveCancellationRefundAttempt` and `transitionRefundAttempt`). The current cancellation path reserves one full-order refund and resumes that attempt rather than creating a second one (`src/lib/orders/cancellation-refund.ts`, `processOnlineCancellation`).
- The cancellation request is derived from `order.pricing.totalAmount` and converted to paise (`src/lib/payment/refund-attempts.ts`, `getExpectedAmount`). This is historical behavior, not a safe formula for partial returns.
- `refund.processed` and `refund.failed` can transition a matched attempt after payment/refund association and amount/currency checks. Legacy webhook paths can update the optional aggregate; the current attempt-success path does not consistently maintain that aggregate (`src/lib/payment/razorpay-webhook-processing.ts`; see also the Phase 5.3.5.2.1 inventory). `refund.created` and `refund.speed_changed` are recorded as non-financial outcomes, not proof of completion.
- The durable webhook inbox verifies raw-body signatures, records event IDs, claims work with fencing, isolates non-v2 receipts, and keeps effect markers as coordination only (`src/app/api/payment/webhook/route.ts`; `src/lib/payment/razorpay-webhook-inbox.ts`; `src/lib/payment/razorpay-webhook-processing.ts`). Those records are evidence/processing infrastructure, not a refund balance ledger.
- Returns have deterministic per-unit claims and cases, but approval is not refund issuance. No return-to-refund allocation, return refund attempt, physical receipt/inspection state, or refund ledger exists (`src/lib/returns/domain.ts`, `src/lib/returns/repository.ts`, `src/types/returns.ts`). The code currently treats the carrier webhook receipt time as unverified provider delivery time, so automated return-window eligibility remains evidence-review gated.
- Order pricing records aggregate INR rupee amounts for subtotal, discounts, shipping, tax, and total. New order items have stable item IDs and unit prices, but no immutable per-unit tax/discount/shipping allocation or order-time supplier wholesale/commission snapshot (`src/types/order.ts`, `OrderPricing` and `OrderItem`; `src/types/product.ts`, `costPerItem`). Current seller commission percentage is mutable profile data, not an earnings ledger (`src/types/seller.ts`).
- Source and schema inventory does not establish real historical record counts or balances. Legacy COD, old cancellation attempts, review records, missing aggregate amounts, and external Dashboard actions require a separate authorized census and reconciliation.

### Important historical compatibility boundary

Never bootstrap a refund balance from `pricing.totalAmount`, `payment.status`, `razorpayRefundId`, `refundedAmountPaise`, a webhook receipt, an effect marker, an admin note, or a return approval alone. An account becomes usable only after a trusted capture and the complete provider refund history have been reconciled and all local evidence is mapped or explicitly blocked. Preserve source orders, attempts, receipts, review records, return cases, and settlements unchanged; migration creates linked new records and records provenance.

## 2. Goals and non-goals

### Goals

1. Make one serialized per-captured-payment balance authority for all Casaio refund sources.
2. Reserve the maximum authorized amount before provider submission and retain it through uncertainty.
3. Allocate refunds to physical order-item units (and separately identified order-level amounts) without double allocation.
4. Make provider submission, signed webhooks, reconciliation, cancellations, and future returns idempotent and auditable.
5. Isolate unverified legacy histories and preserve them for manual review.

### Non-goals

- This phase does not implement a Razorpay refund route, shared ledger, return-refund UX, production migration, refund automation, automatic inventory restoration, supplier earnings, or bank transfer.
- It does not decide unresolved tax, discount, freight, supplier, inspection, or accounting policies.
- It does not treat webhook processing outcomes or coordination markers as financial postings.
- It does not change COD history or create Razorpay refund accounts for COD/non-captured orders.

## 3. Core vocabulary and authority boundaries

| Record/concept | Meaning | It does **not** prove |
|---|---|---|
| Webhook inbox receipt | Authenticated provider event bytes/normalized evidence, identified by provider event ID | Refund balance change or refund completion by itself |
| Processing claim/effect marker | Mutable worker coordination, lease, fencing, and idempotency bookkeeping | Capture, processed refund, or inventory restoration |
| Reconciliation outcome | A recorded conclusion about mapped evidence, such as applied, already-existing effect, ignored, waiting, or conflict | A new financial posting unless it includes the separately verified financial event and transaction |
| Capture evidence | Server-verified Razorpay payment ID, order association, captured status, exact amount and currency | Any later refund or Casaio allocation decision |
| Refund provider evidence | Authenticated/refetched Razorpay refund ID, payment association, status, amount and currency | Which returned unit or policy component Casaio should allocate it to |
| Refund ledger posting | Transactionally committed reservation, release, or processed balance change with immutable event identity and provenance | That supplier settlement or customer bank credit occurred beyond the verified provider status |

The ledger is the source of truth for Casaio’s reserved and processed amounts. Provider records are the external financial evidence that the ledger must reconcile against. Firestore documents are projections/accounting records and may not substitute for missing evidence.

## 4. Proposed Firestore model

Use integer paise for every financial field. Store currency explicitly; initially only verified `INR` payments are eligible. Reject floating-point values, non-integer paise, negative values, unsupported currencies, and values outside safe integer bounds. Suggested IDs are deterministic where that prevents duplicates; IDs must be opaque and must not contain secrets or unnecessary PII.

### 4.1 `capturedPayments/{paymentScopeKey}` — canonical capture evidence

Created only by a shared server-side capture-verification transaction called from verified browser verification, signed webhook, or separately authorized trusted reconciliation.

```ts
{
  schemaVersion: 1,
  provider: 'razorpay',
  environment: 'test' | 'live',
  merchantAccountNamespace: string,    // stable non-secret configured identity; never an API key/secret
  paymentScopeKey: string,            // doc ID; hash of provider/account/environment/payment identity tuple
  paymentId: string,                 // Razorpay payment ID, not the Firestore doc ID
  providerOrderId: string,
  casaioOrderId: string,
  customerId: string,
  amountPaise: number,               // verified captured amount, integer
  currency: 'INR',
  providerStatus: 'captured',
  verifiedAt: Timestamp,             // server time of verification
  evidence: [{ kind, providerEventId?, sourceRef, verifiedAt }],
  evidenceDigest?: string,
  reconciliationState: 'verified' | 'blocked',
  blockReason?: string
}
```

Treat identity and captured amount/currency as immutable. Additional evidence may be appended in a separate audit event or a strictly append-only evidence collection, not by rewriting the original verification. If the same payment ID is presented with conflicting order/amount/currency, block and create a review finding; never overwrite it. A second captured payment for one Casaio order is separate provider money and must be quarantined/reconciled, not folded into the first capture.

### 4.2 `refundAccounts/{paymentScopeKey}` — serialized balance authority

One document per canonical captured payment, also bound to its Casaio order. All refund reservation/release/posting operations transactionally read and update this document.

```ts
{
  schemaVersion: 1,
  paymentScopeKey: string,
  provider: 'razorpay',
  merchantAccountNamespace: string,
  environment: 'test' | 'live',
  paymentId: string,
  casaioOrderId: string,
  capturedAmountPaise: number,
  currency: 'INR',
  reservedAmountPaise: number,
  processedAmountPaise: number,
  version: number,
  reconciliationRequired: boolean,
  refundSubmissionsBlocked: boolean,
  invariantStatus: 'healthy' | 'provider_over_refund' | 'amount_mismatch' | 'evidence_conflict',
  overRefundPaise: number,
  blockReasons: string[],
  updatedAt: Timestamp
}
```

`availableAmountPaise` is derived as `max(0, capturedAmountPaise - reservedAmountPaise - processedAmountPaise)`; do not maintain it as a second independently mutable balance. It is spendable only when the account is unblocked and reconciled. For a healthy account, components are nonnegative and `reserved + processed <= captured`. If independently verified provider facts exceed capture or expose another invariant breach, preserve those actual facts, set `invariantStatus='provider_over_refund'` or the applicable conflict code, set `reconciliationRequired=true` and `refundSubmissionsBlocked=true`, record `overRefundPaise=max(0, reserved + processed - captured)`, and make effective available capacity zero. Do not cap or suppress provider-confirmed processed totals to satisfy the healthy-account equation. Freeze automated reservations when provider cumulative amounts or local history disagree, pagination is incomplete, a legacy operation is unresolved, or policy inputs are not approved. Provider `amount_refunded` is a cumulative observation, not a delta to add repeatedly.

### 4.3 `refundOperations/{operationId}` — operation projection and provenance

One logical Casaio refund action: `cancellation_full` or a return case/selected units. Identity and original authorization snapshot are immutable; current operational status is a projection updated transactionally with append-only events.

```ts
{
  schemaVersion: 1,
  operationId: string,
  operationType: 'cancellation_full' | 'return_partial' | 'legacy_import',
  idempotencyIdentity: string,
  casaioOrderId: string,
  paymentId: string,
  returnCaseId?: string,
  actorId: string,
  actorRole: 'customer' | 'admin' | 'system',
  authorizedAmountPaise: number,
  currency: 'INR',
  allocationManifestKind: 'unit_allocation_v1' | 'legacy_import_evidence_v1',
  allocationManifestId: string,
  reservationMode: 'child_set' | 'legacy_single_hold',
  childReservationCount: number, // bounded; zero only for legacy_single_hold
  childReservationSetHash: string, // canonical ordered child-reservation digest; empty-set digest only for legacy mode
  legacyReservationId?: string, // migration adapter only; points to one canonical imported hold
  legacySourceAttemptRef?: string,
  policyRevisions: { refund: string, discount?: string, tax?: string, shipping?: string },
  state: RefundState,
  providerOutcome?: 'not_submitted' | 'unknown' | 'pending' | 'failed_observed' | 'processed' | 'conflicting',
  reconciliationState: 'clear' | 'open' | 'resolved',
  activeAttemptId?: string,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  blockReason?: string
}
```

The discriminated validation rules for `allocationManifestKind`, `reservationMode`, count/hash, and legacy-only fields are specified in the Phase 5.3.5.5.5 remediation section below. Implement as a strict discriminated union: do not accept extra or contradictory fields from the other mode.

Keep customer decision/case lifecycle separate from payment lifecycle. An approved return is not an operation in `processed`; refund completion follows only verified provider evidence and ledger transaction.

### 4.4 `refundAllocations/{allocationId}` — immutable per-unit allocation bundle

**Supersedes the prior Phase 5.3.5.5.1 §4.4 definition of one allocation document per component.** One document is a bundle for exactly one physical unit and is the one allocation bound by that unit's immutable claim generation and child reservation. It contains a fixed, bounded map of component entries; it does not create one claim/reservation per component. Components are immutable evidence/basis entries, while refund state belongs to operation/reservation/lifecycle projections.

```ts
{
  schemaVersion: 2,
  allocationId: string, // deterministic per operation + order item + unit index
  allocationKind: 'physical_unit_bundle_v1',
  paymentId: string,
  casaioOrderId: string,
  operationId: string,
  orderItemId: string,
  unitIndex: number,
  currency: 'INR',
  componentSetVersion: string,
  componentSetHash: string,
  components: {
    merchandiseGross: { amountPaise: number, refundDeltaPaise: number, evidenceRef: string },
    couponDiscount: { amountPaise: number, refundDeltaPaise: number, policyVersion: string, evidenceRef: string },
    outboundShipping: { amountPaise: number, refundDeltaPaise: number, eligibleReasons: string[], policyVersion: string, evidenceRef?: string },
    reverseShippingDeduction: { amountPaise: number, refundDeltaPaise: number, policyVersion?: string, disclosureAcceptanceRef?: string, verifiedChargeRef?: string },
    taxBreakdown: { amountPaise?: number, refundDeltaPaise: 0, approvalStatus: 'blocked' | 'approved' | 'not_applicable', policyVersion?: string, evidenceRef?: string },
    approvedOther: { amountPaise: number, refundDeltaPaise: number, policyVersion: string, evidenceRef: string }
  },
  productPaidAfterDiscountPaise: number,
  productNetExTaxPaise?: number, // only when the accountant-approved treatment supports this split
  authorizedUnitRefundPaise: number,
  allocationStatus: 'ready' | 'blocked',
  blockReasons: string[],
  sourceSnapshotHash: string,
  createdAt: Timestamp
}
```

The component keys are closed and bounded; `approvedOther` can be nonzero only when a separately approved, versioned evidence record identifies its components and its bound is tested. No arbitrary unbounded component array/map is accepted. `merchandiseGross.refundDeltaPaise` is positive and `couponDiscount.refundDeltaPaise` is the negative discount share; their sum is `productPaidAfterDiscountPaise`. `taxBreakdown.amountPaise`, when approved, is a decomposition of that product-paid amount (not an additional refund contribution), and its `refundDeltaPaise` is always zero. It must never be added again to product-paid value. `outboundShipping.refundDeltaPaise` is either zero or its allocated customer-paid shipping share, according to selected reason and confirmed policy. `reverseShippingDeduction.refundDeltaPaise` is negative or zero and may be nonzero only for an agreed, disclosed, verified charge allocated to selected unit bundles under an approved deterministic rule. The bundle amount is the sum of all signed `refundDeltaPaise` values; it may not silently subtract a charge from product or shipping.

The operation allocation manifest is immutable and orders exactly one unit bundle per selected physical unit by `(orderItemId, unitIndex)`. Its entry count and digest bind each bundle ID, source hash, component-set hash, and unit refund amount. Every component belongs to exactly one unit bundle, except order-level shipping, which is first recorded as a source amount and shipment allocation and then distributed once into unit bundles under the approved rule. The order-level source amount and distributed unit shares must reconcile exactly; no share can be counted twice. The manifest stores any bounded operation-level adjustment source/total and its policy/evidence references; per-unit adjustment shares are in their bundle component maps and must sum back to the manifest amount. This requires no separate per-unit adjustment document. A unit generation and child reservation bind the bundle ID and aggregate child amount, not a component ID.

Product amount is the original order-time merchandise amount less the deterministically allocated coupon share. If the captured product price is tax-inclusive, an accountant-approved tax amount is breakdown metadata inside that amount, not an addition. If the adviser confirms another tax model, the bundle remains blocked until its versioned calculation is approved. No product title, current catalog price, missing shipping quote, estimated carrier expense, unverified tax, or mutable profile field can supply an allocation.

Bundle identity, component entries, amounts, policy versions, and source hashes are immutable. A physical unit must not have two active/processed refund allocations for the same payment/order. Any authorized pre-submission change creates a new immutable operation/bundle version and preserves the prior evidence; after submission starts, amount/bundle/body are frozen.

### 4.5 `refundReservations/{reservationId}`

Durable hold of the reserved amount. Identity/payment/operation/amount/currency are immutable. State changes are transactionally paired with account balance and events.

```ts
{
  reservationId: string,
  paymentId: string,
  operationId: string,
  reservationKind: 'unit_child' | 'legacy_single_hold',
  childOrdinal?: number, // required for unit_child; zero-based bounded manifest order
  allocationId?: string, // required for unit_child
  generationId?: string, // required for unit_child
  legacySourceAttemptRef?: string, // required only for legacy_single_hold
  amountPaise: number, // one child amount, or one legacy imported hold amount
  remainingExposurePaise?: number, // required on v2 unit_child; mutable 0..amountPaise
  currency: 'INR',
  state: 'reserved' | 'consumed' | 'released' | 'reconciliation_required',
  createdAt: Timestamp,
  releasedAt?: Timestamp,
  releaseEvidenceRef?: string,
  consumedByRefundId?: string
}
```

For `reservationKind='unit_child'`, `childOrdinal`, `allocationId` (the per-unit bundle ID), and `generationId` are required and immutable; this document is also the deterministic operation-child link. `remainingExposurePaise` is transactionally paired with `refundAccounts.reservedAmountPaise`; it starts at `amountPaise` and normally becomes zero on verified processing/release. It may differ from the original amount only in an explicit mismatch/reconciliation state. For `legacy_single_hold`, unit fields and `remainingExposurePaise` are absent and `legacySourceAttemptRef` is required; the validated legacy hold contributes its full amount until terminally reconciled. The account's reserved balance equals the sum of active child `remainingExposurePaise` and validated legacy-hold contributions, each counted once. This tagged legacy adapter is the only permitted reservation without a unit generation/allocation; it is never used for a new refund operation.

### 4.6 `refundAttempts/{attemptId}`

 One logical provider refund attempt per distinct, owner-authorized refund operation and idempotency key. Store exact immutable request JSON, exact amount/currency, provider idempotency key, refund receipt/reference, payment/operation IDs, provider account namespace/environment, and submission result evidence. The attempt points to its operation and snapshots the operation's bounded child-reservation count and set hash; it is **not** itself a reservation and has no reservation ID. Repeated transport submission, if separately permitted under the exact same key/body and a confirmed provider idempotency window, is recorded as an append-only invocation beneath that attempt, not as a new refund attempt. A retry after a verified terminal no-funds outcome is a separately authorized operation, claim generation, and provider attempt. Keep attempts distinct from business operations and webhook receipts.

```ts
{
  attemptId: string,
  operationId: string,
  provider: 'razorpay',
  merchantAccountNamespace: string,
  environment: 'test' | 'live',
  paymentId: string,
  reservationMode: 'child_set', // new provider attempts are never legacy imports
  childReservationCount: number,
  childReservationSetHash: string,
  providerIdempotencyKey: string,
  requestBodyJson: string,
  requestHash: string,
  amountPaise: number,
  currency: 'INR',
  state: RefundState,
  providerRefundId?: string,
  providerStatus?: 'pending' | 'processed' | 'failed',
  submittedAt?: Timestamp,
  verifiedAt?: Timestamp,
  createdAt: Timestamp,
  updatedAt: Timestamp
}
```

Never reuse the legacy cancellation request key/body as a new return operation. A transport replay of the same provider attempt, if allowed, must use the same key and byte-identical body before the account-confirmed idempotency expiry. After expiry, never resubmit an ambiguous attempt; keep the hold and reconcile manually. A new refund after a fully reconciled terminal failure is a new operation/attempt with a new key and generation, requiring separate authorization. See the Phase 5.3.5.5.9 state machine, which is normative.

### 4.7 `refundFinancialEvents/{eventId}` and operation history

Create-only journal records are the audit account of what the application authorized or verified. A journal event should include schema version, deterministic event identity, event type, payment/order/operation/reservation/allocation/attempt/provider event/refund IDs where applicable, amountPaise/currency where applicable, trusted evidence reference/digest, actor/source, server timestamp, and correlation ID. Avoid raw webhook bodies and unnecessary customer data. Provider inbox remains the source for raw authenticated event evidence according to its existing retention/security design; the refund event stores a reference.

Event classes must distinguish `capture_verified`, `reservation_created`, `submission_started`, `submission_unknown`, `provider_refund_observed`, `refund_processed_verified`, `refund_failed_observed`, `refund_processed_after_failure`, `provider_status_conflict`, `provider_amount_mismatch`, `provider_over_refund_detected`, `reservation_released_verified`, `reconciliation_blocked`, `reconciliation_resolved`, and `manual_resolution_recorded`. `refund.created` and `refund.speed_changed` may create observation/notification events but never a processed posting. An event ID collision with different content is a conflict, never an overwrite.

## 5. Refund state model and reservation policy

The state belongs to a refund operation/attempt. Reservation status is separately explicit because an operation can remain reserved through several states. Provider financial fact and internal workflow/reconciliation state are separate: an operation can record `providerOutcome='processed'` while its workflow `state='reconciliation_required'`. The account, unique provider-refund record, and append-only financial events carry the amount actually verified; a workflow label never erases that fact.

| State | Meaning | Reserves funds? | Permitted exit/evidence |
|---|---|---:|---|
| `draft` | Case/decision exists; no authorized monetary operation yet | No | Owner/admin policy review and validated immutable allocation manifest; otherwise remain draft |
| `reserved` | Server transaction has atomically reserved amount and exactly one per-unit allocation bundle/child for each selected physical unit; bundle components do not create extra holds. No external request yet | Yes | Proceed to `submission_pending`, or release only if system proves no provider request could have started and an audited cancellation/rejection is allowed |
| `submission_pending` | Immutable attempt intent persisted; provider request is being/has been submitted | Yes | Verified provider response/webhook to `provider_accepted`, `processed`, or `failed`; ambiguous transport -> `submission_unknown` |
| `submission_unknown` | Request outcome cannot be known from caller response | Yes | Reconcile by exact payment/refund/request identity. Never release from timeout, missing local ID, or absence in one incomplete/stale query |
| `provider_accepted` | Provider refund ID/status is identified but not final `processed` | Yes | Verified processed -> `processed`; verified terminal failure plus no conflicting/cumulative evidence -> `failed` or reconciliation review |
| `processed` | Provider processed status and payment/refund association are verified; actual amount is committed once by provider refund ID | Verified amount moves to processed once; no same amount remains reserved | A later `failed` observation cannot downgrade or subtract the processed fact. Append the contradiction and freeze for reconciliation |
| `failed` | A failure observation exists; it is terminal/no-funds only after full authenticated provider reconciliation, not from one event alone | Keep exposure reserved until evidence establishes no funds moved and no conflicting/pending refund exists; then release the remaining exposure once | If a later valid processed fact appears, apply that amount once, preserve prior failure/release history, set workflow to reconciliation-required, and freeze. Never post a compensating entry that erases provider money movement |
| `reconciliation_required` | Evidence, mapping, amount, event order, capture, policy, or provider outcome is incomplete/conflicting | Retain any still-plausible in-flight exposure; provider-confirmed processed amounts are in processed balance, not also in reserved | Only a separately authorized, evidence-backed reconciliation resolves the workflow block. A local accounting correction cannot alter provider facts |

**Safe reservation release:** before external submission, a reservation may be released only from a transactionally known state that proves no provider request was issued (e.g. validation rejection before the submission intent) or explicit owner/admin cancellation while still in `reserved`. After `submission_pending`, retain exposure on timeout, crash, missing response, `refund.created`, `refund.speed_changed`, a single `refund.failed`, or provider unavailability. Release after submission only when current authenticated provider evidence/reconciliation establishes terminal no-funds-moved for the exact provider refund/request, all relevant refund pages and cumulative amount agree, and no contradictory event/attempt exists. A provider-confirmed processed refund consumes its actual amount once. On amount mismatch, change the account reservation contribution only in the same transaction that posts verified processed amount and appends reconciliation evidence, so the same amount is not counted as both reserved and processed. Record who/what decided and evidence. Do not infer terminality from a browser, retry counter, or coordination marker.

## 6. Financial invariants and amount basis

1. For a healthy, reconciled payment account, `processedAmountPaise + reservedAmountPaise <= capturedAmountPaise` after every transaction. Verified provider facts are never capped or suppressed to preserve this healthy-account invariant; any excess is recorded as a provider-over-refund/invariant breach, blocks all submissions, and yields zero effective available capacity.
2. Only a verified, unique capture establishes the cap. Currency, provider payment ID, provider order ID, Casaio order ID, amount, and captured status must all match.
3. Every provider refund ID is applied at most once. It must be associated to the same payment and have valid integer paise amount and expected currency. `processed` is not inferred from browser response or receipt outcome.
4. Every reservation has a durable operation, immutable allocation manifest, and stable idempotency identity. A reservation and its allocations are created atomically.
5. A physical order-item unit can be allocated at most once across all operations for that payment/order, including cancellation-vs-return races.
6. Uncertain/unknown submissions retain the reservation. Local balance is frozen if provider cumulative amounts differ from ledger totals or external refunds cannot be reconciled.
7. Do not use current product prices, current seller commission, or recomputed tax to calculate a historical refund.
8. Keep funds in paise; convert to/from Razorpay’s smallest currency unit only at validated interfaces. INR is the current confirmed payment currency in this project; no conversion is in scope.
9. “Provider processed” means Razorpay’s verified refund entity/status is processed. It does not prove Casaio’s bank account has separately completed accounting or that every customer bank statement already reflects credit.
10. Return/cancellation case status, refund financial state, order cancellation state, inventory disposition, and supplier earnings state are different authorities. Update each only through its own authorized, auditable transition.

### Unit and order component allocation

The current stored order pricing is aggregate and cannot safely produce a partial refund by itself. Before a partial-return operation is authorized, create or verify a frozen, server-derived order-time allocation manifest in paise:

- original product value by stable order item and physical unit;
- coupon/order discount share per unit using the approved proportional policy and deterministic rounding/remainder rule;
- approved tax component/credit-note value by unit, only after accountant sign-off;
- outbound shipping share linked to actual parcel shipping costs, with explicit behavior if actual parcel cost is unavailable or differs from checkout quote;
- any separately approved order-level amount and source evidence.

Do not silently use a checkout quote as actual freight, treat current `taxAmount` as per-unit tax, or distribute a remainder nondeterministically. Freeze calculation-policy revisions and input provenance. If a required allocation cannot be supported, allow nonfinancial return review but block refund authorization.

## 7. Transaction boundaries and idempotency

### 7.1 Capture canonicalization

1. Authenticate/verify Razorpay evidence outside the transaction: signature where applicable, provider payment fetch as current code requires, captured status, exact provider order/payment IDs, expected amount and currency.
2. In a Firestore transaction read the order, canonical capture doc, account doc, and deterministic capture journal ID.
3. Create canonical capture and account only when absent and all identities agree. A duplicate verification with the same evidence is idempotent. A different captured payment or conflicting amount/currency sets reconciliation-required and does not replace the original capture.
4. Record provenance references; never treat a browser callback as evidence. Do not put a provider API call inside a retryable Firestore transaction.

### 7.2 Reserve refund

One Firestore transaction reads the canonical capture/account, order/payment mapping, operation idempotency key, every deterministic selected-unit allocation bundle, unit guard/generation, child reservation, and create-only financial event IDs. It validates current captured evidence, policy gate, owner/admin authorization result, unit eligibility/receipt/inspection decision, component-set hash and arithmetic, amount/currency, and available balance; then creates the operation, all bundles/generations/reservations, and events atomically and increments `reservedAmountPaise`/version by the exact child sum. Concurrent requests serialize on the payment account and unit guards. A transaction retry rechecks every precondition. No provider call occurs inside a transaction.

Firestore read-before-write transaction ordering and contention/retry behavior must be tested against the project’s actual Firebase Admin SDK and emulator. Bound each transaction; do not read unbounded histories. Use deterministic uniqueness documents and verified summary projections to avoid query races.

### 7.3 Submit provider request

1. Separate transaction creates/finalizes immutable attempt intent, marks operation/attempt `submission_pending`, and appends `submission_started` before any network request.
2. Invoke Razorpay once outside Firestore transaction with exact frozen body and operation-specific idempotency key.
3. Persist returned refund ID/status through a fenced transaction, checking exact attempt, payment, operation, amount/currency, body hash and reservation identity.
4. Timeout/crash/ambiguous HTTP response => `submission_unknown`; reservation stays held. Same operation can only be safely resumed/reconciled; never create a replacement operation/key because browser or process did not receive a response.

Public Razorpay documentation describes `X-Refund-Idempotency` for supported refund requests, with retries reusing the key and same request body. Confirm that the current contract applies to Casaio’s account/methods and preserve the existing adapter’s exact header/body semantics. Provider idempotency complements but does not replace Casaio’s transaction reservation.

### 7.4 Process provider evidence

Webhook inbox authenticates and persists event first. A refund processor validates the trusted receipt, event type, payment/refund/order associations, amount and currency, and exact operation/attempt mapping. It then transactionally claims/idempotently observes the event and updates reservation/account/operation/journal atomically. `refund.processed` converts reserved to processed exactly once; failed/created/speed-changed do not do so. If there is no unambiguous operation mapping, preserve event, block account as needed, and route for review; do not fabricate a unit allocation.

An authenticated provider API fetch may be used by a separately authorized reconciliation route. Its result is still checked against captured payment and full paginated refund list. Incomplete pages or transient errors never unlock money.

## 8. Cancellation and return compatibility

### Existing cancellation path

Customer and admin online cancellation currently converge on `processOnlineCancellation`; it reserves a full order amount in a legacy nested attempt, checks provider refunds, persists `submission_unknown` before external submission, and uses a stable idempotency key/body. Keep existing endpoints/history readable. During cutover, there must be no path where the old service can submit a new refund outside the shared account authority.

Introduce a compatibility adapter, not a parallel refund engine:

- For an active legacy attempt, link the new operation/reservation to the exact old attempt and import the existing key, frozen amount/body, payment ID, provider refund ID/state. Do not submit again as part of import.
- A succeeded attempt is counted once, by matched provider refund ID and verified evidence, even if the same refund also appears in a webhook, order field, or inbox marker.
- A pending/unknown attempt remains reserved. A local failed state is not sufficient release evidence.
- Make the shared reservation transaction reject a full cancellation if any return amount is reserved/processed, and reject a return if a full cancellation is active/processed. Both operations consume the same capture cap.
- Close the old path’s ability to initiate independently before enabling shared submissions. Rollback must not re-enable dual submission.

### Returns

Keep return requests and unit claims separate from refund operations. Only after owner policy decisions, receipt/inspection/review requirements, deterministic amount allocation, verified capture, and unit claims all pass may an admin-authorized operation allocate a unit. Approval alone is not a refund. Receipt-before-refund is the default owner policy; an exception requires admin reason, evidence reference and audit record, without changing receipt/inspection facts. Rejection/releases must be coordinated with the refund reservation so an in-flight/unknown refund is never released by a case transition.

## 9. Security and authorization

- All capture, refund account, allocations, reservations, attempts, journals, provider evidence links, and reconciliation records are server-only. Explicit Firestore rules deny browser reads and writes even to customers, sellers, and browser-authenticated admins. Admin UI calls authenticated server routes only.
- Every route authenticates actor and derives order/customer/seller/admin permissions server-side. Customer can request only their own eligible return; only active authorized finance/admin role may authorize/reconcile money. Supplier role cannot read customer refund details or mutate payment/earnings. A user role claim alone is insufficient if existing active-user/admin-status checks require profile lookup.
- Client cannot choose payment ID, captured amount, refund amount, currency, status, tax/discount/shipping allocation, provider identifiers, idempotency key, policy revision, timestamp, or refund-completion outcome. Client submits case/request intent and an opaque replay key only.
- Validate schemas with strict unknown-field handling, integer-paise bounds, stable ID formats, pagination caps, rate limits, and response projections. Never expose bank account/payout fields, raw provider payload, webhook signatures/secrets, internal review notes, or unrelated customer data.
- Manual resolution must be audited and evidence-backed; an administrator cannot type a refund amount and mark it processed without authenticated provider evidence. Separate capability for finance reconciliation from general order administration should be considered and explicitly approved.
- Firestore server Admin SDK bypasses Firestore Rules; every server operation must enforce auth/role/ownership itself. Rules tests verify browser boundaries but do not validate server route authorization.

## 10. Historical reconciliation and migration

### No production inventory assertion

The checked-in Phase 5.3.5.2.1 report is explicitly source/schema-only. It records unknown production counts and identifies these existing categories: order payment/refund aggregates; nested cancellation attempts; refund reconciliation audit actions; `refundWebhookReview` events and state/action documents; admin cancellation audits; historical COD/non-captured orders; and webhook inbox v1/v2 receipts. No return partial-refund attempt/allocation is currently implemented. The code-defined admin queries are bounded and are not a complete database census.

### Evidence grading

| Existing record | What it supports | Migration treatment |
|---|---|---|
| Verified provider capture with matching IDs/amount/currency | Canonical capture candidate | Import as capture only after trusted provider evidence is retained and exact order association matches |
| Legacy `RefundAttempt` with matching provider refund ID and exact provider refund | One operation/refund candidate | Link/import once; preserve legacy document; reconcile full payment refund list before enabling balance |
| Attempt state `submission_unknown` or `provider_identified` | Possible external operation | Import as reserved/blocked; never submit replacement during migration |
| Local `failed` attempt or failed webhook | Evidence of a failed observation | Keep blocked until current authoritative provider evidence and totals prove safe release |
| `payment.refundedAmountPaise` | Historical aggregate hint | Compare; never use alone to initialize cumulative ledger |
| `refundWebhookReview` and operator notes | Event/review evidence | Import/reference as unresolved; note is not provider truth or posting |
| Effect marker/reconciliation outcome | Worker coordination and processing provenance | Never migrate as a financial posting without independent source evidence and an actual prior posting record |
| COD, authorized, failed, or otherwise non-captured order | No Razorpay captured-payment cap | Exclude from captured Razorpay accounts; preserve history; investigate any external remedy separately |
| Old schema-version-1 inbox receipt | Preserved legacy event evidence | Read-only/manual review; v2 recovery/finalizer must not mutate it or treat it as verified ledger effect |

If no independent proof exists that a historical refund posting was actually applied, do not import a “duplicate/already applied” event. If provider refund amount is known but unit linkage or policy is not, an explicitly unattributed external refund may consume payment-level capacity while all affected unit refunds remain blocked. Do not guess customer remedy, item allocation, or available balance.

### Migration safety

Migration is a separate approved tool/operation, dry-run by default, idempotent, bounded and paginated. It must never run automatically against production. It reports categories and redacted references, preserves source docs byte/field for field, requires explicit operator confirmation for writes, and provides per-record outcome/audit. First execute a separately approved read-only local export/census; compare every payment’s complete provider refund history through separately approved provider reads; have finance/accounting classify exceptions. Import verified records into new docs, block ambiguous accounts, verify totals and source links, then cut over all cancellation callers atomically. No dual writes or dual submissions; no backfill amount from order total minus `refundedAmountPaise` alone.

## 11. Unresolved decision register

Owner selections below are recorded as owner policy decisions, not proof that the app implements them. Tax/accounting selections remain subject to qualified advice. Provider behavior in public docs is not Casaio account confirmation.

| Topic | Recorded position | Status / accountable confirmation | Blocks |
|---|---|---|---|
| Outbound shipping on cancellation/return | Pre-dispatch cancellation refunds original outbound shipping; return refunds outbound shipping for defective/damaged/wrong goods, not change-of-mind; other reasons admin review | Owner-selected; post-dispatch cancellation and “other” remedy details unresolved | Partial-return amount formula; cancellation/refund policy mapping |
| Reverse shipping | Casaio pays for defective/damaged/wrong returns; customer pays change-of-mind; other reasons reviewed. Disclose charge before confirmation; deduct only agreed and verified charge | Owner-selected; exact charge evidence/quote and unfulfilled-return handling still need specification | Partial return submission and customer confirmation workflow |
| Inspection/receipt | Physical inspection for defective/damaged/wrong/disputed; simple change-of-mind may proceed after confirmed return delivery/admin review. Hold refund until physical receipt except documented admin exception | Owner-selected; operational inspection outcomes, evidence standard and exception authority need definition | Return refund authorization |
| Partial quantities | Individual units supported with independent eligibility, claim, status and refund | Owner-confirmed | Requires unit allocation schema and tests |
| Product refund basis | Net amount paid after proportional coupon allocation; deterministic paise rounding required | Owner-selected; exact remainder/tie-break and item-specific coupon interaction unresolved | Partial refund calculation |
| Tax/GST and credit notes | Owner prefers original tax-inclusive amount including allocated GST | **Requires accountant approval**; not a confirmed treatment | Any tax-bearing cancellation/partial refund |
| Discount allocation | Proportional by original product value | Owner-selected; deterministic integer-paise allocation algorithm and special coupon cases not approved | Partial refund calculation |
| Outbound freight allocation | Allocate proportionally from actual parcel shipping costs; preserve unit/supplier traceability | Owner-selected; behavior when actual costs are missing or differ from checkout estimate unresolved | Shipping component refund amount |
| Supplier commission | Reverse full commission of successfully refunded unit; preserve historical settlements and adjust future settlement if needed | Owner-selected direction; accountant approval, supplier contract and immutable order-time commission basis required | Any earnings adjustment; can be deferred from ledger v1 if isolated |
| Inventory after return | Admin chooses restock/quarantine/damaged; no automatic restock on delivery | Owner-confirmed; inspection disposition schema remains | Inventory adjustment implementation, not capture/refund ledger core |
| Refund failure/retry | No automatic retry; admin reconciliation and reasoned retry only after unresolved outcome is reconciled | Owner decision exists; provider terminality/account evidence unresolved | Provider resubmission/release rules |
| Customer refund timing/notifications | Avoid promises without verified timeline; account status required, notifications proposed | Exact message and timing depend on ops/provider evidence | Customer-facing implementation |
| GST/accounting | Cancellations, returns, partial tax/discount/shipping allocation, credit notes, Razorpay fees/taxes and supplier entries need qualified Indian adviser/accountant | **Unresolved external evidence** | Automated financial amount and accounting implementation |
| Settlement practice | Existing owner direction is manual biweekly settlements, with historical settlements preserved | No settlement ledger or payment evidence inspected; approval/control model unresolved | Supplier settlement workstream only; not refund core if separated |
| Legacy balances | No production inventory or provider history inspected | Requires separately authorized census and provider reconciliation | Any production balance bootstrap/cutover |

## 12. Razorpay behavior: public documentation vs account verification

### Public provider documentation reviewed

- Razorpay documents normal refunds for captured payments, integer amount in the smallest currency unit, refund statuses `pending`, `processed`, `failed`, and a per-operation `X-Refund-Idempotency` header. For a retry, the key and body must match; duplicate/in-flight idempotent requests may return conflict. See [Refunds API](https://razorpay.com/docs/api/refunds), [Create a Normal Refund (Idempotent)](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/normal-refunds-idempotent/), and [Fetch Multiple Refunds](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/fetch-multiple-refund-payment/).
- The refund listing API is paginated (default last 10; `count`/`skip` supported). Any reconciliation must page through the complete relevant history and detect repeated IDs or incomplete pagination. A single response is not a full history.
- Razorpay webhook guidance says verify HMAC using the raw body and configured secret, deduplicate with `x-razorpay-event-id`, and do not assume delivery order. See [Validate and Test Webhooks](https://razorpay.com/docs/webhooks/validate-test) and [Webhooks](https://razorpay.com/docs/webhooks).
- Public docs do not establish that Casaio’s account, every enabled payment method, every international card, or any specific payment is eligible for partial/sequential refunds. They do not establish Casaio’s Dashboard settings, current merchant balance, refund age window, actual successful delivery, or a specific refund’s finality.

### Required Dashboard / Razorpay Support confirmation before enabling submission

Record dated evidence for the production account and each payment method Casaio enables:

1. Normal refund API availability and account activation; payment method, international-card, issuer, and currency restrictions for Casaio’s INR captures.
2. Sequential partial refunds on one captured payment, maximum count/amount behavior, remaining refundable balance semantics, cumulative `amount_refunded` consistency, and treatment of concurrent refund submissions.
3. Exact `X-Refund-Idempotency` scope/lifetime and identical-body requirements for Casaio’s merchant account; conflict handling and what a `409` response guarantees.
4. `refund.pending`, `refund.processed`, `refund.failed`, `refund.created`, and `refund.speed_changed` meanings, webhook delivery/retry/replay coverage, correction/out-of-order behavior, and what evidence establishes a terminal failure that can release a reservation.
5. Refund age limits, balance/funding requirements, Razorpay fees/taxes retained after refund, bank-credit estimate source, and any manual Dashboard refunds’ API/list visibility.
6. Correct live/test API credentials and webhook event subscriptions/URL/secret handling through authorized dashboard review. Never place secret values in this design document.

No API or Dashboard access was performed for this specification.

## 13. Failure scenarios and required outcome

| Scenario | Required safe behavior |
|---|---|
| Two return/cancellation requests reserve concurrently | Same payment-account transaction serializes. At most one reservation consumes overlapping capacity/unit. Other request re-reads and conflicts or reserves only independently approved available remainder. |
| Provider request succeeds but response is lost | Keep reservation and operation `submission_unknown`; reconcile by stable key, payment/refund listing, receipt and exact identity. Never submit a new key/operation. |
| API response and webhook race | Both bind to one attempt/refund ID and transactionally converge; second is duplicate observation, not another posting. |
| Duplicate webhook | Event ID and refund ID/state idempotency prevents balance change twice. Persist duplicate as receipt/observation, not a new processed amount. |
| `refund.failed` arrives before `refund.processed` | Do not release on event alone; retain reservation. Later authenticated processed evidence converts reserved to processed once and records contradiction/history. |
| Processed arrives before delayed failed | Processed amount remains committed; later failed cannot downgrade it. Freeze/reconcile if contradictory current provider state. |
| Unknown/unmatched provider refund | Preserve inbox evidence, block account as needed, no unit allocation or balance posting until independently mapped. |
| Provider history pagination/read fails | Reconciliation incomplete; no available amount increase and no reservation release. |
| Firestore write fails after provider processed | Provider evidence remains retriable from durable inbox/reconciliation; reserve stays held until transaction commits. Replay must not double-post. |
| Legacy active attempt races new return | Cutover adapter and same account transaction ensure one shared cap; if source mapping uncertain, block both. |
| Return rejected after provider request started | Case rejection does not release payment reservation; reconcile provider outcome first. |
| Admin attempts amount/state override | Route validates role, policy revision, source evidence and exact ledger state; no manual free-form “processed” mark. Record review decision; provider state still required. |

## 14. Implementation phases and go/no-go gates

### Phase A — Decisions and evidence (blocking)

1. Resolve tax/GST/credit-note and refund accounting with qualified Indian tax adviser/accountant; publish approved policy revisions.
2. Finalize discount remainder rules, actual-vs-estimated parcel freight behavior, “other” return handling, inspection outcomes, reverse freight verification, and operator exception authority.
3. Obtain Dashboard/Support evidence in §12 for Casaio account/payment methods.
4. Under separate authorization, perform read-only production record census and provider refund reconciliation. Produce per-capture evidence and exception counts; no migration writes.
5. Approve schema, the sole-approver capability/audit model, separately scoped exceptional-action procedures, manual reconciliation runbook, retention/access design, and migration/cutover plan.

### Phase B — Ledger foundation (test-only, feature disabled)

Implement schema validators, capture canonicalization helper, account/reservation/event transactions, server-only Firestore rules, admin review/projection routes, and deterministic tests. Keep provider submissions disabled. Emulator and isolated fake-provider tests must demonstrate transaction serialization, limits, idempotency, source preservation, and no client access.

### Phase C — Legacy adapter and dry-run migration

Build a dry-run migration and read-only operator report. Test all legacy categories and ambiguous cases with fixtures. Import verified histories only into isolated test data first. Production write migration requires a separate approval and explicit operator confirmation; ambiguous accounts remain blocked. Ensure no old cancellation path can submit beside the ledger.

### Phase D — Cancellation cutover (controlled, separately approved)

Route both existing customer and admin online cancellation through ledger operations. Preserve old IDs/status/history. Enforce full cancellation vs partial return conflicts, keep COD separate, and prove refund amount still matches approved cancellation policy. No return refund enablement yet.

### Phase E — Return financial authorization (separate approval)

Only after received/inspection evidence and approved unit amount manifest exist, allow admin-authorized partial operation. Verify per-unit and order-level allocation, customer disclosure, exact provider request, no duplicate unit allocation, and notification behavior. Keep supplier earnings/settlements excluded.

### Phase F — Limited rollout (separate production approval)

Enable with monitored cohort, manual reconciliation, support runbook, alarm/escalation, and kill switch. Do not automatically transfer supplier funds. Reconcile every operation to provider evidence before expanding.

### Go/no-go matrix

| Gate | Current result | Required evidence to pass |
|---|---|---|
| Code architecture has one capture/refund authority | Not implemented | Reviewed design plus tested service/rules/routes; old submission path closed |
| Canonical verified captured amount/currency | Missing as persisted canonical schema | Shared trusted capture evidence, then separately reconciled historical captures |
| Unit-level refund allocation model | Missing | Approved immutable paise manifest/policy snapshots and deterministic tests |
| Tax/credit-note accounting | Not approved | Written accountant/tax adviser decision |
| Shipping/discount amount details | Partially owner-selected; algorithm/edge cases unresolved | Approved exact allocation/reconciliation rules |
| Return receipt, inspection and eligibility evidence | Partial; carrier event time not trusted as provider occurrence time | Verified delivery-time source and authorized receipt/inspection workflow |
| Legacy production balances | Unknown; no data inspected | Authorized census plus exact provider reconciliation; ambiguous cases blocked |
| Casaio account/payment-method refund capabilities | Not verified | Dated Dashboard/Support evidence for actual account/methods |
| Migration and cancellation cutover | Not implemented | Dry run, no-dual-submit proof, production change approval and rollback plan |
| Shared ledger implementation authorization | Not granted by this phase | Independent review, owner/accountant/provider gates, separate implementation approval |

## 15. Test strategy

Tests should use integer paise fixtures, fake provider interfaces, in-memory Firestore adapters for deterministic races, and isolated Firestore Emulator configuration for Rules/transaction integration. Do not use live provider credentials or payments.

### Unit and schema tests

- Strict paise integer/range/currency validation; INR-only current ledger gate.
- State transition table, reservation hold/release conditions, terminal conflict handling.
- Deterministic ID stability and collision/mismatched immutable payload rejection.
- Proportional discount rounding/remainder determinism and per-unit manifest sum invariants once policy is approved.
- Reject missing capture proof, unsupported currency, mismatched provider/customer/order/payment identity, malformed amount, and multiple captured payment IDs.

### Transaction/concurrency tests

- Two simultaneous reservations on one payment cannot exceed captured amount.
- Two requests for the same unit cannot reserve twice; disjoint units may reserve only within remaining balance.
- Full cancellation racing partial return serializes in both arrival orders.
- Duplicate request key returns existing operation; new key cannot bypass a reserved/processed unit.
- Processed refund and duplicate webhook/account transaction increments processed only once.
- Failure, unknown, stale provider snapshot, incomplete refund pages, and provider outage never release capacity.
- Verified terminal failure releases once; repeated release/finalization is idempotent.
- Firestore transaction retries do not cause provider HTTP calls; provider call happens only after durable submission intent.
- Stale workers/fencing cannot overwrite newer attempts or mutate different operation identity.

### Provider/webhook/reconciliation tests

- Raw-body HMAC valid/invalid, missing event ID, repeated ID, duplicate refund ID under new event ID, out-of-order created/failed/processed/speed-changed.
- Exact provider payment/refund/order association, amount and currency match; unknown/malformed/cross-payment refund is quarantined.
- API success before/after webhook, timeout after provider acceptance, 409 same-key request, provider ID missing, and Firestore failure after provider response.
- Complete paginated refund history, >default page, duplicate IDs, partial page failure, out-of-band Dashboard refund, cumulative `amount_refunded` mismatch.
- Old webhook inbox v1/missing schema cannot mutate/migrate into v2 ledger posting; effect markers cannot prove a financial event.

### Authorization/rules/regression tests

- Anonymous, customer, seller, inactive admin, and unauthorized admin cannot access private ledger docs through browser SDK.
- Customer ownership checks, active-admin finance authorization, route IDOR, bounded pagination, safe response projection, audit immutability.
- Existing captured-payment verification, cancellation attempts/reconciliation, webhook inbox, inventory restoration, historical order/COD display, returns ownership and unit-claim tests remain green.
- Historical migration fixtures retain source fields exactly; dry run performs zero writes; ambiguous record yields blocked account; repeat migration is idempotent.

## 16. Operational controls and observability

Before enabling any submission: have a named finance/admin operator, second-review requirement for high-risk manual reconciliation, daily pending/unknown/blocked queue, provider-history reconciliation checklist, support language, alerting on webhook inbox backlog/oldest age, failed signature/configuration, balance invariant violation, unmatched refund, and migration exceptions. This document does not prescribe numeric SLAs without owner/provider approval.

Every operation must be traceable across order, capture, operation, allocation, reservation, attempt, provider refund, webhook event, reconciliation event, and customer-safe status. Logs use correlation IDs and categorical error codes; never log secrets, raw provider payloads, or bank details. Reconciliation queue results and operator actions must be append-only/auditable. No scheduler or production monitoring is configured in this phase.

## 17. Final readiness decision

**CONDITIONALLY READY FOR IMPLEMENTATION PLANNING REVIEW ONLY** under Phase 5.3.5.5.9. This does not authorize implementation, migration, or production refund submission. The durable old/new fence, externally validated provider semantics, implemented sole-approver capability/audit controls, separately authorized exceptional actions, reconciled legacy evidence, and measured transaction bounds below remain release prerequisites. If a prerequisite cannot be enforced or evidenced, refund submission remains disabled and the affected payment stays blocked.

**Implementation remains no-go** until the blocking items in §14 pass: qualified accountant/tax advice; unresolved allocation rules; dated account/method-specific Razorpay confirmation; authorized read-only legacy census and provider reconciliation; exact schema/security/cutover review; and separate approval to implement. Do not issue partial return refunds, initialize live balances, or migrate production records based only on this specification.

## References inspected

### Casaio source and project documents

- `src/types/order.ts` — `OrderPayment`, `RefundAttempt`, `OrderItem`, `OrderPricing`.
- `src/types/returns.ts`; `src/types/seller.ts`; `src/types/product.ts`.
- `src/lib/payment/refund-attempts.ts` — `getExpectedAmount`, `reserveCancellationRefundAttempt`, `transitionRefundAttempt`.
- `src/lib/orders/cancellation-refund.ts` — `processOnlineCancellation`.
- `src/lib/payment/razorpay-webhook-inbox.ts`; `src/lib/payment/razorpay-webhook-processing.ts`; `src/app/api/payment/webhook/route.ts`; `src/app/api/payment/verify/route.ts`.
- `src/app/api/admin/payment-reconciliation/route.ts`; `src/app/api/admin/refund-webhook-review/route.ts`.
- `src/lib/returns/domain.ts`; `src/lib/returns/repository.ts`; `src/lib/shipments/carrier-delivery.ts`; `src/lib/shipments/shiprocket-events.ts`.
- `src/lib/orders/cancellation-cod.ts`; `src/app/api/orders/create/route.ts`.
- `docs/customer-returns-refunds-phase-5.3.5.1-decisions.md`; `docs/customer-returns-refunds-phase-5.3.5.2-ledger-design.md`; `docs/customer-returns-refunds-phase-5.3.5.2.1-legacy-inventory.md`; `docs/customer-returns-refunds-phase-5.3.5.3-decision-resolution.md`; webhook audit/remediation reports through Phase 5.3.5.4.11.

### Razorpay public references

- [Refunds API](https://razorpay.com/docs/api/refunds)
- [Create a Normal Refund (Idempotent Request)](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/normal-refunds-idempotent/)
- [Fetch Multiple Refunds for a Payment](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/fetch-multiple-refund-payment/)
- [Validate and Test Webhooks](https://razorpay.com/docs/webhooks/validate-test)
- [Webhooks](https://razorpay.com/docs/webhooks)

Public documentation supports only the provider-specific statements scoped in §12. It is not confirmation of Casaio account settings or production webhook/refund behavior.

## Change and validation record

This deliverable is a documentation specification only. No application source, tests, rules, dependency/configuration files, environment files, Firestore data, provider settings, or existing audit artifacts were changed. No production data was accessed; no Razorpay or Shiprocket operation, migration, deployment, staging, commit, or push was performed. No application test suite was run because this phase adds no code. The existing `firestore-debug.log` was preserved; its pre-write SHA-256 was `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`.

## Design Review Remediation - Phase 5.3.5.5.2

This section answers the independent design review. Where it conflicts with earlier generic examples above, this section is the more specific design. It does not authorize implementation. Exact Firestore transaction limits, project SDK behavior, and the production provider/account facts remain to be verified in a separately approved implementation/review phase.

### A. Deterministic physical-unit guard and immutable claim generations

Use one stable `refundUnitGuards/{guardId}` document for each physical order-item unit. The guard identity is independent of payment, operation, request, allocation, and reservation, so a second operation or another captured payment cannot bypass the same-unit lock. A guard is retained permanently; it is never deleted and recreated.

```ts
// Stable coordination document; mutable only in a transaction.
{
  schemaVersion: 1,
  guardId: string, // lowercase hex SHA-256 of the canonical unit identity
  casaioOrderId: string,
  orderItemId: string,
  unitIndex: number, // zero-based, validated against trusted order-time quantity
  generationCounter: number, // starts at 0 and only increases
  currentGenerationId: string | null, // latest immutable generation, including released
  activeGenerationId: string | null, // non-null while current generation holds/uses unit
  currentLifecycleState: 'held' | 'submission_started' | 'unknown' | 'processed' |
                        'released' | 'reconciliation_required' | 'none',
  guardVersion: number,
  updatedAt: Timestamp,
  lastTransitionEventId: string | null
}
```

Each claim attempt has a separate create-only `refundUnitClaimGenerations/{generationId}` binding record. It binds exactly one payment, operation, per-unit allocation bundle, and reservation. Those binding fields are immutable; lifecycle is not stored or rewritten on this record.

```ts
{
  schemaVersion: 1,
  generationId: string,
  guardId: string,
  generation: number, // equals guard.generationCounter when created
  casaioOrderId: string,
  orderItemId: string,
  unitIndex: number,
  paymentId: string,
  operationId: string,
  allocationId: string,
  reservationId: string,
  createdAt: Timestamp,
  createdEventId: string
}
```

Mutable state is stored separately in `refundUnitClaimLifecycles/{generationId}`. It contains the immutable `generationId`/`guardId`/generation binding, current state, monotonic `lifecycleVersion`, `lastTransitionAt`, and `lastTransitionEventId`. Every change also creates one append-only event in `refundFinancialEvents` or a dedicated append-only unit-claim event collection. **The schema uses only `lastTransitionEventId` on mutable projections; it does not use `transitionEventIds`.** The append-only event collection is the full history, avoiding an ever-growing array. The guard also stores only `lastTransitionEventId`.

Guard IDs use UTF-8 SHA-256 of a versioned canonical JSON tuple, never delimiter concatenation:

```text
unitTuple = ["casaio-refund-unit-guard-v1", casaioOrderId, orderItemId, unitIndex]
guardId = lowercaseHex(SHA-256(UTF-8(canonicalJson(unitTuple))))
generationTuple = ["casaio-refund-unit-generation-v1", guardId, generation]
generationId = lowercaseHex(SHA-256(UTF-8(canonicalJson(generationTuple))))
```

Canonical serialization fixes array positions; IDs are exact validated strings; `unitIndex` and generation are nonnegative safe integers; optional/undefined values are forbidden; UTF-8 bytes are hashed without ad hoc string normalization. Generation IDs are computed inside the transaction from the transactionally read next counter, then the exact destination document is read before writes. A retry re-evaluates the counter and destination. Every read recomputes ID and compares the full stored identity to protect against malformed documents and theoretical hash collision. Operation/allocation/reservation/attempt/provider-refund/event IDs likewise use versioned canonical tuples. Generate request/idempotency identity before a retryable transaction; do not generate random identities inside its callback.

`generationCounter` is monotonic: initialize to zero, create generation 1 on first claim, then increment by exactly one only in the successful reclaim transaction. Never decrement or reuse a generation. `currentGenerationId` points to the latest immutable generation; `activeGenerationId` points to the one generation currently holding/using the unit, or is null only after a safely verified release. A processed, submission-started, unknown, or reconciliation-required generation remains the current generation and cannot be reclaimed by this protocol.

### A.1 Exact transaction for safe reclaim after release

Reclaim is a new authorized operation with a new operation/idempotency identity, not a replay of the prior released operation. The transaction reads, before any write:

1. `refundUnitGuards/{guardId}` and verifies the full order/item/unit tuple, `activeGenerationId == null`, `currentLifecycleState == 'released'`, and positive current generation.
2. The exact prior `refundUnitClaimGenerations/{currentGenerationId}` and its lifecycle doc; recompute both IDs and verify all bindings match the guard. Prior lifecycle must be `released` with a trusted terminal-release event reference.
3. The prior operation, reservation, and attempt (if any); verify reservation=`released`, account's reserved balance already excludes it, and a persisted pre-submission proof shows no provider submission intent was ever committed. A local status string alone is insufficient.
4. Canonical captured payment and `refundAccounts/{paymentScopeKey}`; recompute the provider/account/environment/payment tuple and compare every stored identity field. Ensure same order, account unblocked, no reconciliation required, and sufficient current availability. Verify prior payment identity and that no other order-level cancellation exclusivity conflicts.
5. New operation/idempotency doc, new reservation/allocation manifest, and the deterministic next generation/lifecycle refs. Require they do not exist and exact unit/order is still eligible.
6. Deterministic order-level cancellation guard and relevant operation refs. Do not query a collection to establish absence.

Only if every condition is true, one transaction increments `generationCounter`, creates the next immutable generation (binding exactly one new payment/operation/allocation/reservation), creates its lifecycle in `held`, sets both `currentGenerationId` and `activeGenerationId` to it, sets guard state/version/event pointer, creates new reservation/operation refs, increments `reservedAmountPaise` and account version, and appends `unit_claim_reclaimed` plus reservation events. All writes commit atomically. A failed check makes no financial/claim write. The released prior generation, release proof, and manifest are not changed.

Reclaim is prohibited if prior generation is `processed`, `submission_started`, `unknown`, or `reconciliation_required`, or if any provider submission intent/ambiguous outcome exists. `held` is not reclaimable. A provider-processed refund is permanently consuming. A separately designed, evidence-backed resolution may establish a safe terminal no-refund state, but it must first append that resolution and transactionally transition the prior lifecycle/guard to `released`; it cannot bypass the generation protocol.

### A.2 Duplicate requests, concurrency, stale workers, and retries

- Exact duplicate request with same idempotency identity returns its existing operation and generation, whether currently held or safely released; it does not silently create a new generation. A new business action after safe release requires a new explicit request identity and reauthorization.
- Two concurrent reclaim requests read the same guard counter/current reference. Both target the same next generation ID. The first transaction commits guard/account/generation. The other retries on contention, sees a non-null active generation and advanced counter, then either resolves as exact duplicate only if its operation identity is the committed one, or conflicts. It cannot create a second generation for the same request.
- Every asynchronous worker carries `guardId`, `generationId`, generation number, operation/reservation IDs, and a fencing version. Before any projection/guard mutation it rereads guard and lifecycle and requires that `activeGenerationId`, `currentGenerationId`, generation number, and lifecycle version still match. A stale worker for generation N cannot alter generation N+1 or the stable guard. If stale, it returns without financial mutation; it cannot start a provider call unless a separate transaction first committed the submission intent for that still-active generation.
- Firestore may retry transaction callbacks. Callbacks are deterministic/pure: no provider calls, emails, external mutation, or fresh random IDs inside. Every retry rereads all exact refs and revalidates the prior release proof and account balance.

### B. Claim and release behavior

| Situation | Atomic behavior |
|---|---|
| First eligible unit claim | Transaction reads canonical capture/account, order/payment binding and cancellation guard, operation/idempotency doc, reservation, immutable allocation manifest, and exact stable unit guard. Require no account block, enough paise, eligible unit, and guard absent or initial generation counter zero. Create guard, generation 1 binding record, lifecycle=`held`, allocation, reservation, operation projection and event; increment reserved amount/version together. |
| Exact duplicate request | Resolve the same operation identity and generation. If every binding/body/amount matches, return existing state without writes or provider call. Same key with changed inputs conflicts. A released prior identity is not automatically resubmitted or reclaimed. |
| Concurrent requests for same unit | Both transact on the same deterministic guard and payment account. One commits. The other retries/re-reads; it can return the exact winning duplicate or conflict. Query results are never used for uniqueness. |
| Reclaim after safe release | Use the exact A.1 transaction. Require prior generation terminally released, prior reservation/account release atomic, and no submission intent/unknown state. Increment generation once and atomically create next immutable binding plus lifecycle and new reservation/account references. |
| Full cancellation races partial return | Both read/write the same order cancellation guard and payment account. Return reserves exact unit generations and checks cancellation exclusivity. Full cancellation sets exclusivity and claims every included unit using bounded generation writes. Whichever transaction commits first is visible to the other; if a unit is held/processed, full cancellation conflicts. Unknown/post-submit cancellation retains exclusivity. |
| Return rejected before submission | In one transaction update the current generation lifecycle to `released`, set guard `activeGenerationId=null` and `currentLifecycleState='released'` (retain current generation ID), mark reservation released and decrement reserved paise, update operation projection, and append terminal release event. Only if durable proof establishes that submission intent never committed. A later separate authorized action may create generation N+1. |
| Return rejected after submission started | Case rejection does not release the financial reservation or unit generation. It remains `submission_started`, `unknown`, or `reconciliation_required` until evidence-backed safe resolution; no reclaim. |
| Unknown provider outcome | Keep active generation/reservation and account capacity. Status refresh cannot clear it; reconcile the same operation. |
| Verified processed refund | Validate exact provider evidence and generation binding; atomically move reserved to processed, reservation to consumed, lifecycle/guard to processed, update operation/account, and append one event. Replays are idempotent; processed cannot be reclaimed. |

Cancellation/return exclusivity is not query-based. The deterministic order-level cancellation guard and shared payment account are exact document refs in every relevant transaction. A cancellation acquires the guard and all per-unit generations within the validated transaction cap. Each generation binds exactly one per-unit allocation and one per-unit reservation. The sum of those reservations equals the frozen whole-order operation amount; the provider attempt is operation-level and carries that aggregate, and verified processing consumes every child reservation atomically. Returns check the exact order guard and their exact unit guard. Operations exceeding the transaction cap fail closed; they are not split into non-atomic claim batches.

### C. Immutable allocation manifests vs mutable lifecycle

Split these concerns:

1. `refundAllocationManifests/{manifestId}` and immutable per-unit bundle entries: source order/capture, exact order-time input refs, policy revisions, a fixed bounded component map for each physical unit, integer-paise amounts, deterministic rounding result and content hash. Create-only, pinned to an operation. There is one manifest entry per physical unit; components do not create additional unit claims/reservations.
2. `refundUnitGuards/{guardId}`: stable mutable per-unit coordination, monotonic generation counter, latest and active generation references.
3. `refundUnitClaimGenerations/{generationId}`: immutable one-to-one binding to one payment, operation, allocation and reservation.
4. `refundUnitClaimLifecycles/{generationId}`, `refundReservations/{reservationId}`, and `refundOperations/{operationId}`: mutable lifecycle projections with immutable identities and monotonic versions.
5. `refundFinancialEvents/{eventId}` / unit operation events: create-only append-only history; projections store only `lastTransitionEventId`, never a `transitionEventIds` array.
6. `refundAttempts/{attemptId}`: immutable provider request identity/body and mutable status projection; each observation has an append-only event.

An amount/allocation change before submission creates a new immutable manifest version and new operation/allocation. If the prior generation is safely released, create a new claim generation; do not mutate its immutable binding. After submission intent, the amount/body/allocation are frozen and no reclaim is permitted unless a separately designed evidence-backed resolution first proves a terminal no-refund outcome and executes the safe release transaction. No allocation is rewritten after submission starts.

### D. External, Dashboard, and unattributed refunds

**Current key scheme (Phase 5.3.5.5.9 supersedes the earlier unscoped §5.5.2 tuple):** identify a provider refund with the complete canonical tuple `["casaio-provider-refund-v2", "razorpay", merchantAccountNamespace, environment, paymentId, refundId]`. `merchantAccountNamespace` is a stable, non-secret Casaio configuration identity assigned to one Razorpay merchant account; it is not an API key, secret, or value supplied by a browser/webhook. `environment` is exactly `test` or `live`; `paymentId` is the provider payment ID from independently verified capture evidence; `refundId` is the exact Razorpay refund ID. Encode the fixed tuple as canonical UTF-8 JSON and derive the document ID as lowercase hex SHA-256. Persist every tuple member and compare the full tuple on every read/create. The document binds account, environment, payment, refund, amountPaise, currency, provider status, provider creation/verification times, linked Casaio order if known, source evidence refs, and `mappingState: mapped | unattributed | conflict`. Identity and first verified provider facts are immutable. Later observations/status corrections are separate append-only `providerRefundObservations`/financial events. No uniqueness across accounts/environments is assumed; Razorpay account-specific scope still requires confirmation.

The webhook delivery identity is separate: `["casaio-webhook-event-v1", "razorpay", merchantAccountNamespace, environment, providerEventId]` deduplicates one delivered event. Different event IDs can describe the same refund; they converge on the one provider-refund identity above. Event receipt/processing outcome is never the money-posting idempotency key. Resolve account/environment from the configured webhook endpoint/secret binding, not from client input or an untrusted payload field.

For a Casaio-authorized refund, map the refund ID to exactly one frozen attempt/operation/reservation. For a Dashboard/manual or otherwise local-attempt-free refund, do not invent a Casaio operation. After verification against Razorpay refund detail and the associated captured payment, atomically create the unique provider refund record and an `external_refund_processed` financial event. If status is processed, increase `processedAmountPaise` exactly once for its verified amount, even when the refund is unattributed to any unit. Set the account to `reconciliationRequired=true` and block new reservations until its order/case/accounting mapping has been reviewed; unit allocations remain blocked. A pending external refund must be represented as an external pending exposure/reservation or, conservatively, block all new reservations for that payment until terminal status is verified. A failed external refund does not consume processed balance, but does not release any Casaio reservation unless the identities and terminal outcome are independently reconciled.

Validation before posting a provider refund:

- Trusted verified source: signature-verified, durable webhook payload plus exact associated persisted inbox receipt, or authenticated provider fetch/list response from an authorized server reconciliation. An inbox receipt/effect marker by itself is insufficient. For unmatched/no-local-attempt refunds, require a provider fetch/list reconciliation of the refund and payment before posting.
- Exact unique provider refund ID and payment ID; the payment must match the canonical captured payment and Casaio order. Check provider order association where supplied. Reject cross-order/cross-payment mapping.
- Exact integer `amountPaise > 0` and currency equals the canonical capture (`INR` currently). A missing/malformed amount, currency, status, ID, or inconsistent duplicate is quarantined and blocks the account.
- For `processedAmountPaise`, provider status must be `processed`; `refund.created`, `refund.speed_changed`, a generic success response, or an unsupported/ambiguous event is not sufficient.
- Provider refund ID uniqueness is enforced by exact deterministic document read/create in the same transaction as account balance change. A duplicate event ID is deduplicated at inbox; a different webhook event ID for the same refund still hits the same provider-refund doc and cannot add amount twice.
- Reconcile all pages from the provider refund listing and check cumulative provider `amount_refunded` against the unique per-refund evidence and local processed/reserved state. Pagination failure, duplicate IDs, unexplained provider refunds, or disagreement freezes the account. Do not add a cumulative amount repeatedly as a delta.

Later manual mapping creates an append-only `refundMappingDecisions/{decisionId}` with reviewer, exact provider refund record, target order/operation/unit if evidence supports it, reason, evidence references, policy versions, server time, and approval trail. The original external provider-refund record stays `unattributed`; mapping does not increment/decrement processed balance a second time. If no uniquely supported unit mapping exists, it remains a payment-level external refund consuming capacity only.

### E. Failed-then-processed contradiction and over-refund

A locally released reservation after verified terminal failure is not allowed to erase the failure/release event. If later authoritative evidence says the same provider refund was processed:

1. Persist the new authenticated provider observation and atomically freeze the account (`reconciliationRequired`, `refundSubmissionsBlocked`) before allowing another reserve. The account transaction is serialized with all reserve transactions; whichever commits first determines whether the other reservation preceded discovery.
2. Preserve the original `refund_failed_verified` and `reservation_released_verified` journal records. Append `refund_processed_verified_late` referencing the same unique provider refund ID and both prior events. Never edit/delete either earlier event.
3. Fetch/verify the exact refund and complete paginated refund history outside the Firestore transaction. Revalidate payment ID, capture, amount, currency and all refund IDs. Then transact the reconciled provider facts, provider-refund identity, account totals, affected reservation/operation/claim projections and a reconciliation event. External API calls are never made inside a Firestore transaction.
4. Recompute the observed processed sum from unique verified processed refund IDs, not by trusting a mutable old aggregate or applying a repeated delta. Include every pending exposure and every still-in-flight Casaio reservation. If source data is incomplete, keep the account frozen and do not release additional reservations.
5. If verified processed refunds plus live reservations exceed captured amount, set an explicit `invariantStatus: 'provider_over_refund'`/reconciliation block and record the exact excess. Preserve the actual verified totals even though the capacity invariant is violated by external facts; clamp *newly available* capacity to zero, stop submissions, and raise an operator escalation. Never lower the processed total to the capture amount, release a real obligation to make the equation appear true, or write a compensating event that hides the excess. Resolution requires documented finance/provider investigation outside this automatic ledger transition.

**Example, no overage:** capture `10,000` paise. Refund A for `4,000` is verified terminal failed; its `4,000` reservation is released. Refund B reserves `6,000`. A later contradictory provider fact says A is processed. Reconciled facts show processed `4,000` (A) + reserved `6,000` (B) = `10,000`; freeze first, retain B's reservation, record A's late processed fact, and permit no new reservation. If B is later verified failed before processing, release B once under reconciliation; if B processes, total is exactly `10,000`.

**Example, unavoidable overage:** capture `10,000` paise. A for `4,000` is marked failed and released. B for `7,000` then reserves/submits against the apparent `10,000` availability. Later authoritative evidence establishes A also processed. If B is still pending, actual processed `4,000` + in-flight reserved `7,000` = `11,000`, so the ledger records a `1,000` paise exposure and blocks; B cannot be blindly cancelled/released because it may process. If B is already processed, unique processed provider refunds total `11,000`, an actual `1,000` paise provider over-refund relative to capture. Record `processedAmountPaise=11,000`, capture `10,000`, explicit `overRefundPaise=1,000`/invariant breach, no available funds, and manual escalation. Do not rewrite A as never failed, erase its release, cap processed at `10,000`, or mark a fictitious recovery. This is an external financial incident; automatic ledger logic cannot undo it.

### F. Required transaction examples

All examples use exact-document reads and deterministic IDs. Provider requests/fetches happen outside Firestore transactions. Callbacks are pure and safe to retry; IDs are computed before transaction entry. A transaction reads current documents before writes. The per-payment account is the serializing write target. Document reads/writes are bounded; a query may support a bounded review/list but is never the uniqueness primitive. If using a transactional query for a bounded precondition, still read/write deterministic guard documents and test phantom/concurrency behavior in the Firebase Emulator. Firestore retries a transaction on contention; application callbacks must not send email/provider requests or mutate external state. The sole current planning estimate is 60 physical units and `12 + 6N` writes, explicitly unverified; no transaction cap has been validated. Test actual worst-case document reads/writes, request bytes, SDK limits and retry behavior before setting the production cap. Anything above the eventually tested cap fails closed.

#### 1. Two returns claim the same unit

- **Both read:** exact `refundAccounts/{paymentScopeKey}`, canonical capture, order/cancellation guard, deterministic `refundUnitGuards/{guardId}`, exact operation/idempotency, reservation and immutable allocation refs. Both initially observe no active generation and balance sufficient.
- **Winner writes atomically:** create immutable manifest/allocation, generation binding, lifecycle=`held`, set guard current/active generation references and counter, create reservation and operation projection/event; increment account reserved paise/version.
- **Loser:** its conflicting transaction retries or fails contention; re-read exact guard/current generation and account. If same idempotency identity and immutable values, return winner's operation. Otherwise conflict without writes.
- **Invariant/outcome:** no query-only uniqueness; one claim ref plus account serialization allows only one active/processed claim for the unit.

#### 2. Full cancellation races a return

- **Both read:** same account, order-level cancellation-exclusive guard, canonical capture, operation/reservation refs, and exact unit-claim refs for affected units.
- **Return wins:** atomically creates its unit claim/reservation and sets or references the account's active partial-operation guard; increments reserved. Cancellation retries, sees return active/claimed and cannot reserve the stale full-order amount.
- **Cancellation wins:** atomically sets exclusive cancellation operation, reserves full eligible amount, creates bounded unit claims/allocation entries for included units, and increments account reserved. Return retries, sees exclusive operation and conflicts.
- **Post-submit outcome:** only fully reconciled cancellation completion/failure clears exclusivity; timeout/unknown preserves it. Do not use an unbounded query to discover return claims; exact guards plus exact deterministic refs/operation summary are checked transactionally.

#### 3. Different units compete for same payment balance

- Capture `10,000` paise; A and B each request `6,000`, for distinct unit IDs.
- **Both read:** same account (reserved `0`, processed `0`), distinct exact unit claims, capture, guards and operation refs.
- **A wins:** creates its allocation/claim/reservation/event and updates account reserved to `6,000`.
- **B retries:** account version/value has changed; it re-evaluates available `4,000` and fails amount validation. Its distinct-unit claim and reservation are not created. It may proceed only with a newly authorized amount at or below `4,000`, using a new immutable manifest/operation after policy permits; no silent client-side amount reduction.
- **Invariant/outcome:** disjoint unit identity does not bypass payment-level amount serialization.

#### 4. Duplicate processed webhook delivery

- **Before transaction:** raw-body HMAC is verified and the webhook inbox event is durably deduplicated. Processing validates full event shape and exact attempt/refund association; no provider call inside transaction.
- **Transaction reads:** inbox receipt/claim generation, canonical capture/account, operation, reservation, attempt, unit claims, deterministic provider-refund doc and financial event doc.
- **First delivery writes:** create provider refund identity and processed event; atomically move amount reserved->processed, reservation->consumed, claim(s)->processed, operation/attempt projection->processed, account version updated, inbox effect outcome finalized.
- **Duplicate same event:** inbox event ID returns duplicate/already handled with no balance mutation. New event ID but same refund ID reads existing providerRefund doc and matching event; result is duplicate verified effect only if persisted provider-refund and processed journal evidence match all identities/amount/currency. Otherwise block as conflict.
- **Invariant/outcome:** at most one `providerRefundId` posting and one deterministic financial event can consume capacity.

#### 5. Unattributed external refund found in reconciliation

- **Outside transaction:** authorized server fetches payment and every page of refunds; verifies captured payment identity/amount/currency, unique refund ID, refund payment association, status=`processed`, amount paise and currency. Incomplete history means no posting/unblock.
- **Transaction reads:** canonical capture/account, deterministic providerRefund doc, deterministic external financial event, reconciliation guard/version.
- **First verified discovery writes:** create immutable providerRefund record with `mappingState='unattributed'`, create append-only external processed event, increment processed amount once, increment account version, set account blocked/reconciliation-required. No unit allocation is created.
- **Duplicate discovery:** existing exact providerRefund/journal evidence returns idempotent duplicate without increment. Mismatch blocks/quarantines.
- **Later mapping:** separate audited transaction creates a mapping decision only. It does not mutate original evidence or increment balance again.

#### 6. Provider timeout after submission

- **Pre-submit transaction:** read capture/account/operation/reservation/claim/attempt. Persist frozen attempt body/key/hash; operation/attempt/claim -> `submission_pending` or `submission_started`; append event. Reservation remains included in reserved amount.
- **Provider call:** execute once outside transaction. Network timeout yields unknown outcome.
- **Outcome transaction:** read same exact docs and fencing version; set attempt/operation/claim -> `submission_unknown`, append event, retain reservation and account balance. Do not clear active operation or allocate replacement key/order/refund.
- **Recovery:** authenticated reconciliation uses exact stable idempotency identity and complete provider history; only an exact existing refund can map. If absent/ambiguous/incomplete, remain blocked. Reconcile, never issue a new operation from refresh.

#### 7. Failed refund followed by contradictory processed evidence

- **Initial verified-failure transaction:** read providerRefund/attempt/reservation/account/claim/operation; record failed observation and release event only under terminal-no-funds proof; decrement reserved, release reservation/claim according to retry policy, append events. The failure and release remain immutable.
- **Later evidence:** provider fetch/list outside transaction confirms same refund ID is processed. Transaction first freezes account and creates a late-processed contradiction event keyed by refund ID/state; does not delete prior failure/release. A complete history reconciliation follows.
- **Reconciliation transaction:** read all involved exact providerRefund IDs, account, related reservations/claims/operations, and version/fencing refs; compute verified unique processed total and still-live reservations. Update projections and account from those facts, create processed posting once, preserve original events. If processed+reserved exceeds capture, set explicit breach, zero new availability, and keep submissions blocked. Do not use a compensating event to hide it.
- **Outcome:** no new transaction may reserve while the freeze is present. A real overage is surfaced as such and requires manual financial action.

### G. Query, concurrency, and failure rules

- Firestore document IDs and transaction-read document refs are the uniqueness controls for unit claims, operation idempotency, reservations, provider refunds, and financial event identity. A collection query returning no match is not proof no concurrent document can be created.
- All Casaio operations for one capture write the same account document, intentionally serializing competing reservations/postings. This is a contention hotspot by design; measure throughput and use queue/backoff if needed, never shard the authoritative balance without a separately proven atomic cap protocol.
- Queries used for dashboards, migration inventories, or complete provider-refund reconciliation are paginated/bounded. Do not place unbounded scans in financial transactions. A reconciliation result is versioned and then rechecked against account version/guard in the transaction; if local version changed, retry the reconciliation. Provider state can change independently of Firestore, so manual Dashboard refunds must be operationally prohibited or reconciled before enabling submissions; no Firestore lock can serialize an operator action in Razorpay.
- Keep transaction read and write sets bounded. Use deterministic direct reads for exact IDs. Precompute stable IDs/input hashes outside callback. No provider call, logging of private payloads, email, or mutable external state inside retryable transaction callbacks.
- A Firestore transaction failure after a provider action leaves durable attempt/reservation/inbox evidence for retry. It must not re-submit a refund automatically. Inbox processing/reconciliation retries only the same evidence and deterministic financial effect.
- Event journal writes are create-only. Projection updates can retry, but a journal ID with different immutable content is a conflict and freezes account.

### H. Updated financial invariants

These replace or qualify the earlier generic invariants:

1. For a healthy reconciled account: `processedAmountPaise + reservedAmountPaise <= capturedAmountPaise`.
2. One stable `refundUnitGuards` identity exists per (`casaioOrderId`, `orderItemId`, `unitIndex`). Its monotonic generation counter and exact current/active references prevent overlapping claims. Every generation has one immutable binding to exactly one payment, operation, allocation, and reservation. No second generation can be active while a prior generation is held, submission-started, unknown, processed, or under reconciliation.
3. Every independently verified processed provider refund, local or external/unattributed, consumes capacity exactly once under a unique provider-refund document and journal event.
4. Unattributed verified refunds consume payment-level processed capacity and block unit allocation until manual mapping; mapping later never posts the amount again.
5. Unknown provider outcomes retain reservation and unit claims. No timeout, browser state, dismissal, missing webhook, or empty/incomplete provider page releases them.
6. No new reservation is accepted while account reconciliation is required, submissions are blocked, the capture is unverified, provider history is incomplete, or an unresolved external refund exists.
7. `refundFinancialEvents` and mapping decisions are append-only/create-only. Prior failed, release, processed, contradiction, and manual decisions are never rewritten/deleted.
8. Allocation manifests/entries and operation/attempt immutable request fields never change. Pre-submit revision creates a linked new version; after submission starts, never rewrite amount/body/allocation.
9. Operation, unit claim, allocation, reservation, attempt, provider refund, inbox event and journal identities are deterministic, versioned, unambiguous, and validated against stored identity fields and fencing generation.
10. The only exception to invariant 1 is an independently verified external/provider contradiction proving actual processed refunds plus existing reservations exceed capture. In that case, retain truthful provider totals, mark explicit invariant breach/overage, block all new reservations, and require manual resolution; never cap, suppress, or compensate away the evidence.
11. Effect markers, webhook receipt state, admin notes, case approval and reconciliation labels alone never authorize posting. Each posting has independently verifiable capture/refund evidence and a unique immutable journal record.

### I. Phase 5.3.5.5.2 remaining uncertainties

- Accountant/tax-adviser decisions and exact owner policy algorithms remain unresolved as listed in §11; this remediation does not approve them.
- Dashboard/manual refunds are outside Firestore transaction control. A documented prohibition on uncoordinated manual refunds, or an operational freeze/reconciliation procedure, is required before automated submissions.
- The failed-to-processed sequence may reveal an actual over-refund that cannot be reversed in the ledger. Provider correction/merchant recovery procedure and responsibility require finance and Razorpay confirmation.
- Transaction unit cap, exact immutable manifest entry granularity, cancellation/return order guard location, Firestore indexes for bounded operator queries, server authorization roles, and migration behavior need implementation review and emulator/concurrency tests.
- Account-specific Razorpay status finality, partial/multiple refund limits, method restrictions, idempotency semantics and account funding remain unverified.

**Updated review recommendation:** the specification now addresses the independent review's identified design gaps and is **READY FOR ANOTHER INDEPENDENT DESIGN REVIEW**, not ready for implementation. All accounting, provider, production-data, authorization, transaction-limit, and owner-approval gates remain in force.

## Design Review Remediation - Phase 5.3.5.5.3

This clarification supersedes any earlier wording that modeled one mutable `refundUnitClaims/{claimId}` document or suggested mutable claim identity fields. The stable guard, immutable generation binding, and separate lifecycle projection in Phase 5.3.5.5.2 are the sole proposed unit-claim model. This is a documentation clarification, not implementation approval.

### Stable guard and generation rules

- Stable key: `refundUnitGuards/{guardId}` where `guardId` is derived only from the versioned canonical tuple `["casaio-refund-unit-guard-v1", casaioOrderId, orderItemId, unitIndex]`, serialized as canonical JSON, UTF-8 encoded, and SHA-256 hashed to lowercase hex. The tuple is stored on the document and checked against the ID on every read. No unsafe delimiter concatenation or query-based uniqueness is used.
- Immutable generation: `refundUnitClaimGenerations/{generationId}` with generation ID derived from `["casaio-refund-unit-generation-v1", guardId, generation]`. It binds exactly one `paymentId`, `operationId`, `allocationId`, and `reservationId`, plus guard/unit identity and creation event/time. These fields never change.
- Mutable lifecycle: `refundUnitClaimLifecycles/{generationId}` carries state/version and only `lastTransitionEventId`; the stable guard likewise contains only `lastTransitionEventId`. Full transition history is create-only events. There is no `transitionEventIds` array anywhere in this schema.
- Counter/reference: first generation is 1. A successful safe reclaim increments the guard's monotonic `generationCounter` exactly once, creates the next generation, sets `currentGenerationId` to the newest generation, and sets `activeGenerationId` to it. Safe release leaves `currentGenerationId` pointing at the released generation and clears `activeGenerationId`. Counter never decrements; generations are never deleted or reused.
- Ordinary reclaim is allowed only after a terminal, atomic pre-submission release proving no provider submission intent was committed and no unknown state exists. A provider-submitted `failed` attempt is **not reclaimable under this protocol**. Any possible exception after submission requires a separately designed evidence-backed resolution protocol; this phase does not define or authorize that exception.

### Reclaim transaction, exactly

The transaction reads all exact documents before writing:

1. Stable guard; recompute and validate order/item/unit tuple; require `currentLifecycleState='released'`, `activeGenerationId=null`, and generation counter equal to the prior generation number.
2. Prior immutable generation and lifecycle; verify generation ID/counter/bindings, terminal `released` lifecycle, and a referenced immutable release event.
3. Prior reservation, operation and attempt (if any); require reservation is released and the account reserved total was decremented in that same committed release transaction. Verify durable evidence that no provider submission intent was ever committed and no outcome is unknown. A mutable label alone is insufficient.
4. Canonical capture and payment refund account; require same Casaio order/payment, verified capture, no reconciliation block, no active full-cancellation conflict, and enough current available paise.
5. New operation/idempotency, new immutable allocation manifest, new reservation, and deterministic next generation/lifecycle refs; require the new request identity and destination docs are absent and the business action has been reauthorized.
6. Exact order-level cancellation guard and any required order/payment projection refs. Do not run an unbounded query to prove no conflicting claim.

Then atomically: increment account `reservedAmountPaise` and version; create the new reservation, operation, allocation reference and lifecycle; create the immutable generation binding; increment guard generation counter/version; set current and active generation refs; update operation/account references; and append one deterministic `unit_claim_reclaimed` event referencing prior release and new generation. Any failed precondition aborts without partial writes. A provider call cannot occur inside the transaction.

### Transaction examples

#### 1. Safe release followed by legitimate reclaim

Unit guard is at generation 1. Its operation is rejected before any submission intent exists. In one release transaction, the system verifies active generation 1, absent submission intent, and exact account reservation; it decrements reserved paise, marks reservation and generation-1 lifecycle released, clears `activeGenerationId`, leaves `currentGenerationId` at generation 1, increments versions, and appends `reservation_released_verified`/`unit_claim_released` events. Later, a separately authorized new request with a new idempotency identity reads those exact records plus capture/account and confirms the prior reservation is already excluded and no provider operation exists. One reclaim transaction creates generation 2 bound to a new payment/operation/allocation/reservation, sets counter/current/active to 2, increments reserved paise and account version, and appends `unit_claim_reclaimed`. The generation-1 binding and events remain unchanged.

#### 2. Two concurrent reclaim attempts

Both transactions read the same guard (`counter=1`, current generation 1 released, no active generation), the same payment account and release evidence, and both derive generation-2 ID. Both also have distinct request IDs unless they are a literal duplicate. Firestore serializes writes to the guard/account; one transaction commits generation 2 and its reservation/account changes. The other retries and rereads the advanced guard (`counter=2`, active generation 2). If its operation/idempotency identity exactly matches the committed one, it returns that operation as an idempotent duplicate; otherwise it conflicts and writes nothing. It must not increment to generation 3 as an automatic retry. A genuine later customer/admin action is a separate new request after generation 2 safely releases.

#### 3. Stale worker for a prior generation

Worker W carries generation 1 and observed guard version V. Generation 1 was safely released, then generation 2 was created. Before W updates lifecycle, guard, reservation, account, or starts a provider call, it transactionally rereads the guard and generation-1 lifecycle. `activeGenerationId/currentGenerationId` or versions do not match W's fencing identity, so W performs no financial/claim mutation and cannot submit. In particular, provider submission must be gated by a committed `submission_started` transition that checks generation ID/version while still active. If a provider submission intent for generation 1 had been committed, generation 1 could not have been safely released/reclaimed in the first place; any late provider evidence is handled through refund evidence reconciliation, not by letting the stale worker overwrite generation 2.

### Cancellation-versus-return exclusivity under generations

Both full cancellation and partial return transactions must read and contend on the same deterministic order-level cancellation guard and payment account. A partial return also reads its exact unit guard and creates one generation. A full cancellation sets the order-level exclusive operation and creates bounded generations for every included physical unit, each with its own exact per-unit allocation and reservation; the child reservation sum must equal the frozen provider attempt amount. Thus cancellation cannot bypass a preexisting held/processed return generation, and a return cannot enter after cancellation exclusivity commits. On cancellation rejection before submission, release all child reservations/generations and clear exclusivity in one transaction. After any submission intent, keep exclusivity through pending/unknown/reconciliation-required states. If a transaction would exceed validated read/write/size bounds, fail closed; never split full-cancellation acquisition into non-atomic batches. No query is the uniqueness mechanism.

### Resulting invariants and validation still required

1. Exactly one permanent stable guard exists for each order/item/unit identity; no second active generation exists at once.
2. Every immutable generation binds exactly one payment, operation, allocation, and reservation; no binding field is mutated.
3. Generation counter strictly increases and current/active references are updated atomically with account/reservation/operation state.
4. Reclaim requires terminal safe release, atomic prior account decrement, and proof of no submission intent or unknown outcome. Processed, submission-started, unknown, and reconciliation-required generations cannot be reclaimed under this protocol.
5. Exact duplicate idempotency returns the same generation and never advances the counter. Concurrent different requests serialize and one conflicts.
6. Stale workers are fenced by generation ID and version before state mutation or provider submission.
7. Append-only events are the full history; guard/lifecycle projections store only `lastTransitionEventId`, resolving the former `transitionEventIds` inconsistency.
8. Full cancellation and partial returns share order/account guards, with one child reservation per unit generation and an operation-level aggregate provider attempt.

Before implementation, validate transaction retries and contention, exact document reads/writes, guard creation races, generation retries, stale-worker fencing, safe release and reclaim, cancellation write budget, and all race examples against the chosen Firebase Admin SDK and isolated Firestore Emulator. Confirm the provisional unit cap and transaction request-size margin with tests. Firestore Rules tests must confirm clients cannot read/write guards, generations, lifecycles, reservations, or financial events. None of these tests or emulator checks were run in this design-only phase.

**Transaction cap clarification:** the earlier Phase 5.3.5.5.2 report's provisional 200-unit estimate predates the explicit guard/generation/lifecycle/reservation/event documents and is superseded. For planning, use a provisional ceiling of **60 physical units per atomic operation**, budgeting conservatively up to `12 + 6N` document writes (up to 372 at N=60) for fixed account/order/operation/manifest records plus per-unit guard, generation, lifecycle, allocation, reservation, and audit event. This is a planning bound, not a verified Firestore transaction design: the implementation must count actual reads/writes, document/request bytes, additional order/attempt/audit updates, and SDK limits. Reduce the cap if measured worst-case work requires it. Anything over the validated cap fails closed; no partial multi-transaction claim acquisition.

## Design Review Remediation - Phase 5.3.5.5.4

This section resolves the aggregate-operation/child-reservation ambiguity. It supersedes any earlier schema/example that gave a new `refundOperation` or provider `refundAttempt` one singular reservation pointer. It is a design clarification only.

### A. One aggregate operation, bounded child reservation set

#### Operation projection

For every new cancellation or return refund operation, `refundOperations/{operationId}` owns a bounded child set. Replace the singular `reservationId` with:

```ts
{
  reservationMode: 'child_set',
  allocationManifestId: string,
  childReservationCount: number, // 1..validated cap
  childReservationSetHash: string, // hash over ordered immutable child-reservation bindings
  authorizedAmountPaise: number, // aggregate, integer paise
  currency: 'INR',
  activeAttemptId?: string
}
```

Those operation fields are fixed when the reservation transaction commits. No `refundOperations.reservationId` exists for a new child-set operation. `authorizedAmountPaise` is the aggregate provider request amount, not another reservation.

#### Deterministic child reservation documents

Use the child reservation document itself as the exact child link; do not create a second link document or a second aggregate reservation. Its ID is deterministic from the operation and zero-based child ordinal using a versioned canonical JSON tuple and SHA-256/UTF-8 encoding:

```text
reservationId = hash(["casaio-refund-child-reservation-v1", operationId, childOrdinal])
```

```ts
// refundReservations/{reservationId}; immutable binding plus mutable lifecycle
{
  schemaVersion: 1,
  reservationId: string,
  operationId: string,
  childOrdinal: number,
  allocationId: string,
  guardId: string,
  generationId: string,
  paymentId: string,
  amountPaise: number,
  currency: 'INR',
  state: 'reserved' | 'consumed' | 'released' | 'reconciliation_required',
  lifecycleVersion: number,
  lastTransitionEventId: string
}
```

The reservation's identity fields and child ordinal are immutable; only lifecycle state/version/event pointer change transactionally. Each child reservation binds exactly one immutable per-unit allocation bundle and one immutable unit-claim generation. That generation binds exactly one payment, operation, bundle allocation, and this reservation. Component entries are within the bundle's fixed, bounded immutable component map; they do not create additional unit generations or child holds. The child reservation is the one and only financial hold represented by the link. The operation/ordinal tuple deterministically identifies the child; bundle/generation identity is independently checked on every read. Do not create a duplicate `refundOperationChildLinks` document.

Children are ordered by stable order-item ID and unit index, not client order or component order. There is exactly one child reservation and generation per selected physical unit. The immutable operation manifest stores bounded `unitEntryCount` and an ordered digest binding each unit bundle ID and its component-set/source hashes. For each ordinal, the server derives the exact bundle-entry ID and child reservation ID, then performs direct document reads. The operation stores `childReservationCount` equal to physical-unit count and `childReservationSetHash`; it does not store an unbounded array of reservation IDs. To enumerate children, read ordinals `0..count-1` by deterministic reservation IDs, verify each selected unit appears once, recompute the canonical set hash, and verify the count. No unbounded query is used.

`childReservationSetHash` is a SHA-256 digest of canonical UTF-8 JSON containing `["casaio-refund-child-set-v1", operationId, orderedChildTuples]`, where each ordered tuple is `[childOrdinal, allocationBundleId, componentSetHash, guardId, generationId, reservationId, amountPaise, currency]`. For each child, `amountPaise` equals the allocation bundle's `authorizedUnitRefundPaise` after approved reason eligibility and bounded operation adjustments. The sum of child amounts must equal `authorizedAmountPaise` exactly in integer paise. Bundle component deltas must themselves reconcile to that child amount. A missing component, child, duplicate unit/ordinal, changed binding, wrong hash, or unequal total aborts the transaction and blocks/reconciles the account; it never proceeds with a subset.

#### Provider attempt is not a reservation

`refundAttempts/{attemptId}` has no `reservationId` and does not create or hold capacity. It records the exact provider request and references one operation:

```ts
{
  attemptId: string,
  operationId: string,
  paymentId: string,
  amountPaise: number, // must equal operation aggregate and child sum
  currency: 'INR',
  childReservationCount: number, // immutable snapshot of operation
  childReservationSetHash: string, // immutable snapshot of operation
  providerIdempotencyKey: string,
  requestBodyJson: string,
  requestHash: string,
  state: RefundState,
  providerRefundId?: string
}
```

Before submission, attempt creation reads the operation and all bounded child reservation/generation refs and verifies count/hash/sum. The provider attempt amount equals the operation's authorized amount and the sum of children. The account reserved balance was already incremented when children were created; it is **not** incremented again by the operation or attempt. Thus there is no aggregate reservation to double-count.

### B. Atomic child-set transactions

All transactions use Firestore exact document references, read all required docs before writes, and stay under the separately tested cap. Their callbacks are retry-safe and contain no provider calls. For `N` children, creation, processing, and release read/write every child reservation, generation lifecycle, allocation and stable guard plus bounded fixed records. No transaction updates only a prefix of children.

#### Create/reserve operation

1. Before entering the transaction, derive stable operation/idempotency identity and immutable ordered allocation-manifest entries.
2. Transaction reads the capture/account, order cancellation guard, operation key, manifest and all `N` exact entries, all `N` stable unit guards and their current generations, and all destination refs for generation, lifecycle, allocation and child reservation.
3. Validate active generation absence or safe-release eligibility, no cancellation/return conflict, current capture/account, policy, per-unit values, total sum, child count <= tested cap, and no account block.
4. Atomically create `N` per-unit allocation bundles (each with the fixed bounded component map), `N` immutable generation bindings, `N` lifecycles, and `N` deterministic child reservations; update `N` guards; create operation and bounded audit event(s); and increment account reserved paise by exactly the sum once. Store operation child count/hash/aggregate. Any failed precondition aborts all writes.

#### Provider processing

For verified processed evidence, one transaction reads the operation, attempt, account, provider-refund identity, all child reservations at ordinals `0..N-1`, all generation/lifecycle/guard refs, and the expected event. It validates attempt amount = operation amount = sum(child amounts), exact set digest/count, every reservation is `reserved` (or the exact already-applied terminal state on an idempotent replay), and every guard points to its generation. It atomically moves account `reserved -= aggregate` and `processed += aggregate`, all child reservations to `consumed`, all lifecycles/guards to processed, operation/attempt projections to processed, and creates one provider-refund posting plus append-only events. A repeated webhook/provider observation finds the exact existing refund/posting and writes no second balance effect.

If any child is missing, mismatched, already consumed by another refund, or in a conflicting state, do not partially process. A bounded separate transaction marks the account reconciliation-blocked and records the conflict; the original transaction makes no financial child update. Only evidence-backed reconciliation can resolve it.

#### Verified failure and release

Before submission, an authorized rejection may release only when the attempt record proves no submission intent exists. The transaction reads the same complete child set and verifies every reservation/lifecycle/guard is held by this operation; it atomically releases every child, clears each guard active ref while preserving current generation, subtracts the aggregate once from account reserved, updates operation/order cancellation exclusivity, and writes release events. After submission, release requires authoritative terminal no-funds-moved reconciliation. It still releases all children in one transaction or none.

#### Unknown outcome

Timeout, crash, provider unavailability, or ambiguous result updates operation/attempt to unknown and each lifecycle/guard to unknown/reconciliation-required only after validating the complete child set. All `N` reservations remain included in account reserved paise; no child is released or available for reclaim. Refresh/recovery references the same operation/attempt and exact child-set digest. Reconciliation first fetches/verifies provider evidence outside Firestore, then rereads the operation, attempt, account, all exact child reservations, generations, lifecycles and guards in one bounded transaction: pending/ambiguous evidence retains every child; verified processed evidence consumes every child atomically; verified terminal no-funds-moved evidence releases every child atomically. If child integrity cannot be verified, freeze the account and preserve all known holds; do not infer that missing child means released.

#### Cancellation release

Pre-submit cancellation rejection uses the same all-child transaction. It checks the full order-level cancellation guard and all child generations/reservations, releases the entire set, decrements account reserved exactly by the aggregate, records each child transition and clears order exclusivity atomically. Once any submission intent exists, cancellation/return UI or admin rejection cannot release any child; the entire operation remains held through pending/unknown/reconciliation states.

### C. Deterministic enumeration and integrity checks

The operation and attempt both snapshot `childReservationCount` and `childReservationSetHash`. Child reservation docs are located by fixed ordinals and deterministic hash IDs; unit generations are located by the generation IDs stored on those exact reservation docs. All are exact reads. The immutable manifest's count/order/hash must match the operation; operation must match attempt; each child reservation must match allocation, generation, payment, operation and amount; child sum must match aggregate. Do not use collection-group queries for transaction completeness or uniqueness.

Document write limits: the only current planning estimate is **60 physical units with `12 + 6N` writes** (372 at N=60). This estimate is explicitly unverified; no transaction cap is validated. The six per-child writes are guard, immutable generation, lifecycle, allocation entry, child reservation (which is also the exact child link), and audit event. The fixed-write allowance must include account/order/operation/manifest plus any attempt/provider/event updates applicable to the transaction; the actual cap must include all reads, document/request byte limits, and SDK constraints. Any operation beyond the final tested bound fails closed; no multi-transaction partial child creation, processing, or release is allowed.

### D. Legacy single-reservation cancellation compatibility

Do not rewrite historical `orders/{orderId}/refundAttempts/{attemptId}`, old order payment fields, or their immutable request/idempotency data. During separately approved migration, represent an old attempt through an explicitly tagged `legacy_single_hold` operation and one canonical imported ledger hold/reservation with `legacySourceAttemptRef`. It is not a new child-set operation and it does not create synthetic unit generations or allocations that historical evidence cannot support. Keep `childReservationCount=0` and the canonical empty-set digest for this adapter; its `legacyReservationId` points to the single imported hold. Block new partial-return reservations against that account until the old hold is reconciled terminally and the source has enough trusted evidence for any future unit allocation.

The old nested attempt and imported hold are two representations of the same provider operation, not two capacity deductions. At ledger cutover, count exactly one imported canonical hold in `reservedAmountPaise` (or one processed amount when provider evidence proves processed); link it to the old attempt for provenance and do not separately count the old document again. If the old attempt is uncertain, retain one hold and block the account. If its status/amount/provider mapping cannot be established, keep the account blocked with zero available capacity and do not import a guessed amount. COD/non-captured orders remain outside Razorpay refund accounts.

### E. Child-set invariants and transaction examples

1. Every new operation owns `1..N` deterministic child reservations, where `N` is bounded; the ordered child set is exactly enumerable without an unbounded query/array. Each child reservation document doubles as its deterministic child link.
2. Each child reservation maps one-to-one to one unit generation and allocation. Each generation binds exactly one payment, operation, allocation, and reservation.
3. Sum of child paise amounts equals operation authorized amount, provider attempt amount, and set's captured account reservation change exactly.
4. Aggregate operation and attempt are metadata/request identity only; neither is a second hold.
5. All-child state transitions are atomic. Missing/mismatched child blocks the full transition; no partial processing, release, or account decrement occurs.
6. Unknown retains every child reservation. Only verified safe terminal resolution can release all children.
7. Full cancellation and partial return share exact order guard and payment account; no query uniqueness or partial multi-transaction acquisition is permitted.
8. Legacy single-hold imports count once and remain blocked from unit-return allocation until reconciled; historical source documents remain unchanged.

Required transaction tests: create N children with exact sum; fail creation if one destination exists or set hash differs; process all N atomically; injected mismatch rolls back all child updates; duplicate processed delivery does not increment twice; verified failure releases all N once; unknown retains all N; cancellation release clears all children/exclusivity or none; operation and attempt amount mismatch blocks; legacy source+imported hold is counted once; legacy uncertainty blocks; and N above the tested cap performs no partial writes.

**Remaining uncertainty:** the 60-unit planning estimate and `12 + 6N` formula are not validated; actual transaction reads/writes/request size, manifest indexing, and SDK behavior must be proven in isolated emulator tests. Accountant, owner-policy, provider-account, and production-history gates remain unchanged. This clarification is not implementation approval.

## Design Review Remediation - Phase 5.3.5.5.5

This section makes the legacy import branch an explicit discriminated schema and supersedes any earlier implication that `allocationManifestId` always points to per-unit allocation data. It also clarifies that legacy import is migration-only and does not create child reservations or synthetic unit allocations.

### A. Mode-discriminated operation schema

`refundOperations/{operationId}` must validate as exactly one of these strict variants. Reject extra, mixed, missing, or contradictory mode fields; do not coerce defaults.

#### `child_set` - all new cancellations and returns

```ts
{
  reservationMode: 'child_set',
  operationType: 'cancellation_full' | 'return_partial',
  allocationManifestKind: 'unit_allocation_v1',
  allocationManifestId: string, // refundAllocationManifests/{id}
  childReservationCount: number, // 1..eventually validated cap
  childReservationSetHash: string, // recomputed digest of all exact child reservations
  legacyReservationId?: never,
  legacySourceAttemptRef?: never,
  activeAttemptId?: string
}
```

`allocationManifestId` points to an immutable `refundAllocationManifests/{id}` containing bounded, ordered per-unit allocation bundles with fixed component entries. There is exactly one bundle/child reservation/generation per selected physical unit. Count must be positive and within the final tested cap. The set digest binds every bundle and deterministic child reservation; all child amounts must sum exactly to `authorizedAmountPaise` and any provider attempt amount. There is no legacy source or legacy hold pointer in this variant. **Every newly initiated cancellation or return operation uses `child_set`.**

#### `legacy_single_hold` - migration adapter only

```ts
{
  reservationMode: 'legacy_single_hold',
  operationType: 'legacy_import',
  allocationManifestKind: 'legacy_import_evidence_v1',
  allocationManifestId: string, // legacyRefundImportManifests/{id}
  childReservationCount: 0,
  childReservationSetHash: string, // exact canonical empty-set digest below
  legacyReservationId: string, // exactly one refundReservations/{id}
  legacySourceAttemptRef: string, // exact immutable source document path
  authorizedAmountPaise?: never, // legacy import is not a new authorization
  sourceRequestAmountPaise?: number, // provenance only; never automatically a balance
  validatedExposureAmountPaise?: number, // only if a proven in-flight request needs a hold
  providerProcessedAmountPaise?: never, // canonical amount belongs to providerRefunds/account event
  activeAttemptId?: never
}
```

Here `allocationManifestId` does **not** reference unit allocations. It points to one immutable `legacyRefundImportManifests/{id}` evidence snapshot describing the old source attempt and the evidence used to classify its amount/status. That manifest has no unit entries and creates no product/unit allocation. The operation points to exactly one canonical imported `refundReservations/{legacyReservationId}` with `reservationKind='legacy_single_hold'`. It does not create a child-generation record, unit claim, synthetic unit allocation, provider attempt, or second aggregate reservation.

The legacy branch does not write `refundAllocations` records at all. The `legacy_external` label on the general allocation schema must not be used to fabricate unit allocations for a legacy import; external/unattributed provider refunds use the provider-refund evidence path and payment-level balance posting.

The canonical empty set digest is:

```text
emptyChildSetHash = lowercaseHex(SHA-256(UTF-8(
  canonicalJson(["casaio-refund-child-set-v1", operationId, []])
)))
```

The same versioned algorithm is used for `child_set`, replacing the final `[]` with the ordered canonical list of child tuples `[childOrdinal, allocationBundleId, componentSetHash, guardId, generationId, reservationId, amountPaise, currency]`. In legacy mode the count is exactly zero, the digest must equal this operation-specific empty digest, and exactly one `legacyReservationId` plus one source attempt ref are required. No child-sum equality is applied because there are no children. **The Phase 5.5.5 sentence equating legacy `authorizedAmountPaise` with the imported reservation is superseded by Phase 5.5.9:** a legacy import is an evidence/projection record and has no `authorizedAmountPaise`. Source request amount, validated residual exposure, actual processed provider amount, and account balance contribution are distinct fields with state-specific meanings; see the Phase 5.5.9 legacy mapping table. The manifest, operation, reservation, payment and capture evidence must agree on order/payment/currency and source semantics.

### B. Legacy import evidence and amount validation

`legacyRefundImportManifests/{manifestId}` is create-only, deterministic from the canonical source attempt path, and contains at least:

```ts
{
  schemaVersion: 1,
  manifestKind: 'legacy_import_evidence_v1',
  manifestId: string,
  legacySourceAttemptRef: string,
  casaioOrderId: string,
  paymentId: string,
  currency: 'INR',
  sourceAttemptState: string,
  sourceRequestAmountPaise: number,
  validatedLedgerAmountPaise: number,
  providerRefundId?: string,
  providerRefundStatus?: 'pending' | 'processed' | 'failed',
  providerRefundAmountPaise?: number,
  captureEvidenceRef: string,
  amountEvidenceRefs: string[], // bounded trusted evidence references, not payloads
  classification: 'reserved_unknown' | 'reserved_pending' | 'processed' | 'released_no_refund' | 'blocked',
  verifiedAt: Timestamp,
  contentHash: string
}
```

Amount validation is state-specific and server-side:

- **Unknown/submission-unknown:** a positive hold may use only the immutable, schema-valid amount in a persisted request body whose order/payment/currency match a canonical verified capture and whose durable submission-intent event proves the request may have been sent. Store it as `sourceRequestAmountPaise` and `validatedExposureAmountPaise`; it is maximum possible exposure, not proof of processing. Create one `legacy_single_hold`, set remaining exposure to that amount, mark the account blocked, and do not submit a replacement. If these conditions fail, set `unquantifiedExposure=true` and block the account/global migration gate; do not guess a number.
- **Provider-identified pending:** require exact provider refund identity, payment-scope association, INR currency, and authenticated provider amount. If it equals the source request amount and the complete history is consistent, hold exactly that provider exposure. If amounts or associations differ, preserve the provider fact, set conflict/unquantified exposure as needed, and block; do not reconcile by choosing one amount.
- **Verified processed:** require authenticated provider evidence for refund ID, payment-scope identity, exact positive integer amount/currency/status, and complete paginated history. Create the unique provider-refund record and post that actual provider amount once. A legacy adapter record may preserve `sourceRequestAmountPaise` and point to the processed provider-refund identity, but it has no `authorizedAmountPaise` and no remaining reservation contribution. A request/provider amount mismatch is recorded as a discrepancy; the actual provider amount is not discarded or forced to equal the old request.
- **Not submitted or terminal failed/no-funds-moved:** require durable pre-submission proof or account-confirmed authoritative terminal provider evidence plus complete history showing no processed/pending refund or conflicting attempt. Keep source request amount only as provenance; set remaining exposure to zero and do not change processed balance. A provider `failed` field alone is not terminal evidence.
- **Unattributed external refund:** if a complete provider record matches an exact canonical capture/payment scope but no local operation, post the verified processed amount once as payment-level external refund, with no unit allocation, and block new submissions until reviewed. If it cannot be associated to a captured payment scope, keep the environment migration/submission gate blocked until the provider evidence is mapped.
- **Missing, malformed, unknown-currency, mismatched, partial, or contradictory evidence:** create no spendable balance. Block the affected account, or the environment-wide submission gate if the affected account cannot be identified. Never infer a refund amount from `OrderPricing.totalAmount`, `refundedAmountPaise`, a local status, an unverified attempt, an event marker, or an admin note alone.

For every imported attempt there is exactly one deterministic source-import identity derived from its canonical Firestore source document path: `legacyImportId = hash(["casaio-refund-legacy-import-v1", canonicalSourceAttemptPath])`. Derive operation, reservation, and marker IDs from versioned canonical tuples containing that import ID; do not concatenate path fragments. One transaction reads the source attempt, evidence manifest, canonical capture/account, destination operation/reservation, and deterministic import-marker doc. It validates the full branch before writes, then creates one operation, one canonical legacy reservation document, one marker, and one ledger event while updating exactly one account balance component (reserved for pending/unknown; processed for verified processed; neither for safely released). Repeated migration finds the marker and returns the prior outcome without another balance change. The old nested attempt remains unchanged and is provenance only; it is never separately added to the new ledger balance. Cutover must ensure old code cannot continue submitting in parallel.

### C. Strict branch validation and aggregate equality

| Validation | `child_set` | `legacy_single_hold` |
|---|---|---|
| Operation type | `cancellation_full` or `return_partial` | `legacy_import` only |
| Manifest kind/path | `unit_allocation_v1` -> `refundAllocationManifests/{id}` | `legacy_import_evidence_v1` -> `legacyRefundImportManifests/{id}` |
| Child count | Integer `1..testedCap` | Exactly `0` |
| Child-set digest | Recompute from all deterministic child reservation docs | Exact operation-specific canonical empty-set digest |
| Reservation refs | Exactly the deterministic bounded per-unit set; no aggregate reservation | Exactly one `legacyReservationId` with `reservationKind='legacy_single_hold'` |
| Unit generation/allocation | Every child has exactly one matching immutable generation and allocation | Must not exist; never synthesize |
| Amount rule | Sum of all child integer-paise amounts equals operation and provider attempt aggregate exactly | No child-sum rule and no `authorizedAmountPaise`; provenance request amount, remaining exposure, and provider-processed amount are separate, state-specific values |
| Provider attempt | New attempt is `child_set`, references operation and exact set count/hash; no reservation ID | No new provider attempt; source legacy attempt remains unchanged and referenced by source path |
| Forbidden fields | Any legacy reservation/source pointer or legacy manifest kind | Any child link, positive child count, unit manifest kind, active/new provider attempt, or child reservation pointer |

Validation is fail-closed. If a document mixes modes, has an unexpected field, wrong path/kind, empty/malformed hash, duplicate source marker, amount mismatch, or count inconsistency, do not normalize it into either valid branch. Mark reconciliation-required through a separate audited operation and prohibit reservation/submission. A reservation whose `reservationKind` does not match the operation's mode is invalid.

### D. Single balance deduction and legacy compatibility

The old attempt document is source evidence, not a second ledger hold. On cutover, only the canonical imported `legacyReservationId` and its single import event affect the new account balance. A pending/unknown legacy attempt contributes its validated exposure once to reserved amount; a processed provider refund contributes once to processed amount; a safely terminal no-refund operation contributes neither. Never add both the old attempt amount and the imported hold amount. Never create a child set or an aggregate hold in addition to the legacy reservation. The deterministic import marker ensures a repeated backfill cannot debit the account again.

Historical orders, `orders/{orderId}/refundAttempts/{attemptId}`, payment fields, webhook receipts, and refund-review evidence remain unchanged. The legacy adapter is migration-only and cannot be selected by customer/admin refund submission routes. New cancellations and returns must always use `child_set`, including cancellation retries after cutover. If legacy evidence cannot be reconciled, preserve the source and keep the account blocked; do not manufacture unit allocations to make it fit the new schema.

### E. Consistency check and remaining gates

- Operation no longer has a generic singular `reservationId`; it has a discriminated child set or one explicit legacy-only `legacyReservationId`.
- New provider attempts have no reservation ID; they bind operation + child-set count/hash + aggregate amount.
- Child reservations are deterministically enumerable by operation and ordinal and each binds one generation/allocation. A second aggregate hold is prohibited.
- Child-set mode uses exact sum equality and all-child atomic processing/release; legacy mode uses zero children, canonical empty hash, one evidence-linked legacy adapter record, and evidence-based amount/exposure fields without child-sum equality or a legacy authorized aggregate.
- Legacy attempt and imported hold are counted once: the imported hold is the ledger accounting representation, and the old document is provenance only.
- New cancellation and return operations always use `child_set`; `legacy_single_hold` is solely for migration compatibility.
- The only planning estimate remains 60 physical units and `12 + 6N` writes, explicitly unverified; no cap is validated. The actual maximum must be tested against the chosen SDK, emulator, read/write limits and request/document size. Above the final tested cap, fail closed.

Remaining gates are unchanged: owner allocation decisions, qualified accountant/tax approval, Razorpay account/method/status/idempotency confirmation, authorized historical/provider reconciliation, strict rules/server authorization, and isolated emulator/concurrency validation. This section does not authorize implementation, migration, or production enablement.

## Design Review Remediation - Phase 5.3.5.5.7

This section resolves only the two primary blockers raised by the Phase 5.3.5.5.6 independent review. It supersedes: (a) the original §4.4 component-per-allocation schema and any component-ordered child examples; (b) the component-per-child implication in the 5.5.3/5.5.4 clarifications; and (c) the original §5 `failed` row's instruction to restore capacity through a compensating event. The normative unit of allocation is now one immutable **physical-unit bundle** with bounded component entries and exactly one generation/child reservation. Provider financial facts are immutable facts; contradictory facts block workflow and never get netted away by a compensating journal entry.

### A. Canonical physical-unit allocation bundle

#### A.1 Data shape and identity

Each `refundAllocationManifests/{manifestId}` is an immutable operation snapshot with an ordered, bounded set of exactly one entry per selected physical unit. Each entry is a `refundAllocations/{allocationId}` bundle keyed by the versioned canonical tuple containing payment, order, operation, stable item ID, and unit index. Its closed component map is defined in §4.4. The manifest binds the ordered unit IDs, bundle content hashes, component-set hashes, algorithm/policy revisions, and source evidence hashes. A component is a row inside that bundle; it is not a separate claim generation or child reservation.

The bundle has these derived/checkable values:

```text
productPaidAfterDiscountPaise
  = merchandiseGrossPaise - allocatedCouponDiscountPaise

unitRefundBasePaise
  = productPaidAfterDiscountPaise
  + eligibleOutboundShippingSharePaise
  + approvedOtherCreditPaise

authorizedUnitRefundPaise
  = unitRefundBasePaise - allocatedAgreedDeductionPaise
```

All terms are safe integer INR paise. A negative value, a deduction above its approved base, a missing source, a sum mismatch, an unsupported component, or an unapproved tax/shipping policy blocks authorization; values are never clamped to make a transaction pass. `taxIncludedPaise` is a breakdown of `productPaidAfterDiscountPaise`, not another term in `unitRefundBasePaise`. If tax is not included under the accountant-approved treatment, its explicitly approved credit is represented as a separately approved contribution and the bundle version must state that treatment. No tax rule is presumed here.

Each component carries its source reference, currency, policy/version, contribution sign, and whether it participates in the authorized refund. Closed keys prevent arbitrary/unbounded component lists. `approvedOther` is zero unless there is a separately approved, bounded component detail/evidence record. Any agreed reverse-shipping or other deduction is a separate immutable operation adjustment with verified amount, customer disclosure/acceptance evidence, and a deterministic allocation of its deduction across selected bundles. It is not silently netted against product or freight. If no approved way exists to distribute an operation adjustment, the operation is blocked.

#### A.2 Coupon rounding

The owner-selected proportional allocation is represented in the manifest as a deterministic proposal: for each eligible physical unit, compute the exact rational share `discountTotalPaise * originalUnitValuePaise / sum(originalUnitValuePaise)`, take the floor of every share, then distribute remaining paise by descending fractional remainder; ties use bytewise ascending stable `orderItemId`, then ascending `unitIndex`. Verify that allocated shares sum exactly to the order discount and no unit share exceeds that unit's eligible original value. If coupon targeting/eligibility cannot be reconstructed from immutable checkout evidence, block rather than infer it from current product/coupon configuration.

The proportional commercial choice is recorded as owner-selected in the decision register; the rounding algorithm and special/item-targeted coupon behavior still require owner confirmation and accountant review where tax base is affected. The algorithm below is an arithmetic example, not a new policy approval.

#### A.3 Outbound shipping attribution and eligibility

Shipping is an order-level customer charge, not inherently a physical-unit price. Preserve its original customer-paid total and shipment-level source evidence separately. To create unit shares, first allocate the customer-paid total among supplier parcels using verified actual parcel costs as weights and deterministic largest-remainder paise rounding. Then allocate each parcel's share to its physical units using a separately approved deterministic rule. Keep the shipment and supplier trace in each share's source reference. A unit cannot receive the same source shipping amount twice; the sum of all parcel shares must equal the original customer-paid shipping total, and each parcel's unit shares must equal that parcel share.

For the selected owner policy, original outbound shipping may contribute for defective, damaged, or wrong-product cases and pre-dispatch cancellation; it does not contribute for change-of-mind return; other reasons/post-dispatch cancellation require the recorded admin decision. These rules do not establish the allocation arithmetic. If actual parcel costs, the within-parcel unit distribution, service/order evidence, or an approved exception amount is missing, mark the shipping component blocked and do not issue a refund operation. A checkout estimate is not substituted for actual carrier cost, and Casaio's estimate/actual variance is not charged to the customer. A customer-paid shipping share is an allocation basis; it is not a claim that the customer pays the carrier's actual cost.

#### A.4 Partial return, cancellation, and child reconciliation

For a partial return, include only selected, eligible physical-unit bundles. Apply reason-specific component eligibility before summing. If a change-of-mind return is eligible, its allocated outbound shipping delta is zero; for eligible defective/damaged/wrong reasons it may be included only when the customer-paid share and evidence are ready. Other-reason outcomes require a separately recorded admin resolution. Any reverse-shipping deduction requires prior disclosure, agreement, verified charge, and an approved deterministic deduction allocation; otherwise no financial operation is authorized.

For a full cancellation, include one bundle for every covered physical unit and the applicable operation's approved order-level components distributed through those bundles. The full cancellation child set is not an extra aggregate hold. For either operation:

```text
bundle authorizedUnitRefundPaise == matching child reservation amountPaise
sum(all selected child reservation amountPaise) == operation.authorizedAmountPaise
operation.authorizedAmountPaise == frozen refundAttempt.amountPaise
account reserved delta == sum(child remainingExposurePaise)
```

The operation-level allocation manifest stores one entry per unit, ordered by `(orderItemId, unitIndex)`. Child-set count means physical-unit count. `childReservationSetHash` binds each ordinal, bundle ID, component-set/source hashes, guard, generation, reservation, amount, and currency. The existing `child_set` strict validator remains; legacy `legacy_single_hold` has zero children and no bundle/allocation/generation. An order-level shipping source is not itself a child and cannot be counted again after its shares have been distributed.

#### A.5 Worked arithmetic examples (test fixtures only)

The figures below are invented arithmetic fixtures, not Casaio prices, shipping rates, tax rates, or approved accounting rules. The tax split is deliberately treated as an already-approved hypothetical test input solely to demonstrate that tax is a subset of product-paid value. Production allocation remains blocked until the required approvals and evidence exist.

**Three-unit order and proportional coupon:** three physical units have original merchandise values of 10,000, 5,000, and 5,000 paise (total 20,000). An order coupon is 1,001 paise. Exact proportional shares are 500.5, 250.25, 250.25. Floors total 1,000; the final paise goes to the first unit because its fractional remainder `.50` is largest. Allocations are therefore 501, 250, 250; they sum to 1,001. Product paid after discount is 9,499, 4,750, 4,750; sum 18,999, exactly `20,000 - 1,001`.

Assume, for arithmetic testing only, an already-approved tax breakdown of 200, 100, and 100 paise within those respective product-paid figures. The residual product components are 9,299, 4,650, and 4,650; adding the breakdown back gives 9,499, 4,750, and 4,750. The tax breakdown contributes zero additional paise, so it is not double counted.

Suppose the customer-paid shipping total is 301 paise and actual parcel costs used as weights are 200, 100, and 100 paise (total actual cost 400). Exact customer-charge shares are 150.5, 75.25, and 75.25. Floors total 300; the remaining paise goes to the first parcel (largest remainder `.50`), giving 151, 75, 75 and exactly reconciling to 301. This fixture assumes one unit per parcel; any multi-unit parcel needs the owner-approved within-parcel distribution rule before use.

**Partial return of unit 2:** for a verified wrong/defective return, the fixture includes unit 2's 4,750 product-paid amount plus its eligible 75 paise outbound-shipping share, for a child reservation and operation amount of 4,825 paise (tax is already inside 4,750). A change-of-mind return in the same fixture includes 4,750 and zero outbound shipping. For full pre-dispatch cancellation, all three unit bundle amounts total `9,499 + 4,750 + 4,750 + 151 + 75 + 75 = 19,300` paise, matching merchandise after coupon (18,999) plus customer-paid shipping (301). No reverse-shipping deduction or other component is included in these examples. A production amount cannot be produced from these examples without approved policy revisions and order-specific evidence.

#### A.6 Transaction/write-budget effect

The chosen representation stores the fixed, bounded component map inline in each unit bundle. It therefore does not add one Firestore write per component: the existing planning estimate remains `12 + 6N` writes for `N` physical-unit children, and the 60-unit value remains a planning ceiling only, not a validated cap. This assumes no arbitrary component subcollection; any approved-other expansion, separate operation-adjustment documents, event fan-out, or new source document increases fixed/per-unit writes and reads and must be included in recalculation. The larger unit bundle increases serialized document/request bytes. Before any implementation, emulator tests with the pinned SDK must measure worst-case reads, writes, serialized transaction request size, per-document size, retry behavior, and all provider/reconciliation/audit writes. Until measured, no cap is validated and all operations above the final tested bound fail closed atomically.

### B. Authoritative failed/processed reconciliation

#### B.1 Normative separation of fact, workflow, and capacity

`refundFinancialEvents` are append-only facts/decisions; `providerRefunds` and `refundOperations` are validated projections. A webhook receipt, effect marker, processing outcome, admin label, or local attempt status does not by itself prove posting. Only authenticated provider evidence or an authorized provider fetch, bound to the exact payment/refund/order and valid integer paise/currency, may establish provider refund status. Full refund-history pagination is required before releasing ambiguous exposure or resolving a conflict.

For each provider refund ID, store at most one cumulative processed amount posting. A separate verified observation with a different event ID does not post again. Account `processedAmountPaise` is the sum of unique verified processed provider refunds less only a separately evidenced provider financial reversal if Razorpay confirms such a reversal contract; until that capability and accounting model are confirmed, no reversal offsets processed totals. The account's `reservedAmountPaise` is the sum of remaining possible exposure, not the immutable original request amounts. New v2 reservations track `remainingExposurePaise` transactionally; the immutable `amountPaise` remains the originally authorized child amount. A processed refund's verified amount moves into processed exactly once, and the same amount is removed from its active reserved exposure in the same transaction. No amount is both reserved and processed.

Operation workflow `state` and provider fact `providerOutcome` are separate. A contradictory processed fact may therefore be stored as `providerOutcome='processed'` while the operation stays `state='reconciliation_required'` and `reconciliationState='open'`. The customer-safe projection must reflect the latest verified provider financial fact accurately (for example, payment/refund processed) while communicating that Casaio is reviewing a discrepancy when appropriate. The admin projection shows both immutable observations, exact variance, account block, and evidence links. Never present an older failed observation as the final current status after a verified processed fact.

#### B.2 Transition matrix

| Incoming/evidence case | Provider financial fact | Operation/reservation/account result | Append-only records | Customer/admin view | Compensation rule |
|---|---|---|---|---|---|
| `failed` observed, then independently verified `processed` for the same refund ID | Actual provider refund is processed for the verified amount. Preserve the earlier failure and any previously committed release as historical facts. | Post the unique processed amount once. If its reservation remains active, reduce that reservation's `remainingExposurePaise` by the exposure resolved by this exact terminal refund in the same transaction; do not also keep that resolved amount reserved. Keep operation `reconciliation_required`/open due to contradiction. If the earlier reservation was released, do not recreate a reservation merely to hide the late fact. Freeze account and recompute actual processed + all other live exposures; set overage if above capture. | Preserve original failure/release events; append signed/fetched processed observation, `refund_processed_verified`, `late_processed_after_failed`, and reconciliation/block event, keyed to exact refund/event identities. | Customer sees the verified processed outcome, with support/review wording if amount/account discrepancy affects the case. Admin sees failure then processed timeline and exact balance impact. | No negative/compensating financial entry. A verified provider reversal, if supported, is a separate fact requiring separate confirmation and design.
| A failure event arrives after a processed event | Existing processed fact remains; failure is contradictory evidence, not a reversal. | No decrement of `processedAmountPaise`, no reservation reactivation, no release. Set account frozen/reconciliation required and operation reconciliation open. Fetch current refund/payment and complete history outside the transaction; stay blocked on uncertainty. | Append failure observation and `provider_status_conflict`; do not overwrite processed event/projection history. | Customer remains shown provider-verified processed; admin sees conflict and reconciliation status. | None unless provider independently verifies an actual financial reversal; a failure event alone cannot compensate.
| `processed` arrives after local timeout/unknown outcome | Exact refund provider entity, if authenticated and fully associated, establishes processed amount. | Atomically move matching `remainingExposurePaise` out of reserved and actual amount into processed once; operation becomes processed if exact expected amount and all identities agree. If amount/status/identity differs, post the verified actual once, keep operation reconciliation-required, and freeze. Unknown is never released before this transaction. | Append provider observation and processed event; duplicate delivery has no second balance effect. | Customer sees processed only after verified evidence; admin can distinguish resolved vs mismatch. | No compensation; same-ID retry is not issued.
| Duplicate identical events or concurrent duplicate/conflicting events | Same refund ID, same provider status/amount/currency and same associations is one provider fact. Conflicting status/amount is conflicting evidence, not a second refund. | Serialize on account and deterministic provider-refund identity. Exact duplicate is idempotent/no balance delta. A conflicting observation freezes account; no failed event can release a processed amount and no processed event is discarded. Reconcile provider current state and full history outside transaction, then use fenced transaction. | Append unique event observation(s); one financial posting per refund ID; append conflict/reconciliation event on mismatch. | Customer projection remains based on strongest currently verified fact; admin sees all observations and dedupe result. | None from duplicate/conflict processing.
| Provider-verified processed amount exceeds the immutable operation/attempt amount | Provider fact is the actual processed amount; do not truncate it to authorized amount. Validate payment, refund, order, currency and trusted source. | Post actual amount once; remove the matched reservation's resolved exposure once. Mark operation reconciliation-required and account `invariantStatus='amount_mismatch'`, submissions blocked. If processed + other live exposure exceeds capture, also set `provider_over_refund` and exact excess. Keep unit claims blocked; do not allocate unexplained excess to units. | Append actual processed posting, `provider_amount_mismatch`, reconciliation block, and verified evidence refs. | Customer sees actual verified refund status/amount if safely customer-facing; admin sees intended/actual delta and blocked account. | Never create an internal compensation to return totals to the intended amount. No provider reversal is assumed.
| Aggregate unique provider-confirmed processed refunds plus remaining exposures exceed captured amount | Each independently verified refund remains real provider money movement; the excess is an actual/possible provider over-refund. | Preserve `processedAmountPaise` as the sum of unique verified IDs and `reservedAmountPaise` as unresolved exposure. Set `invariantStatus='provider_over_refund'`, `overRefundPaise=max(0, processed+reserved-captured)`, block all submissions, and effective available capacity to zero. Do not release another operation solely to make the healthy invariant hold. | Append each unique refund event once and an account-breach/reconciliation event with the calculation/evidence. | Customer statuses reflect their own verified refunds. Admin sees total, exposure vs processed split, exact excess, and manual escalation. | No compensating entry or fabricated provider action. Only a separately verified provider reversal could be recorded as a distinct fact after Razorpay/accountant confirmation.
| Refund amount is lower than its frozen attempt amount, or provider history is incomplete/contradictory | Provider's verified entity amount is a fact; it does not prove the unexplained portion was never submitted under another ID. | Post the unique actual processed amount. Keep unresolved remaining possible exposure reserved or the account blocked until complete provider history establishes terminal outcomes. Do not free the difference from one webhook or partial page. Once complete reconciliation proves no residual/pending refund exists, release only the evidenced residual in a separate transaction. | Append actual amount, mismatch/incomplete-history observation and later evidence-backed resolution; preserve original attempt. | Customer sees only verified amount/status and a clear review message; admin sees residual exposure and missing evidence. | No compensating event. Any internal projection correction is a separately audited correction with provider evidence and cannot reduce the actual provider processed total.

For an amount mismatch below the frozen operation total, reduce `remainingExposurePaise` by the actual processed amount in deterministic child-ordinal order solely to keep the payment-cap reservation projection arithmetically consistent. This is not a statement that those particular units received the refund: all child generations and unit bundle workflows remain locked in reconciliation. Retain any remaining exposure until complete provider history proves no further refund/pending outcome exists; release that residual only in a separate evidence-backed transaction. For an amount above the operation total, consume the operation's entire remaining exposure and record the excess as a payment-level processed variance; do not fabricate a unit/component allocation. If the original reservation was already released, do not recreate it: add the verified processed amount once and freeze/recompute the account against every other live exposure.

#### B.2.1 Numeric examples (integer paise)

- **No aggregate overage:** capture `10,000`; refund A `4,000` was failed and released; refund B has `6,000` still reserved. A later authenticated, independently verified processed entity for A adds `4,000` to processed exactly once. The result is processed `4,000` + reserved `6,000` = `10,000`; freeze because of the contradictory A history, preserve B's exposure, and make no capacity available while reconciliation is open.
- **Provider-proven overage exposure:** capture `10,000`; A `4,000` was failed/released; B has `7,000` reserved. Later A is verified processed. Preserve A's failure/release events, add processed `4,000`, retain B's `7,000`, record `overRefundPaise=1,000`, block all submissions, and do not release B to repair the equation.
- **Processed amount above intent:** capture `10,000`; one operation intended `4,000` and held `4,000`; authenticated provider evidence confirms its refund ID processed `4,500`. Remove the operation's remaining exposure `4,000`, add the actual `4,500` once, set `amount_mismatch` and block. No unit receives a fabricated extra `500`; effective available is zero until reviewed. If other exposures make the aggregate exceed capture, also record that exact excess.
- **Processed amount below intent:** capture `10,000`; operation intended `4,000`; provider confirms `3,500` processed. Add `3,500` once and retain `500` as unresolved exposure, with all unit claims locked. Only complete provider history proving no residual/pending refund may release the `500` later. A partial page or webhook alone cannot release it.
- **Aggregate processed over capture:** capture `10,000`; unique verified refund IDs total `7,000` and `4,000`. Preserve processed total `11,000`, set `overRefundPaise=1,000`, block, and expose zero effective availability. Do not cap processed at `10,000` or append an internal offset.

#### B.3 Transaction and correction rules

Provider API calls and full refund-list pagination occur outside retryable Firestore transactions. Persist authenticated webhook observations durably first. A transaction that records a processed refund reads the canonical capture, account, exact operation/attempt, full deterministic child set, reservations, provider-refund identity, and deterministic financial event. It validates all identities and fencing, deduplicates by provider refund ID, updates processed total and only the resolved `remainingExposurePaise` atomically, updates operation/providerOutcome, and appends immutable events. Any amount/status contradiction sets the account block in the same commit as its evidence; no partial child set is processed.

When a terminal failure is eligible for release, require current authenticated provider evidence plus complete paginated history and no other pending/unknown exposure. Release the exact remaining exposure once, preserving the immutable original request, failure observation, and release evidence. A later processed observation is not rejected because a release exists: it is appended as a new verified fact, posted once, and triggers the contradiction path above. It must never mutate or delete prior release events.

"Compensation" is not a generic way to undo a verified provider refund. An internal accounting correction is allowed only to correct a demonstrably erroneous local projection/event application, with original provider facts retained, a separate authenticated-actor/server-time/reason/evidence audit event, and the account blocked during correction. Such a correction is exceptional and remains disabled until separately authorized under a defined procedure; no independent reviewer is designated. It cannot reduce the provider's verified gross processed total or assert that funds were returned. A provider-confirmed financial reversal requires a distinct Razorpay-authenticated event/fetch semantics and a separately approved accounting design; public/account-specific support for that behavior is unverified and no reversal operation is assumed.

### C. Unresolved choices and implementation gate

The bundle shape resolves allocation cardinality, but not business/tax inputs. Owner confirmation remains required for the exact shipping distribution inside a multi-unit parcel, the within-operation allocation of disclosed reverse-shipping deductions, item-specific coupon handling, post-dispatch cancellation and “other” reasons. Accountant approval remains required for tax-inclusive/exclusive representation, tax/credit-note split, discount effect on taxable base, shipping tax, and refund accounting. Razorpay Dashboard/Support confirmation remains required for amount/status correction semantics, terminal failure evidence, idempotency scope, partial/sequential refunds, refund history completeness and any true provider reversal.

Phase 5.3.5.5.9 below resolves these design questions normatively. Its resolutions are conditional protocols, not evidence that required infrastructure, staffing, Razorpay behavior, legacy records, or transaction limits have been verified. If any stated prerequisite is absent, the affected operation fails closed; no implementation or release may infer the missing condition.

### D. Required isolated validation before implementation

In addition to the existing §15 suite, use the chosen pinned Admin SDK and an isolated Firebase Emulator with fake provider evidence to test:

1. Bundle validation: one unit bundle with multiple components; reject missing/extra/duplicate component keys, source mismatch, wrong order/item/unit, wrong component hash, negative/unsafe paise, tax double-count, coupon total mismatch, shipping source/shares mismatch, unapproved `approvedOther`, and deductions exceeding base.
2. Rounding: proportional coupon largest-remainder examples including equal remainders/tie ordering, zero values, item-targeted coupons, multi-unit quantities, sums and overflow. Verify shipping weighted largest remainder independently and exact reconciliation to paid shipping total.
3. Unit cardinality: exactly one manifest entry/guard/generation/reservation per physical unit regardless of component count; duplicate component does not add a child; selected-unit subset sums exactly; full cancellation includes every required unit and approved order-level amount exactly once.
4. Atomicity: child reservation amount equals bundle amount and component arithmetic; injected failure at each document write leaves no partial bundle/claim/account updates; processing/release updates the entire child set or none.
5. Provider transitions: failed->processed before and after release, processed->failed, timeout->processed, concurrent conflicting events, exact duplicates under same/different event IDs, provider amount below/equal/above attempt, two refunds aggregate > capture, pending exposure crossing capture, incomplete pages, and verified reversal evidence absent/present only in fixtures.
6. Accounting properties: each unique provider refund contributes once; no amount simultaneously contributes to reserved and processed; actual processed totals never decrease; overage is preserved and effective availability remains zero; residual reservations release only after complete evidence.
7. Legacy isolation: `legacy_single_hold` never creates bundles/generations/children; migration import is idempotent and original source remains unchanged.
8. Security: browser denial and server authorization remain independently tested; finance/admin action capability follows the separately approved role matrix.
9. Cap/size: worst-case bundle size, fixed component map, adjustments, event writes, maximum number of entries and transaction request bytes, actual reads/writes, retry/contention and limit failure. The provisional 60 units/`12 + 6N` is not a tested or production cap.

No application, emulator, provider, or production validation is implied by this documentation change.

## Design Review Remediation - Phase 5.3.5.5.9

This section is normative over conflicting earlier proposal language in this specification. It resolves the Phase 5.3.5.5.8 findings without representing unverified infrastructure, provider guarantees, owner/accountant decisions, or production evidence as available. “Defined” means the design has a fail-closed protocol; it does not mean implementation or release is authorized. Earlier reports remain historical evidence.

### A. Finding-to-resolution matrix

| Phase 5.5.8 finding | Resolution in this section | Status / safe interim behavior |
|---|---|---|
| Critical: no durable old/new cancellation fence or rollback protocol | §B defines a monotonic cutover epoch and a provider-submission isolation boundary. A Firestore epoch alone cannot fence an old binary that does not check it. Use a sole refund broker/credential boundary, or retire and cryptographically disable all legacy submitters before ledger submission. Rollback is forward-only with refund submission disabled. | Protocol defined; enforcement infrastructure and credential topology are unverified prerequisites. Until proven, no new provider refund submission. |
| High: refund identity omitted merchant/environment/payment scope | §C defines canonical versioned full identity tuple and deterministic ID; persist/recheck all tuple fields. | Schema defined; merchant namespace and Razorpay ID-scope behavior require account confirmation. |
| High: provider-submitted terminal-failure retry and attempt cardinality undefined | §D fixes one logical attempt per operation; only same-body/key transport replay within confirmed idempotency period, otherwise reconcile. A separately authorized retry is a new operation/generation/key after evidence-backed terminal release; never automatic. | Safe default is hold/manual review; retry remains disabled unless account/method-specific terminality and idempotency are confirmed. |
| High: legacy amount fields lacked state-specific meaning | §E separates source request, maximum exposure, and verified processed amounts. It defines strict mappings and one balance effect. Unknown/unattributed records freeze payment or environment gate; no inferred amount. | Mapping protocol defined; actual migration needs authorized census/provider history and review. |
| High: finance authorization lacked an action-level capability matrix | Section F records the sole merchant/user approver for routine refunds and financial reconciliation, with denied-by-default server capabilities and explicit audit requirements. | Authority is confirmed, but no capability model or workflow is implemented. Exceptional actions and production release remain separately gated. Generic admin has no finance authority. |
| High: Dashboard/manual refunds can race ledger serialization | §B.6 and §I require external operating controls or a provider-side serialization mechanism; pre-submit reconciliation is explicitly insufficient. | Manual refund access and provider-side controls unverified. No automated submission until the race is operationally prevented or accepted by a separately approved control. |
| Medium: 60-unit / `12 + 6N` estimate not transition-specific or measured | §G enumerates read/write boundaries and §H defines measurement gates. 60 and `12 + 6N` remain planning estimates only; no cap is validated. | Must measure pinned implementation in isolated emulator. Reduce cap or redesign if any critical transition cannot be atomic. |
| Low: older proposal wording / 200-unit estimate | Normative cap wording remains 60 physical units and `12 + 6N`, explicitly unverified; old 200-unit wording in the 5.5.2 report is historical only. | Consolidated specification governs. |

### B. Cutover, fencing, interruption, and rollback

#### B.1 Authorities and durable fence

Before cutover, the only existing refund submitter is the legacy cancellation path, including `processOnlineCancellation` in `src/lib/orders/cancellation-refund.ts`; the customer and admin cancellation routes reach it. It calls Razorpay outside Firestore serialization. The proposed ledger does not exist in the current source. After cutover, only the shared-ledger authorization path may submit refunds. Old order attempts remain immutable provenance and are never an alternate authority.

Define a server-only `refundControl/{merchantAccountNamespace}` singleton with `schemaVersion`, `environment`, monotonically increasing `fenceEpoch`, `mode` (`legacy_open`, `quiescing`, `ledger_only`, `submissions_disabled`), `updatedAt`, and append-only control events. Epoch never decreases. No browser read/write is allowed. New ledger reservation/submission transactions read this exact control document, require `mode='ledger_only'`, and bind the current epoch to the operation and attempt. The final submission-intent transaction rereads and checks the epoch/mode; an epoch change fences stale workers. A request carrying an old epoch fails without calling the provider. This document protects compatible code only.

**Hard limitation:** a deployed legacy binary that does not read this control document is not fenced by Firestore. Therefore a database flag alone is not a valid cutover. Before `ledger_only`, all legacy submitters must be unable to authenticate a refund request. Acceptable enforcement is either (a) one refund submission broker as the sole holder of refund-capable credentials, with every app version lacking direct refund capability and the broker checking the control epoch, or (b) a verified credential/network isolation and rotation procedure that makes every old deployment's refund credentials unusable while distributing valid refund capability only to the new broker/path. If Razorpay does not support a separate refund-scoped credential and shared credentials are also needed by legacy checkout, use a broker that owns the credentials and route all relevant Razorpay server calls through it, or keep refunds disabled. Merely retiring a Vercel alias, setting an environment variable, or deploying a feature flag is insufficient unless old immutable deployments and delayed callers are demonstrated unable to submit.

The owner/operations team must document which concrete enforcement option exists, credential holders, endpoint/network boundary, old deployment retirement, and a negative test proving a legacy build cannot submit after the fence. No such infrastructure fact is confirmed here.

#### B.2 Monotonic cutover sequence

1. **Inventory and stop admission:** set control to `quiescing` at epoch `e+1`; compatible legacy entry points reject newly admitted cancellation-refund submissions. Stop job queues/retries and block new customer/admin actions. Drain requests already past authorization; record request IDs and wait for completion or reconcile them as unknown.
2. **Census legacy exposure:** read-only enumerate all nested refund attempts and webhook review evidence for the affected account. For each, classify no-submit, submitted/pending, unknown, terminal failure, or processed with source references. Reconcile every submitted/unknown attempt against exact refund detail and complete provider history. Preserve source docs. Any unquantified or conflicting case blocks that payment; any unattributable account-wide case blocks the environment migration gate.
3. **Fence old writers:** revoke/rotate or isolate the legacy refund capability as required by §B.1, retire old runtime/job deployments and credentials, and verify no old code path can reach provider refund submission. This is a hard gate; do not proceed based only on absence of recent traffic.
4. **Install ledger and import:** deploy compatible data model and server authorization with provider submission still disabled. Run only an explicitly approved, read-only census and dry run first. Import independently verified captures/refunds and one legacy hold per validated source attempt. Verify every old pending/unknown attempt is represented once or its payment is blocked. No live data migration is authorized by this document.
5. **Enable ledger-only:** after the new path's tests and account/owner gates pass, set `ledger_only` at epoch `e+2`. Every new submission intent binds that epoch. The broker/provider boundary rejects requests without current epoch, authorized operation, and exact attempt identity.
6. **Interruption:** if any deployment, import, or verification step stops, set `submissions_disabled` at a higher epoch. Do not restore `legacy_open`. Preserve completed records and source evidence; resume forward by reconciling every attempt and continuing idempotently. Partially imported records are handled via deterministic migration identities; never delete/import twice to “clean up.”

#### B.3 Rollback is forward-only

After the first ledger submission intent or ledger import, the cutover epoch is irreversible. Rolling application code back must not roll back the control record, account/operation/attempt records, provider observations, or credential fence. A rollback build is allowed only in read-only/customer-support mode with refund submission denied. To restore service, deploy a forward-compatible ledger build or broker; if that cannot be done, keep submissions disabled and reconcile manually. Do not set mode back to `legacy_open`, lower the epoch, restore old credentials, or reactivate a legacy refund route. Delayed jobs, webhook deliveries, stale app instances, and retries either enter the current fenced ledger path or persist evidence for later reconciliation; none may invoke the legacy submitter.

An irreversible provider credential revocation is not by itself enough if the old build can receive the new credential through shared environment configuration. Credential distribution must be isolated so no old deployment or delayed process can obtain it. If this cannot be proven, the old/new coexistence risk is unresolved and cutover is blocked.

### C. Canonical provider identity and exactly-once posting

Canonical provider refund tuple:

```text
["casaio-provider-refund-v2", "razorpay", merchantAccountNamespace,
  environment, paymentId, refundId]
```

`merchantAccountNamespace` is a stable, non-secret, server-configured identifier for one Casaio merchant account; `environment` is exactly `test` or `live`; `paymentId` is the verified captured payment ID; `refundId` is Razorpay's refund ID. Encode the fixed-length tuple as canonical UTF-8 JSON (fixed field order, canonical string encoding, no optional/null fields) and use lowercase hex SHA-256 as the Firestore document ID. The document stores the complete tuple and rejects any existing key whose fields do not match exactly. Never key only on `refundId`, API key, event ID, or order ID. Do not assume Razorpay refund IDs are globally unique; account/environment/payment scoping is deliberately conservative pending written account confirmation.

Canonical payment scope follows the analogous tuple `["casaio-captured-payment-v1","razorpay",merchantAccountNamespace,environment,paymentId]`; `paymentScopeKey` is its canonical UTF-8 JSON SHA-256. The capture's `paymentId` remains a field, not the Firestore document ID. Both `capturedPayments/{paymentScopeKey}` and `refundAccounts/{paymentScopeKey}` persist and verify the full tuple. Every operation, attempt, reservation, provider refund, and financial event binds `paymentScopeKey` plus `paymentId`, `merchantAccountNamespace`, and `environment`; any disagreement quarantines the event/account without a balance update.

Webhook delivery identity is distinct: `["casaio-webhook-event-v1","razorpay",merchantAccountNamespace,environment,providerEventId]`. It deduplicates one delivery event only. Multiple signed events for one refund converge on one provider-refund document; only an exact unique provider refund identity may post its verified cumulative processed amount once. Amount/currency/status observations remain immutable append-only evidence. Conflicting associations for a reused refund ID freeze all affected scopes and require manual account/provider review; never merge or overwrite.

### D. Attempt cardinality, retry, and terminality

Each `refundOperation` has at most one active attempt. Each `refundAttempts/{attemptId}` is immutable in payment scope, operation, aggregate amount, currency, canonical child set, provider idempotency key, and exact request-body hash. Attempt observations are append-only. New cancellation and return operations always use `child_set`; no legacy adapter can submit.

| State/evidence | Allowed action | Reservation / generation behavior |
|---|---|---|
| Intent drafted; no submission-intent event committed | Validate authorization and fence. Create the durable attempt and submission intent in one transaction before network I/O. | All child holds remain reserved. |
| Proven pre-dispatch failure (transport instrumentation establishes no request bytes could have reached Razorpay; durable attempt has no provider dispatch) | Reattempt the exact same frozen request using the same attempt and same key; record a new append-only invocation observation. If proof is unavailable, classify unknown. | Keep same hold/generation; no new operation/key. |
| Dispatch started, response accepted/pending, timeout, connection reset, process crash, response-write failure | Reconcile same attempt/refund identity. Replay only identical body/key while Razorpay confirms idempotency is valid and in-window. Never mint a key because the response was lost. | Keep all holds; mark unknown/reconciliation required. No reclaim. |
| Provider rejection before acceptance, with exact authenticated response | Record rejection; do not release merely from an HTTP error. Reconcile provider refund detail and complete history. | Hold remains until evidence-backed terminal release transaction. |
| Submitted refund reports `failed` | Treat as an observation, not terminal proof. Obtain provider-supported finality evidence, exact refund association, and complete paginated refund history; any release requires separate explicit action-scoped authorization by the sole approver under an approved procedure. | No release/retry while uncertain; retain holds. The procedure is not yet authorized. |
| Verified terminal no-refund outcome | Only after account/method-specific provider confirmation and complete history show no processed, pending, or duplicate refund, a separately authorized action-scoped decision by the sole approver may authorize a fenced release transaction under a defined procedure. | Release all child reservations and old generation atomically, append release evidence, preserve generation forever. A future customer-authorized retry is a new operation, new generation, new attempt, and new key. This owner decision alone does not authorize release or retry. |
| Late `processed` after any failure/release | Preserve the actual verified processed fact and prior failure/release history. Post unique provider refund once, freeze account and calculate overage; do not compensate or recreate the old hold. | Never erase prior release, never make late event a duplicate merely due old workflow status. Block new claims until reviewed. |
| Unknown idempotency expiry or unsupported retry semantics | Do not resubmit. Keep manual reconciliation and any next action separately authorized by the sole approver under an approved procedure; no second attempt while unresolved. | Retain exposure / block payment until evidence-backed resolution. No independent reviewer or maker-checker process exists. |
| Duplicate or out-of-order webhook | Append/dedupe event evidence; re-read current provider entity/history, then transactionally apply strongest verified financial fact by provider refund identity. | Same refund never posts twice; failure cannot reverse a processed posting. |

No provider-submitted failed refund is automatically retried. A second provider submission is permitted only after the prior attempt is independently established terminal/no-funds, its entire child set is released atomically, and a new operation is explicitly authorized. If Razorpay cannot supply conclusive terminality for a method/account, the hold is not released automatically and the affected unit/payment remains manual-review blocked. Never reclaim after `processed`, `submission_started`, `unknown`, or `reconciliation_required` except through this separately approved evidence-backed resolution; a processed unit is permanently non-reclaimable.

Idempotency key and exact request hash are generated before submission, durably stored before network I/O, and never changed on replay. Reusing the key with a changed body is a hard conflict. The owner must confirm Razorpay's key scope, key retention/window, duplicate response semantics, and partial/sequential refund behavior for Casaio's account and methods. If the provider's idempotency window has expired, ambiguity requires reconciliation; it is never a reason to submit under a fresh key.

### E. State-specific legacy and external refund mapping

Legacy import is migration-only, `legacy_single_hold`, zero unit children, canonical empty child-set digest, exactly one deterministic `legacyReservationId`, no unit allocation/generation, and exactly one account balance effect. `authorizedAmountPaise` is forbidden in this mode. Preserve separate values:

- `sourceRequestAmountPaise`: provenance from a schema-valid frozen legacy request only; never a provider fact.
- `validatedExposureAmountPaise`: maximum amount that could still move, supported by durable intent plus exact request/payment/currency evidence; this amount alone may contribute once to `reservedAmountPaise` while unresolved.
- Verified processed amount: stored only on canonical `providerRefunds/{providerRefundKey}` and counted once in `processedAmountPaise`; the legacy operation references the provider-refund record but has no processed/authorized aggregate.
- `legacyReservationId.amountPaise` and `remainingExposurePaise`: for a reserved classification, exactly the independently validated exposure; for processed/released classification, zero remaining exposure. No child-sum equality applies.

| Legacy evidence class | Required evidence and ledger effect | Classification / action |
|---|---|---|
| Local attempt with durable proof never submitted | Immutable valid request identity plus durable proof no dispatch/submission intent; complete provider history shows no matching refund. Source amount retained as provenance; reserved and processed deltas both zero. | `released_no_refund`; import idempotently for provenance only. A local `failed` status alone is insufficient. |
| Submitted or submission-unknown attempt, exact request amount validated | Trusted capture matches payment/order/account/environment; frozen request and durable submission intent match payment/currency; exact amount is positive integer paise. Hold `validatedExposureAmountPaise` once; block new operation until resolved. | `reserved_pending` or `reserved_unknown`; one canonical hold. |
| Provider-identified pending refund | Authenticated provider record, exact refund/payment/capture/account/environment association and amount/currency, complete history consistent. Reserve actual remaining possible exposure once. | Pending provider exposure; no processed delta; block until terminal evidence. If amount/history conflicts, quarantine and block. |
| Provider-confirmed processed refund | Signed/refetched authoritative evidence, exact identity association, integer amount and INR, provider status processed, complete history. Add actual provider amount once; no remaining reservation contribution for that amount. | `processed`; operation references unique provider refund; request/provider amount difference is a discrepancy, not normalized away. |
| Failed observation after submission | Failed webhook/entity status alone is not terminal proof. | Keep exposure and account blocked; manual reconciliation. |
| Manual/Dashboard refund with exact capture association | Provider refund detail and complete history establish account/environment/payment, amount, currency, status. | Record one payment-level provider refund. If processed, count once; if pending, reserve or block. No invented local operation/unit allocation. Require later reviewed mapping. |
| Missing amount/currency, incomplete history, multiple conflicting attempts, unknown capture, COD/non-captured order, unmatched provider refund | No safe amount or association. Never use order total, `refundedAmountPaise`, status label, admin note, or webhook marker to infer. | No numeric ledger balance is initialized. Freeze affected account; if account cannot be identified, block environment migration/submission gate. Manual evidence review only. |

Read-only census precedes any dry run. The dry-run output includes deterministic source identity, classification, source references, validated evidence refs, proposed one-time balance effect, conflicts, and blocked reason; it performs zero writes and excludes raw payloads/secrets. Migration batches are bounded by measured limits and repeatable via deterministic `legacyImportId` plus create-only import marker. In one transaction, read source, trusted capture/account, evidence manifest, destination docs and marker; validate strict mode and all amount conditions; create one operation/hold (or provider mapping), marker and append-only event; change only one account component. Source record is never changed. Reconcile pre/post counts and paise totals per payment and provider history; any unexplained variance aborts that payment/environment batch. Rollback is forward-only: preserve imported records, fence submissions, and repair by separately reviewed events; never delete imports or re-enable old writer. No automatic production census or migration is authorized.

### F. Server authorization and finance approval

The owner has confirmed one designated merchant/user as the sole approver for routine refunds and financial reconciliation decisions. No independent finance approver and no maker-checker arrangement exist. This is a documented authority decision, not an implemented capability or permission to activate a provider path. Firestore Rules protect browser access but do not authorize Admin SDK routes. Every route/service must verify active user status, an explicit server-side finance capability, operation/payment ownership, the current fence, and immutable approval evidence. No client-provided role, actor, timestamp, or policy revision is authoritative. Every financial approval must record the authenticated actor, server UTC timestamp, reason, evidence reference/digest, scope/version, and an immutable audit event. Generic admin access never substitutes for finance authorization.

| Action | Customer | Support | Supplier | Ordinary admin | Sole finance approver | System/broker |
|---|---:|---:|---:|---:|---:|---:|
| Request a return/cancellation | Own case only | No financial approval | No | No implicit finance power | No | Validate only |
| Create proposed refund operation | Request only | No | No | No | Approve only if eligible and within confirmed routine policy | Validate/idempotency |
| Approve routine customer refund | No | No | No | No | Yes; approval is separate from provider submission | Enforce approval |
| Exceptional reconciliation, exception/other reason, or policy override | No | No | No | No | Requires separate explicit action-scoped authorization; this decision alone grants none | Fail closed until scope/evidence gates pass |
| Submit provider request | No | No | No | No | Does not submit directly; separate production authorization is required | Broker only after all current gates |
| Release reservation before dispatch | No | No | No | No | No automatic authority; separate evidence-backed release authorization required | Fail closed absent no-submit proof and approved procedure |
| Resolve post-submit terminal failure / authorize new generation | No | No | No | No | Separate explicit authorization and authoritative provider evidence required; remains blocked until procedure is approved | Fail closed unless all gates valid |
| Reconcile unknown / map external refund / unfreeze account | No | No | No | No | Separate explicit, evidence-backed authorization; ambiguous/conflicting/unallocated movement stays frozen | Apply only verified evidence; no authority inferred from routine approval |
| Import legacy / resolve over-refund / manual correction | No | No | No | No | Separate migration/correction authorization required; this decision grants none | Bounded audited transaction only after gates |
| Reopen completed case | Request support only | No | No | No | Separate case decision if it changes a financial outcome; never reverses provider facts | New linked case only |

Routine approval cannot self-authorize provider submission, release/reclaim, unfreezing, legacy import, over-refund correction, or production release. Those require a separate explicit action-scoped authorization, complete evidence, and any applicable accountant/provider approval; until a procedure and server-enforced capability exist, they remain disabled. There is no independent reviewer, so the design must not claim maker-checker protection. Accountant approval is required for unresolved tax/accounting treatments and cannot establish provider facts. Immutable audit records bind authenticated actor ID, server UTC time, capability/policy version, reason, evidence refs/digests, fence epoch, and the approved action. The sole-approver decision does not implement any of these controls.

### G. Transaction boundaries and failure guarantees

All provider HTTP requests/history pagination occur outside Firestore transactions. First persist signed webhook evidence or a submission intent; then fetch provider evidence; then transact using exact deterministic references, current fencing, version checks and a complete child set. Transaction callbacks have no external side effects. A Firestore failure after provider success leaves attempt unknown and holds intact for idempotent reconciliation.

| Transition | Exact read set | Atomic writes / preconditions | Idempotency, failure and recovery |
|---|---|---|---|
| 1. Capture canonicalization | Order/payment verification record, account scope control, deterministic capture/account/event refs | Create immutable capture and initial account only after trusted captured status, exact order/payment/amount/currency/account/environment match | Capture scope key. Conflict freezes; provider verification outside txn. No client status is accepted. |
| 2. New operation + full child reservation | Fence/control, capture, account, order cancellation guard, operation idempotency ref, manifest and all exact unit entries, unit guards/current generations, destination child/lifecycle/reservation refs, audit event refs | Validate policy, role approvals, sums, account capacity, full child set and tested cap; create all bundles/generations/lifecycles/reservations and op; update guards/order guard/account reserved and append events together | Deterministic operation/idempotency. Duplicate returns exact existing result; any missing/conflicting child aborts all. Never split child writes. |
| 3. Cancellation vs return for same units | Same account, order-wide cancellation guard, exact unit guards/generations and operation refs | One transaction wins shared guard/account; losing path writes nothing | Deterministic request identity; transaction contention rereads. No query-based uniqueness. |
| 4. Submission intent | Current fence epoch/mode, finance approval digest, account/capture, operation, attempt/idempotency, all child reservations/generations/guards | Create exact immutable attempt/body/key and append `submission_started` before network request; update projections/claim state atomically; reservation unchanged | Attempt ID and key unique per op. Stale epoch or approval rejects. Provider call strictly after commit. |
| 5. Provider response recording | Current attempt, operation, account, fence/attempt generation and deterministic invocation event | Append response observation and update projection if worker token current; do not alter identity/amount | Exact attempt idempotency. Stale worker cannot overwrite newer state; ambiguous write failure becomes reconciliation. |
| 6. Unknown outcome | Attempt/op/account/full child set/guards/generations and event refs | Mark unknown/reconciliation-required, preserve every remaining exposure and fence identities | Repeated reconciliation is idempotent. Timeout/crash never releases. |
| 7. Processed webhook | Durable authenticated inbox receipt/event, capture/account, provider-refund key and tuple, exact attempt/op, all children/guards/generations, existing posting/event refs | Verify trusted provider fact and full set; post one unique processed fact, subtract resolved exposure and add actual processed amount, update all children/op/account, append events in one transaction | Refund identity, not webhook event ID, prevents double post. Duplicate does zero delta; conflict freezes and preserves evidence. |
| 8. Verified terminal failure/release | Provider current refund + complete history fetched outside txn; then control/fence, capture/account, attempt/op, every child/guard/gen/reservation/lifecycle, approvals and release event refs | Only exact evidence-supported terminal no-funds state plus a separately authorized, action-scoped release under an approved procedure; atomically release all children/account, preserve old generation and source events. No such procedure is currently authorized, so fail closed | One release identity. Any incomplete page/mismatch/late evidence retains or freezes. Post-submit terminality requires Razorpay confirmation. |
| 9. Late processed after prior failure | New trusted processed provider observation plus existing failure/release, account, unique provider-refund record and any remaining attempt/children | Append actual processed fact once; recompute aggregate; freeze on conflict/overage; never mutate old release or create a compensating entry | Same provider refund key; concurrency serializes at account. If previously released, no re-reserve; block and preserve actual provider money movement. |
| 10. Duplicate/conflicting webhook | Authenticated inbox receipt, existing provider-refund/event identities and complete target operation scope | Exact duplicate: observation only/no balance delta. Conflict: append conflict evidence and freeze; do not partially update children | Delivery ID dedupe plus refund identity posting dedupe. Out-of-order triggers provider reread. |
| 11. External refund mapping | Exact provider refund record, captured payment/account, complete provider history, mapping decision/approval refs, account and event | First record actual refund once; mapping is append-only and cannot increment processed balance again | Provider-refund key. No unit mapping without evidence. Concurrent map requests conflict on deterministic decision/account refs. |
| 12. Legacy hold import | Immutable legacy source, verified capture/account, evidence manifest, deterministic import marker and destination docs | Strict state-specific branch; create one hold or processed link, update one balance component once, marker/event; never mutate source | Deterministic source path hash. Repeated import no balance change. Any ambiguity blocks. |
| 13. Over-refund/account freeze | Account, all known unique provider refund facts/exposures, deterministic incident/event refs | Preserve actual processed facts; set blocked/overage projection atomically. Never free unrelated holds to repair arithmetic. | Unique refund identity and account serialization. Manual resolution cannot erase facts. |
| 14. Administrative recovery | Active actor/capability, separate action-scoped authorization where required, fence, inbox/refund identity, current provider evidence and exact transaction refs | Recovery action is a separate append-only decision, then same relevant financial transaction; read-only inspection cannot mutate | Recovery request ID plus evidence digest. Busy/interrupted invocations preserve completed per-receipt outcomes; retries cannot post twice. |

For every transition, all `N` child references required by the operation are direct deterministic reads; updates to all children and balance projection are all-or-none. No provider I/O is inside a transaction. If a required document/read/write/request-size bound is exceeded, validation occurs before writes and the operation fails closed. If the SDK cannot atomically commit the complete transition within verified limits, reduce the supported unit cap or redesign before implementation; do not shard a single financial hold across independently committable batches.

### H. Capacity: estimates and required measurements

The only planning estimate is **60 physical units and `12 + 6N` writes** (372 at `N=60`). It is explicitly unverified, is not a maximum supported quantity, and is not an implementation or Firestore limit. Actual transitions have different fixed and child write sets; the formula may be incomplete. No cap has been validated.

Before selecting a cap, implement disposable fixtures and measure each transition at increasing `N` using the exact pinned Firebase Admin SDK/runtime and isolated Firestore Emulator, including maximum realistic strings/components/events and all indexes. Record: document reads/writes; transaction serialized request bytes; largest individual document bytes; manifest/query/index behavior; transaction retries/aborts; contention and concurrent same-unit claims; SDK/Firestore limits; webhook + attempt + audit fan-out; operation/capture/account references; and recovery at every crash point. Verify no partial writes on cap failure and that the complete child set remains atomically processable/releasable. Determine actual limits from the selected SDK/emulator and current official Firebase documentation at implementation time; this design does not claim values. The accepted cap is the largest fully tested bound with safety margin, potentially below 60. Reject larger work before any write. If full atomicity cannot be demonstrated, redesign; never split one operation's financial transition across batches.

### I. External decisions and release gates

| Approver / evidence owner | Exact open question / evidence | Safest interim behavior | Implementation can proceed? | Production release blocked? |
|---|---|---|---|---|
| Merchant owner | Approve final cancellation/return scope, shipping/coupon rounding edge rules, exception policy, manual Dashboard refund prohibition/controls, emergency operation and actual finance staffing. | Block any operation whose refund amount or external-refund race is not approved; no automated submit. | Schema/test planning only; amount-affecting behavior blocked. | Yes. |
| Qualified Indian accountant/tax adviser | GST on cancellation/return, credit notes, partial refund/tax allocation, discount/tax base, shipping tax, refund accounting, supplier commission reversal/settlement entries. | Tax component blocked; do not calculate or label disputed tax treatment. | Non-tax plumbing can be developed behind a disabled gate if amount is not inferred. | Yes for affected refund products/production. |
| Razorpay/account representative | Written account/method-specific proof of merchant namespace, refund ID scope, partial/sequential refund support, idempotency key scope/retention/replay, terminal failure semantics, status finality, complete history/pagination and late status correction behavior. | Same frozen attempt only if confirmed safe; otherwise unknown holds indefinitely for manual reconciliation, no retry/release. | Core ledger model can be implemented with fake provider behind disabled submission; retry/release code remains blocked. | Yes for provider submission/retry. |
| Production owner/operations | Authorized read-only legacy census; exact account/key/environment mapping; actual external refunds, pending attempts, captures and reconciliation; no-manual-refund control. | Block affected payment; if unassociated, block environment submission gate. Never infer amounts. | Fixtures and dry-run tooling only. | Yes. |
| Security/platform owner | Demonstrate credential/refund-broker isolation, old deployment retirement, epoch enforcement, delayed job denial, rollback read-only behavior, and a negative legacy-build test. | `submissions_disabled`; never lower fence or restore legacy credentials. | Ledger data modeling/testing may proceed; any live-capable submit path is blocked. | Yes. |
| Sole finance approver / merchant owner | Sole approver for routine refunds and financial reconciliation is confirmed; no independent reviewer or maker-checker exists. Define and separately authorize exceptional reconciliation, unfreezing, legacy migration, and production release procedures; specify service/broker identity, emergency access, audit retention and revocation. | Record authenticated actor, server UTC timestamp, reason, evidence reference and immutable audit event for every approval. Generic admin has no finance permission. Exceptional actions remain disabled absent their own authorization and evidence. | Documentation only; no production capability. | Yes. |
| Implementation/release owner | Pin SDK/runtime; run isolated emulator capacity/concurrency/crash suite; record per-transition sizes and accepted cap; validate indexes/rules in nonproduction. | No cap and no operation accepted beyond proven test bound. | Required before enabling transaction flows; planning only until passed. | Yes. |

### J. Preserved invariants and final gates

This section does not change 5.5.3–5.5.7 invariants: one immutable allocation bundle per physical unit; bounded component entries inside the bundle; exactly one matching immutable unit generation and child reservation; aggregate child sum equals operation and provider attempt amount; aggregate attempt is not another hold; strict `child_set`/`legacy_single_hold` modes; legacy evidence never invents units; only schema-version-2 receipts enter ordinary v2 processing; webhook/effect markers are coordination/evidence references, never ledger postings; unknown outcomes retain all holds; no automatic retry after ambiguity; processed provider facts are append-only and late processed evidence is recorded without compensation.

**Implementation gate:** `CONDITIONAL PASS` for planning only. Before application implementation can be authorized, owner/accountant/provider decisions must be recorded; the sole-approver capability/audit model and cutover enforcement option must be approved, and exceptional-action procedures must be separately defined; canonical identity/schema tests must be written; complete transaction boundaries must be implemented against deterministic IDs; and isolated emulator measurement must establish the real cap. Any unknown production record stays blocked.

**Production release gate:** Separate approval after nonproduction implementation tests, security review, authorized legacy census and complete per-payment provider reconciliation, verified old-writer/credential fence, account-specific Razorpay evidence, operational no-manual-refund control or provider-side serialization, separate explicit production authorization (not implied by routine sole-approver authority), accountant approval, monitoring/recovery runbook, and a forward-only rollback exercise. No production facts or successful provider delivery are asserted. Until every applicable gate is evidenced, set submissions disabled.

This is a documentation/design resolution only. It is not implementation, migration, provider confirmation, production approval, or permission to enable a refund path.


### Finance-authority decision update

This owner decision supersedes earlier design assumptions that a second reviewer or maker-checker pair must be designated for routine refund approval. The confirmed model is one sole merchant/user approver for routine refunds and financial reconciliation; no independent approver exists. References to independent review in historical audit findings describe prior proposed safeguards, not an available Casaio role. Exceptional reconciliation, account unfreezing, legacy migration, and production release remain separately gated and unauthorized by this decision. Every future approval requires an authenticated actor, server UTC timestamp, reason, evidence reference, and immutable audit event. No workflow or operational control is implemented by this documentation update.
