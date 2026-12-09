# Phase 5.3.5.4.4.5 — Reconciliation Integrity Audit

**Audit type:** Local, read-only source and test review
**Verdict:** **HOLD** for shared refund-ledger integration
**Scope:** Current webhook inbox/effect reconciliation, recovery audit and operator review. No production records or provider endpoints were accessed.

## Executive summary

The current implementation has useful safeguards: signed receipts are immutable evidence; claims are transactionally fenced by generation; domain handlers check the current claim in their transactions; final inbox/effect-marker updates share a transaction; and refund/payment handlers contain replay protections. The focused local tests passed.

Two integrity gaps prevent treating the effect collection as ledger-ready evidence. First, claiming checks only an existing effect marker's `eventKey`, and finishing checks only `eventKey` plus a status. It does not verify that the marker's event ID, mode, event type, effect kind, idempotency key, or expected payment/order/refund identifiers agree with the signed receipt and deterministic expected effect. A mismatched marker can therefore be promoted to `reconciled` while retaining inconsistent expected identifiers. Second, the meaning of `duplicate` is handler-specific and includes equivalent/already-applied business state; it does not itself prove a separately journaled financial posting. `ignored` events are also marked as a reconciled effect. These markers are processing evidence, not a canonical financial ledger.

Recovery audit records are append-only in application logic and preserve invocation, considered-receipt, result and completion documents. However, an active claim is reported as a failed recovery result, and an exception after partial work can produce zero aggregate counts. The operator API exposes invocation aggregates but not the per-receipt result details. This weakens operational interpretation, although it does not by itself repeat a financial effect.

Historical version 1 receipts remain excluded from v2 automatic processing and are not rewritten. Their exact production inventory and financial meaning cannot be established from the repository; they require a separate read-only inventory and reconciliation procedure.

## Findings by severity

### High — Effect marker identity is not fully checked before reconciliation

`getExpectedEffect` derives a deterministic effect key from `eventKey` and expected effect metadata from the normalized receipt (`src/lib/payment/razorpay-webhook-inbox.ts:90-107`). During claim, an existing marker is rejected only when its `eventKey` differs (`:267-275`). During finalization, the worker fence is checked and the effect marker must exist, have the same `eventKey`, and have status `prepared` or `reconciled` (`:345-361`). Finalization then writes reconciliation metadata without validating the marker's existing `eventId`, `mode`, `eventType`, `kind`, `idempotencyKey`, or `expected` entity IDs (`:363-378`).

Because `transaction.update` does not replace the marker's `expected` map, a marker with the same event key but wrong expected payment/order/refund identifiers can be marked reconciled while retaining those wrong identifiers. Normal server creation writes a consistent marker, and browser access is denied by rules, but corrupted, partially migrated, or incorrectly written server-side data is not rejected at this boundary. This must fail closed before an effect marker can be consumed by a future ledger.

**Required fix before ledger use:** Recompute the expected marker from the immutable receipt inside claim/finalize transactions and compare every immutable identity field and normalized expected provider ID. On any mismatch, preserve the source evidence, mark/refer the event for manual review, and do not set the marker to reconciled. Add tests that corrupt each marker identity field independently and prove finalization cannot produce `applied`, `duplicate`, or a reconciled marker.

### High — `reconciled` is not a financial-posting proof

`finishRazorpayWebhookInboxEvent` considers `applied`, `duplicate`, and `ignored` reconciled (`src/lib/payment/razorpay-webhook-inbox.ts:355-377`). Consequently, the effect marker's `status: reconciled` means the inbox handler reached an accepted terminal outcome; it does not mean a monetary ledger entry was posted exactly once. `duplicate` is produced by business-state checks and is only as strong as each handler's matching conditions. `ignored` can be an informational or intentionally non-mutating event. The current implementation has no shared captured-payment balance, refund reservation, or immutable financial journal.

**Required boundary:** Do not let the shared refund ledger interpret the marker status or `duplicate` outcome alone as authorization to post. Require a typed, source-linked financial transition and verify amount, currency, payment association, and existing ledger balance transactionally.

### Medium — Competing active worker is recorded as a failed recovery result

`processInboxEvent` returns `{ outcome: 'processing', status: 503 }` when claim acquisition reports `busy` (`src/lib/payment/razorpay-webhook-processing.ts:637-642`). `recoverWebhookBatch` maps any 5xx result to category `failed` (`:681-686`) and records it as a per-receipt recovery result (`:687-693`). A concurrent recovery invocation can therefore record a failed result for a receipt that another worker still owns and may successfully complete. The receipt itself remains fenced and is not incorrectly finalized, but the audit classification is misleading.

