# Casaio Phase 5.3.2 — Customer Returns Backend Foundation

**Scope:** Server-side return-request foundation only. No customer UI, refund submission, reverse pickup, inspection workflow, or inventory restocking is implemented.

## 1. Files changed

- `src/types/returns.ts`, `src/types/index.ts`
- `src/lib/returns/domain.ts`, `src/lib/returns/repository.ts`
- `src/app/api/orders/[orderId]/returns/route.ts`
- `src/app/api/returns/route.ts`, `src/app/api/returns/[returnId]/route.ts`
- `src/app/api/admin/returns/route.ts`, `src/app/api/admin/returns/[returnId]/route.ts`, `src/app/api/admin/returns/[returnId]/decision/route.ts`
- `src/app/api/delivery/tracking-webhook/route.ts`
- `src/lib/returns/domain.test.mjs`, `src/lib/returns/repository.test.mjs`, `src/lib/returns/routes.test.mjs`
- `src/lib/shipments/tracking-webhook-route.test.mjs`
- `firestore.rules`, `firestore.indexes.json`, `tests/firestore.rules.test.mjs`
- `docs/customer-returns-refunds-phase-5.3-design.md` (updated to remove the prior webhook-receipt-time recommendation)
- `docs/customer-returns-refunds-phase-5.3.2.md`

Existing unrelated working-tree changes were preserved. `.env.local` and `firestore-debug.log` were not modified.

## 2. Domain model and confirmed initial policy

Added versioned types for return cases, individual unit selections, delivery evidence, unit claims, and audit events. The internal identifier `phase-5.3.2-initial` is a technical policy/evaluation tag; it is not a published Terms revision or legal effective date.

Reasons are limited to `damaged`, `defective`, `wrong_item`, and `other`; `other` requires an explanation. A request is capped at 20 physical units. The request body selects stable order item IDs and zero-based unit indices. The server validates each index against the immutable order quantity. Items without stable IDs are not guessed or backfilled; the API returns a support-review response without creating a claim.

Return records preserve order, item, supplier, shipment, optional parcel, and item-price snapshots needed to identify the requested units. Item price is informational only; no refund amount is calculated. The record does not duplicate full shipping addresses or payment credentials.

## 3. Unit claims, idempotency, and transactions

`returnUnitClaims/{claimId}` uses a deterministic hash of order ID, stable item ID, and unit index. Each request has a deterministic case ID derived from customer, order, and an idempotency key. A separate fingerprint detects a key reused with different request content.

The customer submission transaction reads the order, idempotent case, matching shipment query, and every selected unit claim before writing. It then atomically creates the case, per-unit item snapshots, unit claims, and version-1 event. Active or consumed claims conflict; a released claim can be reassigned by a later request. Multi-unit requests are all-or-nothing. Transaction failure cannot leave a partial case or claim set. A repeat with the same key and same body returns the existing case; the same key with different content is a conflict.

Admin transitions use expected-version compare-and-set. Rejecting a case releases only claims still owned by that case, in the same transaction as the state update and audit event. Approved cases retain active claims; they cannot be claimed by another return case while later manual logistics and inspection work remains unimplemented.

## 4. Eligibility and timestamp limitations

The pure eligibility helper supports the confirmed intended 168-hour calculation only when supplied a timestamp explicitly marked `verified_provider_delivery_time`. The exact expiry instant is exclusive in the helper (`requestTime < deliveredAt + 168 hours`); this boundary should be confirmed by the policy owner before automatic eligibility is enabled.

The current webhook writes Casaio receipt time to `carrierConfirmedDeliveredAt`. Shiprocket’s delivery timestamp meaning and timezone remain unverified. Therefore the production request path never labels that value verified and does not automatically accept a return as eligible. A delivered item with identifiable order/shipment data is recorded in `evidence_review`; the customer receives a message that it is not approved and no refund was initiated. Missing/malformed/ambiguous evidence and unresolved corrections also require manual review. A clearly non-delivered shipment is rejected. Supplier-reported delivery and order-level `delivered` status are not used.

Every case records delivery-evidence outcome, reason, source, timestamp where available, and server evaluation time. Customer-supplied timestamps, eligibility flags, policy revisions, and amounts are ignored. Historical items without a stable item ID require support rather than an invented identity.

When an authenticated Shiprocket correction/reversal is applied, the tracking webhook finds linked nonterminal cases and transactionally moves them to `evidence_review`, marks matching evidence for manual review, and appends a system event. To keep this transaction within Firestore write limits, more than 200 linked cases causes the webhook to fail closed with HTTP 503 before writing the correction; this high-volume edge case needs operational monitoring/reconciliation.

