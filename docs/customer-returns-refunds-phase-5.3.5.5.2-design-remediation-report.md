# Casaio Phase 5.3.5.5.2 — Shared Refund Ledger Design Remediation Report

## Result

The Phase 5.3.5.5.1 specification has been updated with a clearly marked **Design Review Remediation - Phase 5.3.5.5.2** section. The remediation addresses the independent review findings as a design proposal only. No application implementation, migration, production configuration, or provider action was performed.

**Recommendation:** **READY FOR ANOTHER INDEPENDENT DESIGN REVIEW.** This is not approval to implement, migrate, or enable refunds. Accounting, provider, production evidence, owner-policy, transaction-limit, and authorization gates remain open.

## Findings and resolutions

| Review finding | Resolution in updated specification | Remaining uncertainty / gate |
|---|---|---|
| Physical-unit uniqueness was not explicit enough | Defined `refundUnitClaims/{claimId}` with order/item/unit/payment/operation/allocation/reservation bindings, lifecycle states, timestamps and append-only transition references. IDs use a versioned canonical JSON tuple encoded as UTF-8 then SHA-256; stored tuple is revalidated. Exact document reads and a shared payment account transaction, not a query, enforce uniqueness. | Transaction write/read budget and maximum order-unit cap require emulator/load validation. Current proposal uses a provisional 200-unit cap and fails closed above it. |
| Claim lifecycle and cancellation-vs-return races | Specified first claim, exact duplicate, concurrent duplicate, full cancellation exclusivity, pre-submit rejection, post-submit rejection, unknown outcome and processed refund behavior. Claim/account/reservation transitions are atomic; after provider submission starts, rejection or timeout cannot release them. | Exact location and compatibility treatment of existing return claims and the order-level cancellation guard require implementation review. |
| External or unattributed Razorpay refunds | Added unique `providerRefunds/{providerRefundKey}` identity, strict provider/payment/capture/amount/currency/status validation, complete paginated-history requirement, idempotent posting, and append-only later mapping. A verified processed external refund consumes `processedAmountPaise` once even without a unit allocation; the account and unit allocation are blocked pending review. | Dashboard refunds occur outside Firestore serialization. Casaio needs an approved operational prohibition/freeze and reconciliation process before automated submissions. |
| Failed refund later reported processed | Added freeze-first recovery; preserves prior failure/release events; appends a separate contradiction/processed fact; reconciles complete provider history; recomputes from unique verified refund IDs; and explicitly represents overage. No compensating entry may conceal the actual provider total. | A real over-refund cannot be undone by ledger bookkeeping. Finance and Razorpay must confirm the external incident and recovery procedure. |
| Immutable allocation mixed with mutable state | Split immutable allocation manifests/entries from mutable unit claims, reservations, operation projections and attempts, plus create-only financial events. Pre-submit changes create a new linked version; after submission starts, amount/body/allocation are frozen. | Exact final document granularity and boundedness require implementation review. |
| Required transaction examples were missing | Added seven document-level examples: competing same-unit returns; cancellation/return race; different units competing for balance; duplicate processed webhook; unattributed external refund; provider timeout; and failed-then-processed contradiction. Each lists read/write behavior, invariant and outcome. | Firestore transaction behavior, contention, actual SDK retries, document limits and emulator behavior still need tests; none were run in this documentation phase. |
| Query, transaction retry, and write limits were underspecified | Clarified exact deterministic document refs as uniqueness controls, bounded reads, no provider side effects in retryable transaction callbacks, precomputed IDs, shared per-payment account serialization, and a provisional operation write budget. | A single account document may contend at scale. Do not shard without a separately proven atomic-cap design. |
| Financial invariants needed external-refund and contradiction cases | Added invariants for unit uniqueness, every verified processed provider refund consuming capacity exactly once, unattributed refund capacity use, unknown reservation retention, account blocking, append-only journal, immutable manifests, deterministic identity, and explicit provider-overage exception. | Provider account behavior, failure terminality, and historical data remain unverified. |

## Numerical contradiction examples

The specification now uses integer paise examples:

- Capture `10,000`; refund A `4,000` is verified failed/released; B reserves `6,000`; later A is verified processed. The account freezes and shows `4,000` processed plus `6,000` reserved, with no new availability.
- Capture `10,000`; A `4,000` is failed/released; B reserves/submits `7,000`; later A is verified processed. The account records a `1,000` paise exposure if B remains in flight, or a `1,000` paise actual over-refund if both processed. It preserves the original failure/release, blocks all new submissions, and does not cap or rewrite verified facts.

## Remaining blockers and uncertainties

1. Qualified Indian accountant/tax-adviser approval for GST, credit notes, partial refund tax allocation, and refund accounting.
2. Exact owner-approved discount rounding, shipping estimate-vs-actual reconciliation, reverse-freight evidence, and inspection/exception workflows.
3. Casaio Dashboard/Support verification of refund capability for enabled payment methods, sequential partial refunds, idempotency, terminal status semantics, account funding, and Dashboard refund visibility.
4. Separately authorized read-only production history inventory and complete provider reconciliation; no production records were inspected here.
5. Exact Firestore schema, order-level exclusivity guard, transaction unit cap, indexes, server-only roles/rules, migration/cutover, and rollback plan.
6. An operational rule for Dashboard/manual refunds, which cannot be serialized by Casaio's Firestore transaction.

The revised design does not promote any unresolved owner, accountant, provider, or production fact to confirmed status. It does not authorize a shared refund ledger implementation.

## Files changed

- Updated `docs/customer-returns-refunds-phase-5.3.5.5.1-shared-refund-ledger-readiness-specification.md`.
- Created `docs/customer-returns-refunds-phase-5.3.5.5.2-design-remediation-report.md`.

No application source, tests, Firestore rules/indexes, configuration, environment files, credentials, production data, or `firestore-debug.log` were changed. No Razorpay/Shiprocket calls, migration, scheduler, staging, deployment, commit, or push occurred.

## Validation

- Whitespace validation: performed on both documentation files; no trailing whitespace remains.
- Application tests/build/lint: not run because this was documentation-only.
- `firestore-debug.log`: preserved. SHA-256 before and after this work: `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`.
