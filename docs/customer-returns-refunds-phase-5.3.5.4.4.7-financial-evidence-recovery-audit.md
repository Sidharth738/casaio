# Phase 5.3.5.4.4.7 — Independent Financial Evidence & Recovery Audit

**Verdict: CONDITIONAL PASS**
**Scope:** Local source, tests, rules, and a local Firestore Rules emulator only. No production data or provider calls were used.

## Executive summary

The current v2 webhook path is conservatively structured. The raw body is authenticated before receipt persistence; payment/refund handlers perform transactional association and amount checks; the inbox finalizer verifies that claimed financial evidence agrees with the immutable signed-event snapshot; effect-identity conflicts are quarantined; and client Firestore access to inbox and recovery records is denied. The focused Rules emulator suite passed all 38 tests.

Two limits should be addressed or explicitly carried as implementation gates before the shared refund ledger is built:

1. The effect document is a mutable coordination marker, not an immutable financial journal. It is rewritten for each claim generation and finalized in place. A future ledger must validate its own source order/refund records and must not treat the marker or its `outcomeClass` as an accounting posting.
2. The recovery query does not filter for schema version 2. If a legacy v1 receipt happens to contain a due-field timestamp, a claim attempt changes its parent to `manual_review` and appends history. This is fail-closed for financial effects, but conflicts with the Phase 5.3.5.4.4.6 report's statement that v1 records are not rewritten. No production v1 records were inspected, so whether such rows exist is unknown.

## Findings by severity

### High

- **Legacy v1 receipt mutation is possible through recovery.** `recoverWebhookBatch` queries due rows by recovery timestamp in `src/lib/payment/razorpay-webhook-processing.ts:748-760` without a schema-version filter. `claimRazorpayWebhookInboxEvent` then updates any selected non-v2 event to `manual_review` and appends `recovery_stopped` history at `src/lib/payment/razorpay-webhook-inbox.ts:372-380`. It does not reach reconciliation or create a financial effect, but it changes the legacy parent. The known v1 source fixture does not show a due field; production shape and existence are unknown. The .4.4.6 report's statement that terminal v1 receipts are not rewritten is therefore stronger than the code guarantees.

### Medium

- **Effect markers are mutable, not immutable.** On each valid claim the deterministic marker is created or updated with the new generation (`src/lib/payment/razorpay-webhook-inbox.ts:392-453`); finalization updates that same document (`:526-550`). Mismatched markers are preserved during conflict handling (`:196-212`). Event receipt evidence and history are create-only in normal application flow, while the marker is a fenced mutable work/result record. Treat it accordingly in ledger design.
- **The finalizer validates financial evidence against the signed payload, not by re-reading the domain record.** `validFinancialEvidence` (`src/lib/payment/razorpay-webhook-inbox.ts:209-230`) checks integer paise, INR, event status and provider identifiers against the immutable normalized receipt, and requires an internal verification enum. It only checks that `domainOrderId` is non-empty. The sole production call path is `processInboxEvent` (`src/lib/payment/razorpay-webhook-processing.ts:680-707`), whose `reconcile` handler supplies evidence only after domain transactions validate order/refund associations. This is a valid server trust boundary today, but the effect marker alone is not self-authenticating or independently sufficient evidence for a future ledger. The ledger should re-read and validate the canonical order/refund-attempt records transactionally.
- **Interrupted invocation completion can remain absent.** Recovery writes create-only per-receipt results and the route recomputes counts from persisted result documents (`src/lib/payment/webhook-recovery-audit.ts:40-111`; `src/app/api/admin/refund-webhook-review/recover/route.ts:40-68`). If the process dies before the final completion write, the invocation remains visibly `incomplete`; the UI exposes that state. A later run creates a new invocation rather than resuming/completing the old one. Already committed per-receipt results remain available, and the receipt claim/domain idempotency protect repeated processing.

### Low

- Firebase CLI attempted its optional public MOTD/config fetch during the local emulator run; network access was unavailable and this was non-fatal. The test target was the local demo project only. This is not production delivery evidence.

No Critical finding was identified in the reviewed v2 financial processing path.

## Financial evidence matrix