## 5. State machine and audit events

Implemented states: `requested`, `under_review`, `approved`, `rejected`, `evidence_review`, and `closed`.

- Customer submission creates `requested` only if every selected unit is automatically eligible. Under current timestamp evidence, new cases instead enter `evidence_review`.
- Admin can move a requested case into review or reject it. An evidence-review case requires an evidence reference before moving to `under_review`; it can also be rejected.
- Admin can approve, reject, or move an under-review case back to evidence review. Every decision requires a reason and expected state version.
- Rejected cases may be closed. `approved` is terminal in this phase because return transit, receipt, inspection, and refund stages are out of scope. Approved cases retain unit claims.
- Every create/transition/correction appends a versioned event with actor UID/role, prior/next state and version, reason/evidence reference, and Firestore server timestamp. Direct clients cannot alter the audit history.

An admin approval records the return decision only. It does not imply receipt, inspection completion, refund eligibility, refund submission, cancellation, or inventory restock.

## 6. API routes

- `POST /api/orders/{orderId}/returns`: authenticated, current-policy-accepted customer; verifies order ownership; validates request and `Idempotency-Key`; evaluates eligibility server-side; creates case/items/claims/event transactionally. Manual evidence cases return HTTP 202. Missing stable legacy item identity returns a manual-support conflict without a case.
- `GET /api/returns`: current customer’s own cases, newest first.
- `GET /api/returns/{returnId}`: owner-scoped case, minimal selected-unit details, and customer-safe state history.
- `GET /api/admin/returns`: active-admin queue for open cases; supports a validated state filter and `state=all` for history.
- `GET /api/admin/returns/{returnId}`: active-admin case, item snapshots, and audit history.
- `POST /api/admin/returns/{returnId}/decision`: active-admin, state/version-checked transition with required reason and evidence reference when needed.

No supplier return access, customer UI, or refund endpoint was added.

## 7. Firestore security and indexes

`firestore.rules` explicitly denies direct reads and writes for return cases and nested records, as well as unit claims. This applies to customers, suppliers, and browser-authenticated admins; all reads/writes use server APIs. Those APIs independently use `requireServerUser` or `requireServerRole`, which checks active account and current policy acceptance. Customer case access is scoped by `customerId`; supplier routes do not expose return records.

Added composite indexes for customer case history (`customerId`, `createdAt`) and admin queues (`state`, `createdAt`). Tracking-correction lookup uses the `shipmentIds` array field.

## 8. Tests and validation

- Focused return-domain, repository, route-authorization, and Shiprocket tracking webhook tests: **28 passed, 0 failed**. These include deterministic in-memory transaction/concurrency coverage, unit uniqueness, duplicate idempotency, all-or-nothing writes, version conflicts, legacy IDs, owner scoping, admin/supplier denial, delivery timestamp boundary, and correction-to-evidence-review behavior.
- TypeScript: `tsc --noEmit --incremental false` — **passed**.
- Targeted ESLint: **passed, 0 warnings**.
- `firestore.indexes.json`: valid JSON.
- Firestore Rules tests were added, but the emulator did not start. Firebase CLI failed with `EPERM` reading the protected user-level `firebase-tools.json`. No permission workaround was attempted. The repository `firestore-debug.log` SHA-256 was unchanged by the isolated attempt. Rules behavior remains unverified in the emulator.
- No production build was run. No provider API calls, refunds, migrations, production writes, deployment, staging, or commits occurred.

## 9. Remaining risks and blockers

- **Automatic eligibility is intentionally disabled** until Shiprocket confirms its delivery timestamp semantics and timezone. All current delivered cases require manual review.
- The exact inclusive/exclusive 168-hour boundary needs owner confirmation.
- `evidence_review` cases need support/admin review; no UI exists yet. An approved case remains active and cannot progress in-app until the later manual logistics/inspection phase.
- Reverse pickup remains manual; Shiprocket reverse pickup and account capability are unverified.
- Partial refund allocation for order discounts, inclusive GST, and shipping is unresolved. No refund balance reservation or submission exists here.
- Historical orders without stable item IDs are blocked from automatic request creation.
- If more than 200 return cases reference one corrected shipment, the tracking webhook fails closed for manual reconciliation.
- Firestore Rules require a successful emulator run before treating client-denial behavior as validated.

## 10. Explicit scope boundary

This phase does **not** submit Razorpay refunds, calculate partial refund amounts, reserve refund balances, modify cancellation/payment state, create reverse shipments, deduct/restock inventory, or alter supplier earnings. Existing full-order cancellation/refund logic remains unchanged.