**Recommended fix:** Give `busy` its own `skipped`/`still_processing` result category (or omit a terminal per-receipt result and record a safe busy observation). Keep actual handler exceptions and retryable reconciliation failures distinct from contention.

### Medium — Interrupted invocation aggregates can misstate partial progress

If a recovery operation throws after selecting receipts or recording some results, the route records an interrupted completion with `actualBatchCount: null` and all-zero counts (`src/app/api/admin/refund-webhook-review/recover/route.ts:44-50`). The per-receipt `receipts` and `results` children can reveal partial work, but the completion aggregate does not represent it. Treat the completion as interrupted and inspect children; do not rely on its zero totals as evidence that no receipts were processed.

**Recommended fix:** Derive interrupted counts from persisted child result records or explicitly mark aggregate counts unavailable rather than zero. Preserve the immutable start/completion model.

### Medium — Per-receipt recovery results are persisted but not exposed to operators

`webhook-recovery-audit.ts` writes create-only `receipts/{eventKey}` and `results/{eventKey}` records (`:39-74`). The admin API reads those subcollections but returns only `resultCount`, aggregate counts and invocation metadata (`src/app/api/admin/webhook-inbox/route.ts:81-103`). An operator cannot use the UI/API to see which receipt was considered, its previous state, result category, or safe error code. The report's assertion that a missing result is distinguishable from the operator view is not supported by this response projection; the UI sees only a count.

**Recommended fix:** Add an authenticated, bounded, paginated per-invocation result view with safe event references and outcomes. Do not expose normalized payloads, customer data, secrets, or unverified payment references.

### Low — Recovery audit vocabulary is less precise than processing outcomes

The recovery audit category set is `applied`, `skipped`, `waiting`, `conflicting`, and `failed` (`webhook-recovery-audit.ts:55-58`), while inbox outcomes also include `duplicate`, `ignored`, `manual_review`, `retryable_failure`, `processing`, and other terminal states. These map into aggregate categories, losing distinctions. This is not a financial mutation, but it complicates operational analysis and should be addressed before ledger operations depend on recovery summaries.

## Processing outcomes and meaning

The table describes the current inbox-level result. It is not a provider guarantee or financial ledger state.

| Outcome/state | Current handling | Integrity interpretation |
|---|---|---|
| `applied` | Handler reports an applied transition; finalizer records terminal inbox state and effect marker. | Indicates handler-reported application. The domain transaction and inbox finalization may be separate; verify the persisted order/refund attempt before financial posting. |
| `duplicate` | Handler reports matching/already represented business state; finalizer also marks effect reconciled. | Safe replay outcome in covered paths, but does not independently prove which financial effect was previously committed. |
| `ignored` | Accepted terminal outcome; finalizer also marks effect reconciled. | Non-financial/no-op outcomes must not be treated as a ledger posting. |
| `waiting_for_mapping` | Retains a due time for retry; no terminal reconciliation. | Recoverable after association data is available; recovery depends on another delivery or admin batch invocation. |
| `retryable_failure` | Retains retry eligibility/backoff. | No final financial conclusion; handler transaction and persisted state must be checked after a crash. |
| `conflicting` / `manual_review` | Terminal review-needed outcome; effect is not marked reconciled. | Safely blocks automatic conclusion; do not force into ledger. |
| active `processing` / `busy` | One generation owns the lease; another worker receives busy/503. | Fencing prevents stale finalization. Current recovery audit mislabels this observation as failed. |
| historical v1 `processed` | Not replayed as v2; duplicate delivery may return `legacy_unverified`. | Historical state is not a verified financial posting record. |

## Crash boundaries and recovery