| Event/evidence | Authenticated source and domain checks | Amount/currency and association | Duplicate conclusion |
|---|---|---|---|
| `payment.captured` | `src/app/api/payment/webhook/route.ts:105-170` verifies HMAC over the raw body before persisting. `reconcile` in `src/lib/payment/razorpay-webhook-processing.ts:581-650` requires captured status, uniquely maps the Razorpay Order ID to a Casaio order, checks the persisted order's Razorpay method/order ID, and compares provider integer paise to the stored order total converted to paise. | Requires INR, exact payment/order IDs and matching amount. Additional payment IDs are routed to reconciliation rather than accepted as a duplicate capture. | `already-paid` / same payment ID yields `duplicate_verified` evidence only after the transaction verifies the captured order state and matching amount/currency. `validFinancialEvidence` then matches the immutable webhook entity. |
| `refund.processed` with durable attempt | `reconcile` in `src/lib/payment/razorpay-webhook-processing.ts:149-237` uniquely maps payment ID to order, checks method and payment ID, active attempt identity/order/payment association, saved refund ID, provider status, and webhook fencing. `transitionRefundAttempt` in `src/lib/payment/refund-attempts.ts:298-370` validates the evidence against the attempt and expected next state transactionally. | Requires positive safe-integer paise, INR, matching refund/payment IDs and provider `processed` status. | `already_applied` is called duplicate only when persisted attempt state, provider refund ID/status, and the incoming evidence agree and no reconciliation review is required. Opposite terminal status remains conflict. |
| `refund.processed` for legacy cancellation | The signed event must map by payment ID to exactly one order and match its persisted Razorpay payment/refund IDs. Legacy branch in `razorpay-webhook-processing.ts:238-464` requires a full refund matching order total; partial or ambiguous amounts are held for review. | Positive safe-integer paise and INR; the refund amount must match full order amount. It checks persisted refunded balance and reconciliation state on processing paths. | A legacy duplicate requires the same persisted refund ID, same terminal `refunded` state, and amount equal to the order total. This is independently supported by the existing server-written order state, but lacks a durable attempt record; it should remain a separately classified legacy source in ledger migration. |
| `payment.authorized`, `payment.failed`, `refund.failed`, informational/ignored events | Authenticated receipt; handler validates expected provider status and mapping where the event changes domain state. | These are not treated as a capture/refund financial posting. | Their duplicate/ignored outcomes are classified `non_financial`; they cannot carry `financialEvidence` through finalization. |
| Missing, malformed, mismatched, conflicting or stale processing state | Receipt-parent/evidence consistency, HMAC-authenticated ingress and transactional claim/fencing checks are required. Mapping absence waits; identity/amount/status contradictions conflict; expired claims require a new generation. | No successful financial outcome is finalized from missing or invalid evidence. | Unresolved/conflicting cases do not become a verified duplicate or posting. No provider API lookup is performed during recovery; signed webhook evidence and current domain state are used. |

### Duplicate verification guarantee

For the current production call path, a `duplicate_verified` outcome for capture or processed refund is accompanied by a `handler_verified_duplicate` object produced after the handler observes a matching persisted effect. The finalizer rejects a financial duplicate with absent or mismatched evidence. This means a duplicate event is not itself considered a new posting. The guarantee depends on the server-only call path into `finishRazorpayWebhookInboxEvent`; the string enum is not a cryptographic proof and should not be consumed alone by future accounting code.

## Effect-marker and fencing assessment

- Parent and immutable receipt must agree on schema, provider, event ID/type, payload digest, mode where present, entity IDs and normalized payload; the event key is recomputed from mode and event ID (`razorpay-webhook-inbox.ts:180-194`).
- Deterministic effect identity is derived from the persisted event key; marker checks cover provider, event key/ID, mode, event type, effect kind, expected payment/order/refund IDs, idempotency key, and generation (`:130-178`).
- Claims and finishes run in Firestore transactions. A claim increments generation; `isCurrentRazorpayWebhookClaim` checks owner/generation/lease; domain transactions also check that claim before changing payment/refund records. Old workers cannot finish after a newer generation takes ownership.
- Marker mismatches transition the inbox parent to `conflicting`/review-required, append reason-coded history, and do not overwrite the mismatched effect marker. There is no admin route that can force a conflicting marker into applied state; operator actions are disposition notes only (`src/lib/payment/webhook-inbox-operator.ts:8-60`).
- Finalized marker state is explicitly `finalized` with `outcomeClass` and nullable evidence. `applied`, verified duplicate, non-financial, and unresolved outcomes remain distinct. It is not a shared ledger or a posting journal.

## Recovery and audit integrity

- **Busy vs failed:** `processInboxEvent` returns `recoveryCategory: busy` when another live lease owns the claim; `recoveryCategory` counts this as busy, not failed (`razorpay-webhook-processing.ts:680-744`).
- **Partial batches:** each result is persisted separately and create-only. An interruption carries the count of prior persisted results; the admin route recomputes counts from persisted rows before writing an interrupted completion (`webhook-recovery-audit.ts:40-111`; route `:40-68`).
- **Counts and result pages:** maximum batch is 20. Persisted summary reads up to 20 results; admin GET pages at most 50 per response using validated cursor and event-key ordering (`src/app/api/admin/webhook-inbox/route.ts:107-145`). Outcome class and category are separately projected.
- **Concurrent recovery:** unique inbox transaction claims serialize work; lease reclaims increment generation; domain transaction fencing and idempotent state transitions prevent a stale worker or repeated recovery from posting the same effect twice. Recovery tests include competing claims, expiration/stale worker, repeated refund delivery, busy classification, accurate counts and partial interruption.
- **Append-only audit:** invocation start, considered receipt, per-receipt result and completion documents are create-only within transactions. Review actions are append-only with optimistic version checks. Incomplete invocations are displayed as `incomplete`; they are not silently declared completed.
- **Remaining operational limit:** recovery does not continue a prior incomplete invocation. Operators can inspect its persisted results and start a fresh recovery invocation; old invocation remains an incomplete historical audit row. This preserves evidence but can require manual interpretation.

