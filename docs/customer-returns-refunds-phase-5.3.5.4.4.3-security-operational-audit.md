# Phase 5.3.5.4.4.3 — Webhook inbox security and operational audit

**Audit date:** 8 December 2026
**Verdict:** **HOLD** for shared refund-ledger integration.

## Executive finding

The new implementation has materially better receipt identity, outcome states, claim fencing and local recovery. Current Firestore Rules deny browser access. However, the inbox is not yet a sufficient financial posting authority. Its final outcome is committed separately from the existing cancellation/payment writes, and some reconciliation outcomes can be treated as ordinary duplicates or even applied results. There is no inbox review screen or per-event audit of recovery invocations. Do not have a ledger consume these states until the blockers below are addressed.

This audit inspected source, tests and documents only. Production delivery, provider behavior, production indexes, IAM, monitoring and records were not inspected.

## Findings by severity

### Critical

None established from the local implementation.

### High

1. **The inbox result and financial transition are separate transactions.** `processInboxEvent` claims a receipt, calls `reconcile`, then finishes the receipt in a later transaction. The refund attempt/order/inventory changes may therefore commit while the inbox still says `processing`, or receipt completion can succeed while a reconciliation flag remains open. Replay handlers reduce duplicate effects for covered paths, but this is not an atomic financial journal. A future ledger must not post based solely on inbox state. See `src/lib/payment/razorpay-webhook-processing.ts`, `processInboxEvent` and `reconcile`, and `src/lib/payment/refund-attempts.ts`, `transitionRefundAttempt`.

2. **Some business reconciliation outcomes map to `duplicate`.** `paymentResult` maps any state beginning `already-` to duplicate. For capture and authorization, the code tries to return `reconciliation-required` when the order already has its reconciliation flag. The durable refund path uses `transition.reviewRequired`, but that property is computed from the order flag. These are useful guards, but “duplicate” does not record which provider evidence matched, nor prove a payment-scoped cumulative refund balance. Legacy refund duplicate handling checks the matching terminal state and amount, yet still relies on order-level legacy fields. Explicit source-linked outcomes and amount/account evidence are required before a ledger consumes a duplicate.

3. **The admin recovery action has no durable operator audit record or event-level result list.** `POST /api/admin/refund-webhook-review/recover` returns only `selected` and `unavailable`; it does not identify processed, waiting, conflicting or terminal counts and stores no actor, batch ID or reviewed event IDs. The regular refund-webhook review records are separate and do not cover inbox recovery. Failures can be counted, but operators cannot reconstruct which admin invoked recovery or what each receipt did. See `src/app/api/admin/refund-webhook-review/recover/route.ts` and `recoverWebhookBatch` in `src/lib/payment/razorpay-webhook-processing.ts`.

### Medium

1. **Waiting receipts are retried by periodic admin invocation, not when a mapping is created.** The receipt is queryable after its due time, and recovery can process it without another Razorpay delivery. Nothing in order/refund mapping creation triggers recovery. If no operator invokes the route, waiting items remain waiting. The 12-attempt limit moves a row to manual review only when an eligible row is claimed again, so an abandoned row at its last lease may remain processing until an invocation happens.

2. **Recovery batches are bounded but have no cursor or queue visibility.** Each request selects the oldest 20 due rows and reports only aggregate `selected` and `unavailable`. Repeated calls progress as rows become terminal or move their due time. There is no endpoint/UI listing oldest waiting, expired, conflicting or manual-review rows, and no exposed per-row reason. Manual support therefore requires privileged direct data access outside the workflow.

3. **Version 1 receipts are protected from the version 2 processor, but not made reviewable by an application workflow.** `claimRazorpayWebhookInboxEvent` changes a due eligible legacy row to `manual_review` with `legacy_evidence`. Already-terminal version 1 `processed` rows remain unchanged and duplicate delivery returns `legacy_unverified`. No migration is performed. No inbox review interface or audited resolution flow exists. Old unresolved rows outside the eligible states may remain untouched.

4. **The collision record is separate from the original receipt history.** On event-ID/digest conflict, the original parent is transactionally changed to `conflicting`, and a separate conflict document stores hashes and prior state/generation. The parent’s append-only history does not receive a conflict action. A collision after a financial effect cannot undo that effect. The conflict is not visible through an operator-facing inbox review page.

