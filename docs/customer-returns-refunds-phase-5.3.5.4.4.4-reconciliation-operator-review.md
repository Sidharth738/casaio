# Phase 5.3.5.4.4.4 — Reconciliation Integrity and Operator Review

**Status:** Implemented locally; not production-verified. This phase does not implement the shared refund ledger.

## Reconciliation protocol

Each version 2 receipt receives a deterministic effect identity (`sha256("razorpay-effect" + eventKey)`). When a worker claims a receipt, the claim transaction persists an expected-effect record in `razorpayWebhookEffects/{effectKey}` with status `prepared`, alongside the receipt's processing claim and generation. The expected record contains only the event type and normalized provider entity identifiers; it does not contain raw webhook content, secrets or customer details.

The existing payment/refund handler then validates associations and commits its domain changes using the existing fenced transactions. Only after the handler returns a durable `applied`, `duplicate` or `ignored` decision does the finish transaction mark the effect record `reconciled` and finalize the inbox state. The inbox and effect marker therefore finish atomically with each other, and an inbox `applied` state now has a corresponding effect record and stable key.

The domain transition and inbox finish are still separate transactions in some legacy paths. The `prepared` effect is the durable intermediate state: a crash before the domain write leaves a reclaimable processing receipt; a crash after the domain write but before finish leaves the effect `prepared` and the receipt reclaimable after its lease. Recovery replays the same signed normalized evidence under the same effect identity. Existing payment/refund idempotency and state checks must recognize a committed operation and return a duplicate instead of repeating cancellation or inventory restoration. A missing or mismatched effect intent makes finalization fail closed. Conflicts and manual-review outcomes never become reconciled effects.

This protocol is a recoverable reconciliation marker, not a shared financial journal or payment-wide cumulative refund ledger. A future ledger must verify the referenced domain payment/refund state and must not treat the marker alone as financial accounting evidence.

## Recovery audit record

Recovery starts with a server-created immutable document at `webhookRecoveryInvocations/{invocationId}` containing invocation ID, authenticated admin UID, server start time, configured mode (or `unknown` when configuration cannot be read), requested limit and `started` status. Each considered receipt gets an immutable `receipts/{eventKey}` document with the event ID and prior state. A separate immutable `results/{eventKey}` record stores resulting outcome, category (`applied`, `skipped`, `waiting`, `conflicting` or `failed`) and a safe error code. A final immutable `completions/final` record stores completion/interruption status, server completion time, actual batch count and aggregate counts.

An invocation with no final completion record remains visibly `incomplete`. A crash after considering a receipt but before recording its result leaves the per-receipt result absent, which is distinguishable in the operator view. If audit initialization fails, recovery does not begin. Audit-write failures can interrupt an invocation after a handler has committed; retry remains safe under the event's idempotent recovery path.

## Admin operator review

`/admin/webhook-inbox` uses server-only APIs protected by active-admin session authorization. The queue covers waiting-for-mapping, expired processing claims, conflicting events, retryable/manual failures, legacy version 1 receipts, and historical terminal rows without the new effect marker. The view exposes event identity/type/time, state, attempt/generation and lease status, safe error code, reconciliation marker status, and masked payment/refund references only when the corresponding order association is verified. It does not expose raw payloads, signatures, customer data, provider credentials or unverified associations.

Admins may append a review note with a reason and expected schema version, state and review version. Actions are limited to `reviewed_unresolved`, `evidence_requested` and `escalated`. The source receipt and financial state remain unchanged. A conflicting event cannot be forced to applied; the UI does not submit refunds or provider operations. Version 1 receipts retain their original documents and are excluded from automatic processing; review notes and dispositions are stored in separate versioned action records. Marking one reviewed does not establish a financial result or migrate the record.

The page examines up to 250 inbox receipts and returns up to 100 matching review rows, plus 30 recovery invocations; it warns when either window may be truncated. Older records require a narrower server-side query/runbook investigation. No scheduler was added.

## Security