| Boundary | Current behavior | Assessment |
|---|---|---|
| Before receipt persistence | No inbox receipt is available to recover. | Provider redelivery remains necessary; production delivery/retry behavior was not tested here. |
| Receipt persisted before claim | Receipt remains pending/due. | Safe to claim later. |
| Claim and effect intent creation | Receipt claim, generation, history and prepared effect intent are written in one Firestore transaction (`razorpay-webhook-inbox.ts:259-328`). | Atomic preparation; transaction conflicts serialize claims. |
| Handler before domain transaction commits | Claim remains processing until lease recovery. | Replay uses the same stable event identity and current generation. |
| Domain transaction commits, process dies before inbox finish | Effect remains `prepared`; receipt is recoverable after lease. | Refund/payment handlers have idempotency and claim-fencing checks; replay should observe existing state rather than repeat covered effects. Existing tests simulate this boundary, but do not inject crashes into every real handler transaction. |
| Finish transaction | Effect marker and inbox terminal state are updated together (`razorpay-webhook-inbox.ts:345-401`). | Atomic with each other, but not universally atomic with the earlier business-domain write. |
| Audit result write fails after handler/finish | Recovery invocation can remain incomplete; a missing child result may remain. | Financial replay remains guarded by inbox state/idempotency; operational record requires investigation. |
| Recovery route throws after partial batch | Interrupted completion currently reports null batch count and zero aggregates. | Child receipt/results can show partial work; completion aggregates are not reliable for this case. |

### Concurrency and fencing

- Claim acquisition is a Firestore transaction. An active lease returns `busy`; an expired lease advances generation. Claim history is created with the claim (`razorpay-webhook-inbox.ts:245-328`).
- `isCurrentRazorpayWebhookClaim` and finish-time checks prevent a stale generation/worker from finalizing (`razorpay-webhook-inbox.ts:333-361`).
- Durable refund attempt transitions receive the inbox claim and check it in the same transaction as the financial/order/inventory writes (`src/lib/payment/razorpay-webhook-processing.ts:166-174`; `src/lib/payment/refund-attempts.ts:312-322,389-415,454-497`). Legacy refund and payment handlers likewise check the claim within their transaction before their writes (`razorpay-webhook-processing.ts:216-223,442-458,467-532,542-629`).
- Firestore Rules deny client access to inbox/effect and recovery-audit data (`firestore.rules:345-361` for inbox/effects; recovery collections are also explicitly server-only in the current rules). This does not constrain Admin SDK code, which must maintain its own invariants.
- The fake database tests validate sequential claim fencing and deterministic result behavior. Emulator coverage provides a separate competing recovery-batch case; see tests below. Neither substitutes for production transaction/IAM evidence.

## Recovery audit and admin review

The recovery route requires an active server-side admin role, same-origin request, and a batch limit from 1 through 20 (`src/app/api/admin/refund-webhook-review/recover/route.ts:8-19`). It creates an invocation with server-generated ID and authenticated admin UID before processing (`:20-27`). Start, considered-receipt, result, and completion records are create-only in transactions (`src/lib/payment/webhook-recovery-audit.ts:12-95`). Browser rules deny access to the protected recovery collections; no client is trusted to write the audit.

The admin inbox endpoint requires admin role (`src/app/api/admin/webhook-inbox/route.ts:106-108`), returns a bounded set of receipt projections, masks verified identifiers, and does not return raw payloads (`:22-78,109-129`). The current listing is bounded to 250 receipts/100 matching rows and 30 invocations without cursor pagination (`:81-103,109-127`). Recovery result children are counted, not projected. Thus administrators can see invocation totals but cannot inspect per-receipt results from this endpoint. Use of direct privileged Firestore access would need a separately authorized operational procedure; do not treat the current UI as a complete event-level reconciliation console.

Review actions are append-only notes and do not mutate financial status (`src/lib/payment/webhook-inbox-operator.ts:18-57`). They do not reconcile or force-apply events. This boundary is appropriate, but an operator still needs a supported per-event evidence view and controlled external reconciliation process.

## Historical version 1 receipts

Current code treats rows without a safe integer `schemaVersion` as v1 in the admin projection (`src/app/api/admin/webhook-inbox/route.ts:51`) and includes v1 rows in the review queue (`:109-117`). The processor stops eligible non-v2 rows with `legacy_evidence` instead of passing them to the v2 reconciler (`src/lib/payment/razorpay-webhook-inbox.ts:249-257`). Prior audit/design reports describe v1 as lacking the v2 immutable receipt evidence contract and mode-specific due fields; it is review-only and not migrated.

The repository provides no current production data inventory. It therefore cannot establish how many v1 rows exist, their exact field-by-field historical shape, whether any correspond to real captured/refunded payments, or whether their historical `processed` status matches provider evidence. Do not rewrite, promote, or import them into the refund ledger automatically. Before cutover, perform an explicitly authorized read-only inventory and reconcile each candidate against trusted historical order/payment evidence; unresolved amount or provider-reference evidence requires manual review.

## Tests reviewed and run