5. **Terminal duplicate refund handling should preserve review status consistently.** In the legacy path, when the current payment is `refunded`, a processed event is returned as duplicate only when `reconciliationRequired` is false. But a `refund.failed` event after `refunded` returns mismatch and becomes conflicting, which is safe but does not record explicit `conflicting` reason in the order. Durable attempt conflicts are retained in inbox state. Verify both terminal event orders through Firestore integration tests, including reconciliation flags and event history.

### Low

1. The admin route requires an exact same-origin `Origin` header. This is a useful browser CSRF gate, but it can prevent non-browser operational clients from invoking the route. No alternative authorized operator mechanism is documented.

2. The receipt keeps only association digests for refund receipt and order note, which limits exposure. It does not retain the original strings, so review tools need to compare against the current persisted order/attempt and cannot show the provider reference directly. This is safe for privacy but should be reflected in an operator runbook.

## Outcome transition matrix

The state union is defined in `src/lib/payment/razorpay-webhook-inbox.ts`. Actual claims occur inside `claimRazorpayWebhookInboxEvent`; completion occurs inside `finishRazorpayWebhookInboxEvent`.

| Current state | Claim allowed? | Resulting state | Audit interpretation |
| --- | --- | --- | --- |
| New valid v2 receipt | Yes, initially pending | processing then applied, duplicate, waiting_for_mapping, conflicting, ignored, retryable_failure or manual_review | Receipt/evidence/history created atomically. Processing and business changes are separate. |
| pending | Yes | processing | Claims increment generation and attempt count. |
| processing with live lease | No | processing | Competing request returns busy. |
| processing with expired lease | Yes, if v2 evidence verifies | processing with next generation | Old claim cannot finish or pass guarded financial transactions after a newer claim commits. |
| retryable_failure or waiting_for_mapping, before due time | No | unchanged | Returns deferred. Duplicate delivery does not spend an attempt. |
| retryable_failure or waiting_for_mapping, due | Yes | processing | Exponential backoff is capped at one hour. |
| Any eligible row with 12 attempts | Claim invocation stops it | manual_review | No automatic success. |
| Version 1 eligible row | Claim invocation stops it | manual_review | Marked `legacy_evidence`, without processing. |
| manual_review, conflicting, applied, duplicate, ignored | No | unchanged | Terminal to automatic recovery. |
| Existing event ID and same payload hash | No additional receipt | Existing state returned | Terminal states short-circuit. In-progress/waiting states call the same processor path. |
| Existing event ID and different payload hash | Original parent is fenced | conflicting | Conflict record created; existing financial effects are not reversed. |

The transition function does not enforce a centralized transition table. Allowed transitions are distributed between claim eligibility, route outcomes and `finishRazorpayWebhookInboxEvent`. Firestore transaction serialization plus fencing provides concurrency control for the parent record. The business transaction is not atomic with inbox completion.

## Refund ordering and duplicate effects

- `refund.failed` followed by matching `refund.processed` for a durable attempt sees an invalid terminal transition and marks the later event `conflicting`. It does not overwrite the attempt. Reverse ordering follows the same terminal attempt constraint. The legacy order-only path accepts a matching processed refund after `refund_failed` only through its amount/balance checks. Otherwise it records mismatch/review.
- Identical Razorpay event ID and body hash return the stored receipt. A separate delivery ID for the same processed refund reaches business-state checks. Existing durable attempt and order state prevent a second inventory restoration in the tested cancellation path.
- Delayed mapping can be recovered by the admin batch after backoff. Missing order, attempt or refund ID produce `waiting_for_mapping` in the new processor. More than one order match becomes `conflicting`.
- Authenticated provider evidence cannot be forged by browser clients because the raw body signature is checked before receipt storage and inbox rules deny clients. Association fields are normalized and optional order note/receipt values are digested. The processor validates them against the persisted attempt/order.
- These checks do not create a shared capture account, reservation balance, refund allocation or append-only financial journal. Distinct events can still interact through legacy order state. Exactly-once ledger posting is not established.

## Claims, crashes and recovery

Claims transactionally increment `generation`, set a random worker ID and lease, and append a claim history document. Business transactions check the claim in their own transaction. Completion checks the same owner, generation and expiry. If recovery commits first, stale worker transactions should conflict or fail the current-claim check. If an earlier business transaction commits first, replay checks current order/attempt state before repeating effects.

The inspected fake transaction tests serialize operations and do not emulate Firestore's optimistic retries. The prepaid emulator test competes two recovery batches for a late-mapped event and verifies one inventory restoration. No emulator test injects a process crash between each business commit and inbox finish, between identity collision and business commit, or at exhaustion after a Firestore retry. App-server clocks determine lease/backoff timestamps. Fencing reduces duplicate writes if a lease expires early, but clock skew and live Firestore retry behavior remain production validation items.