- Recovery and review APIs call `requireServerRole(..., ['admin'])`; recovery and review POSTs also require same-origin requests.
- Invocation IDs, actor UID, timestamps, expected state/version, and receipt IDs are assigned or checked server-side.
- Firestore rules deny browser read/write access to effect records, recovery invocation records and their subcollections, and operator review state/actions. The existing inbox denial remains in place.
- Review writes use Firestore transactions and expected version/state checks. Source evidence is never rewritten by operator actions.
- Error details are represented by safe classifications. Browser responses contain no raw webhook payload or secret.

## Tests and validation

| Check | Result |
| --- | --- |
| Focused webhook inbox, operator review and cancellation/refund lifecycle suites | 70 passed, 0 failed, 0 skipped |
| Firestore Rules suite on loopback demo emulator with isolated JVM temp directory | 38 passed, 0 failed, 0 skipped |
| TypeScript (`tsc --noEmit`) | Passed |
| Targeted ESLint | Passed |
| Scoped `git diff --check` | Passed |
| `firestore-debug.log` SHA-256 | Same before and after: `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05` |

The rules suite exercised unauthenticated, customer, seller and admin browser contexts against the protected receipt and audit paths. The test emulator used project ID `demo-casaio-rules`, bound to loopback at port 18080, and a temporary JVM directory. Its permission-denied log lines were expected assertions. No production Firebase access was performed.

## Files changed in this phase

- `src/lib/payment/razorpay-webhook-inbox.ts` — stable effect identity, prepared intent and fail-closed reconciled completion.
- `src/lib/payment/razorpay-webhook-processing.ts` — per-receipt invocation audit hooks and recovery outcome counts.
- `src/lib/payment/webhook-recovery-audit.ts` — append-only invocation lifecycle and receipt-result records.
- `src/lib/payment/webhook-inbox-operator.ts` — transactional expected-state/version review notes.
- `src/app/api/admin/refund-webhook-review/recover/route.ts` — active-admin audited recovery invocation.
- `src/app/api/admin/webhook-inbox/route.ts` — protected bounded queue/history projection and review endpoint.
- `src/app/(admin)/admin/webhook-inbox/page.tsx` — admin-only inbox/operator review surface.
- `src/app/(admin)/admin/layout.tsx` — navigation link.
- `firestore.rules` — explicit server-only rules for new collections and subcollections.
- `src/lib/payment/razorpay-webhook-inbox.test.mjs` — effect intent, crash replay and missing-intent tests.
- `src/lib/payment/webhook-inbox-operator.test.mjs` — append-only v1/conflict review and invocation audit tests.
- `src/lib/payment/refund-lifecycle.test.mjs` — recovery audit and API authorization regressions.
- `tests/firestore.rules.test.mjs` — anonymous/customer/seller/admin denial for new protected collections.
- This document.

## Operations and remaining limitations

1. Open **Admin → Webhook Inbox** to inspect waiting, expired, conflicting, failed, legacy and integrity-warning records. Refresh before acting on stale state.
2. Use **Recover eligible events** for only the server-selected bounded batch. Review the invocation record and per-event outcome afterward. Repeated invocation is idempotent; there is no force-success or reset action.
3. Escalate conflicts for independent provider/order evidence. Record a reason in the operator review; do not rewrite the original receipt.
4. Version 1 receipts remain review-only. Add a separate approved reconciliation/migration design before using them in a ledger.
5. An invocation without a completion record is incomplete. Compare its considered receipt entries with result entries and current inbox state before retrying. A recovery attempt does not itself imply a payment or refund succeeded.

Remaining limitations: effect intent and completion markers are not atomically committed with every legacy domain write; recovery relies on existing handler idempotency and fenced transactions. Historical version 2 `applied`/`duplicate` receipts created before this phase may lack an effect marker and are flagged for review rather than rewritten. The operator queue is bounded without cursor pagination. Emulator rules success does not verify deployed rules or production IAM/cross-service settings. No shared refund ledger, automatic scheduler, live event delivery, production rollout, provider call, payment, refund, deployment or commit was performed.