## Historical v1 behavior

Only source/schema evidence was inspected; no Firestore production documents were read. The v1 fixture in `src/lib/payment/webhook-inbox-operator.test.mjs:45-55` contains `schemaVersion`, event ID/type and `processed` state, but does not establish signed immutable receipt evidence, amount/currency, or a complete order/payment/refund association. The admin projection in `src/app/api/admin/webhook-inbox/route.ts:48-74` defaults missing schema versions to v1 and labels them excluded from automatic processing.

The v2 claim checks `schemaVersion !== 2` before reading receipt evidence or invoking domain reconciliation, so legacy rows cannot become financial effects through the v2 handler. However, the claim currently changes the row to `manual_review` (finding above) if it is selected. The recovery query is not schema-filtered. No record count or concrete legacy shape beyond repository fixtures can be asserted. A future inventory/migration must preserve source records and independently match any proposed migration to trusted order/payment evidence; `processed` alone is not sufficient.

## Firestore Rules and test evidence

`firestore.rules:347-361` denies browser read/write for webhook event documents and nested evidence/history, event conflicts, effect markers, recovery invocation documents and descendants, and inbox review state/actions. The global fallback at `:368-370` also denies unmatched access. There is no broader wildcard grant that reopens these paths.

`tests/firestore.rules.test.mjs:580-625` seeds synthetic protected records with rules disabled, then asserts denial for unauthenticated, customer, seller and admin browser contexts across reads and forged writes/updates/deletes. The test exercises client SDK access only; Admin SDK bypasses Rules by design and is governed by server authentication/authorization.

**Emulator result:** Firestore Rules suite passed **38 tests, 0 failed, 0 skipped** using Firebase CLI 15.38.1, Firestore emulator 1.22.0, loopback `127.0.0.1:18080`, and demo project `demo-casaio-rules`. Config and emulator logs were kept in a temporary directory; the existing project `firestore-debug.log` was not used or changed. SHA-256 before and after: `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`.

## Exact source and test references inspected

- `src/app/api/payment/webhook/route.ts` — raw request body, event ID validation, HMAC signature check, inbox persistence and event processing.
- `src/lib/payment/razorpay-webhook-inbox.ts` — receipt validation, deterministic IDs, effect-marker identity, evidence checks, transaction claim/fencing/finalization.
- `src/lib/payment/razorpay-webhook-processing.ts` — event reconciliation, payment/refund association, financial evidence creation, recovery classification and batch results.
- `src/lib/payment/refund-attempts.ts` — durable refund attempt validation and state transitions.
- `src/lib/payment/webhook-recovery-audit.ts` — create-only invocation, considered/result and completion records; persisted summary.
- `src/lib/payment/webhook-inbox-operator.ts` — append-only disposition-only review actions.
- `src/app/api/admin/refund-webhook-review/recover/route.ts` — admin recovery authorization and invocation handling.
- `src/app/api/admin/webhook-inbox/route.ts` — admin queue, safe projection, bounded per-receipt paging.
- `src/lib/firebase/server-auth.ts` — session-cookie verification, active user and current policy-acceptance checks, role lookup.
- `firestore.rules` and `tests/firestore.rules.test.mjs` — server-only boundaries and browser denial contexts.
- `src/lib/payment/razorpay-webhook-inbox.test.mjs` — event identity mismatches, marker generation fencing, duplicate evidence required, ignored event has no financial evidence.
- `src/lib/payment/refund-lifecycle.test.mjs` — verified refund/capture behavior, out-of-order conflicts, repeated delivery, busy, counts, interruption and bounded result pagination.
- `src/lib/payment/webhook-inbox-operator.test.mjs` — v1 review-only behavior and append-only/incomplete invocation evidence.
- `tests/prepaid-refund-lifecycle.emulator.test.mjs` — existing emulator tests for webhook/refund transaction behavior; not rerun as part of this audit.

## Required before shared refund-ledger integration

1. Exclude v1 rows from automatic recovery queries, or ensure v1 claims are strictly read-only and expose a manual-review result without mutating the historical parent. Add a regression test for a v1 row containing a due timestamp.
2. Specify that the ledger validates canonical order, captured payment and refund-attempt records itself in the same reservation/posting transaction; never post from inbox outcome class or marker evidence alone.
3. Preserve the current distinction between actual applied effect, independently verified existing effect, non-financial outcome and unresolved evidence. Opposite refund terminal events and unknown/mismatched evidence must remain quarantined for reviewed reconciliation.
4. Keep local emulator evidence separate from production Rules deployment, IAM, webhook delivery, and provider-account verification. None were established here.

## Validation and safety

- Firestore Rules emulator: **38 passed, 0 failed, 0 skipped**.
- No application code or tests were modified. This audit created only this report.
- No production Firestore data/settings, Razorpay, Shiprocket, customer payment records, migrations, deployments, staging, commits, resets, stashes or cleans were accessed/performed.
- `.env.local` and the pre-existing `firestore-debug.log` were not edited. The debug log hash remained unchanged.