The admin endpoint is bounded to 20 by `RECOVERY_BATCH_LIMIT`; an internal function accepts a limit for tests. There is no cursor, scheduler, automatic trigger, retry reset, forced-success endpoint or provider operation. A failed invocation returns 503 and aggregate `unavailable` count. There are no metrics or alerts wired here.

## Admin route security

`POST /api/admin/refund-webhook-review/recover` checks the `Origin` against `request.nextUrl.origin`, then calls `requireServerRole(request, ['admin'])`. `getServerUser` verifies a revocation-aware Firebase session, active user status and current policy acceptance server-side. It takes no client-selected mode, event ID, order ID, outcome or batch size. It returns aggregate counts and no payment IDs, raw payload, secret or customer data. Unauthorized/inactive sessions get 403 through the shared auth helper. Direct tests for anonymous, customer, seller and inactive admin invocation of this recovery route were not found. The generic route test claims only one admin-role denial and same-origin behavior.

There is no persistent audit record of invocation, operator UID, selected IDs or outcome. The event processing history records worker IDs, generations and state reasons, but the recovery worker ID is generated per event and is not associated with the authenticated administrator. A focused route test in `src/lib/payment/refund-lifecycle.test.mjs:966` checks missing Origin and an active admin path. It does not separately test anonymous, customer, seller or inactive-admin recovery attempts.

## Historical version 1 records

Version 1 receipts have no `schemaVersion: 2` replay evidence contract and lack the mode-specific due fields. Matching duplicate deliveries that find a terminal legacy state are acknowledged as `legacy_unverified`, without rewriting the row. If a version 1 row is in an otherwise claimable state, the claim code sends it to `manual_review` with `legacy_evidence`. It is never passed to `reconcile` without a v2 evidence document.

No read-only inventory API or admin display for these old rows exists. Historical order/refund records are not migrated by this code. Inventory and provider-backed reconciliation need a separately reviewed process before ledger cutover.

## Firestore Rules and tests

`firestore.rules` explicitly denies read/write for `razorpayWebhookEvents`, all descendants, `razorpayWebhookEventConflicts`, and existing refund review collections. The final recursive rule also denies access. No broader overlapping allow for these collection paths was found. Admin SDK bypasses rules by design, so server identity and route authorization remain significant.

The rules suite seeds receipt, evidence, history and conflict documents with rules disabled, then asserts denial for anonymous, customer, seller and admin contexts. It tests query/read/write/delete examples. It does not test every operation against every child shape, and the rules do not govern Admin SDK access. No production Firebase permissions were examined.

Previously reported local validation was 116 focused tests, 19 prepaid refund emulator tests and 38 Firestore Rules emulator tests, all passing. This audit did not rerun them. They are local synthetic evidence only. Gaps include direct recovery-route tests for anonymous, customer, seller and inactive-admin sessions, collision racing with each business transaction, actual Firestore transaction contention for opposite refund events, crash-boundary injection, eventual legacy receipt inventory, and proof that every outcome has matching persisted order state.

## Operational readiness and blockers

Admins can invoke bounded recovery but cannot see which events were selected, why each one waits, which ones conflict, or which version 1 receipts need review from a dedicated inbox. Existing refund review pages cover legacy review documents, not this inbox. The implementation report documents a manual invocation but does not provide an event-level investigation and resolution workflow.

Before shared refund-ledger integration:

1. Make inbox state, ledger posting and event journal outcome one transaction or use an explicit transactional outbox/receipt relationship that provides equivalent guarantees.
2. Define deterministic outcomes with persisted event/result codes and prove that `duplicate` means the same capture/refund identity and amount are already represented in the ledger.
3. Add an authenticated admin inbox view and an append-only operator action record for recovery/review, with reason codes and per-event outcomes. Keep conflicting evidence unresolved until independently verified.
4. Add direct authorization tests for the recovery route and deterministic emulator tests for contention, collision during processing and crash/replay boundaries.
5. Inventory version 1 receipts in read-only mode and define explicit manual reconciliation without automatic rewriting.
6. Verify production indexes, IAM, delivery routing, alerting, retention and secret rotation using authorized production evidence. Local emulators cannot verify those facts.

## Production evidence boundary

No production Firebase or Razorpay data, Dashboard, logs, endpoint, credentials, or deployment was accessed. No provider call was made. The verdict concerns only the checked-in/local implementation and the prior reports. It is not evidence of production webhook delivery or readiness.