### Run during this audit

Command: `npm.cmd exec -- tsx --test src/lib/payment/razorpay-webhook-inbox.test.mjs src/lib/payment/webhook-inbox-operator.test.mjs src/lib/payment/refund-lifecycle.test.mjs`

Result: **70 tests passed, 0 failed, 0 skipped.** These were local fake-client/unit tests; no provider or production Firebase calls were made.

The existing `firestore-debug.log` SHA-256 was checked before and after the test run and remained:

`FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`

### Tests inspected, not run in this audit

- `src/lib/payment/razorpay-webhook-inbox.test.mjs:120-207` — duplicate identity, one active claim, expired-lease generation fencing, stable prepared intent, simulated crash/replay, and missing-effect fail-closed. **Gap:** does not mutate effect-marker identity fields to test mismatch rejection.
- `src/lib/payment/webhook-inbox-operator.test.mjs` — append-only v1 review, conflict cannot be forced applied, expected-state/version checks, and recovery invocation audit behavior.
- `src/lib/payment/refund-lifecycle.test.mjs` — refund lifecycle, duplicate/out-of-order refund handling, API authorization and recovery audit behavior.
- `tests/prepaid-refund-lifecycle.emulator.test.mjs:467-503` — emulator scenario runs two recovery batches concurrently and checks resulting receipt generation/state, refund attempt, order state and inventory. It does not exhaustively inject crashes at each real business-write boundary.
- `tests/firestore.rules.test.mjs` — prior implementation report records browser denial checks for protected webhook collections across anonymous/customer/seller/admin contexts. This Rules emulator suite was not rerun during this audit; no claim is made about current emulator availability or deployed rules.

No production records, Razorpay endpoints, Firebase production project, Vercel, or live payment/refund flow were accessed. The local tests do not prove production indexes, IAM, cross-service access, deployed rules, webhook delivery, or provider event ordering.

## Required work before shared refund-ledger integration

1. Validate the complete deterministic effect-marker identity against immutable signed receipt evidence on both claim and finish; quarantine mismatch without reconciling.
2. Define a ledger-facing outcome contract that distinguishes applied financial transitions, equivalent duplicates, informational no-ops, waiting, conflict and manual review. Require source-linked amount/currency/payment evidence; never infer a posting from `reconciled` alone.
3. Record active-worker contention as busy/skipped, not failed; make interrupted aggregate counts unavailable or derive them from persisted per-receipt results.
4. Expose bounded, authenticated per-receipt recovery audit results to operators; add cursor pagination and preserve safe projections.
5. Add corrupted/mismatched effect-marker tests, interrupted partial-batch audit tests, busy-worker categorization tests, and real Firestore emulator contention/crash-boundary cases using isolated emulator configuration.
6. Complete a read-only historical v1 receipt inventory and define manual evidence/reconciliation treatment. Do not migrate historical statuses automatically.
7. Keep ledger reservations and financial transitions transactionally serialized and tied to verified captured-payment amount/currency. Existing webhook inbox outcomes are not a substitute for that ledger.

## Files inspected

- `docs/customer-returns-refunds-phase-5.3.5.4.4-webhook-inbox-implementation.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.1-inbox-security-audit.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.2-outcome-recovery-remediation.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.3-security-operational-audit.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.4-reconciliation-operator-review.md`
- `src/lib/payment/razorpay-webhook-inbox.ts`
- `src/lib/payment/razorpay-webhook-processing.ts`
- `src/lib/payment/refund-attempts.ts`
- `src/lib/payment/webhook-recovery-audit.ts`
- `src/lib/payment/webhook-inbox-operator.ts`
- `src/app/api/admin/refund-webhook-review/recover/route.ts`
- `src/app/api/admin/webhook-inbox/route.ts`
- `src/app/(admin)/admin/webhook-inbox/page.tsx`
- `firestore.rules`
- `src/lib/payment/razorpay-webhook-inbox.test.mjs`
- `src/lib/payment/webhook-inbox-operator.test.mjs`
- `src/lib/payment/refund-lifecycle.test.mjs`
- `tests/prepaid-refund-lifecycle.emulator.test.mjs`
- `tests/firestore.rules.test.mjs`

## Change and safety record

Only this audit document was created. No application code, tests, rules, dependencies, environment files, or production data were changed. No Razorpay or Shiprocket operation, deployment, migration, staging, or commit occurred. The existing working-tree changes were preserved. `firestore-debug.log` was not modified.
