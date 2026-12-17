# Phase 5.3.5.4.4 — Durable Razorpay Webhook Inbox Foundation

**Date:** 2026-12-07  
**Scope:** Local source implementation and tests only. No production delivery was tested, and no Razorpay or Firebase production operation was performed.

## Summary

The webhook route now verifies the exact raw request bytes before persisting any event. A valid signed request must include Razorpay's `x-razorpay-event-id`; the event ID is stored as evidence and hashed with provider and Razorpay mode to form a deterministic Firestore document key. The inbox records only normalized payment/refund identifiers, amounts, currencies and statuses, plus a payload hash. It does not persist the raw request, signature, webhook secret, or customer details.

The inbox is a durable receipt and processing-coordination layer. It does not implement the shared refund ledger, make provider API calls, submit or retry refunds, or introduce new refund financial states. Existing payment and cancellation refund handlers remain responsible for their pre-existing guarded transitions.

## Files changed

- `src/app/api/payment/webhook/route.ts` — bounded raw-body reading, HMAC verification before receipt, event normalization, durable receipt/claim lifecycle integration, and claim fencing around existing financial transactions.
- `src/lib/payment/razorpay-webhook-inbox.ts` — server-only inbox schema helpers, deterministic keys, transaction-based receipt/deduplication, claim/reclaim fencing and state completion.
- `src/lib/payment/refund-attempts.ts` — optional webhook-claim fence for durable cancellation refund-attempt transitions.
- `firestore.rules` — explicit client deny for inbox events, nested evidence/history and event-ID conflict records.
- `tests/firestore.rules.test.mjs` — coverage asserting clients cannot read or write inbox data.
- `src/lib/payment/razorpay-webhook-inbox.test.mjs` — deterministic fake-transaction tests for event validation, receipt deduplication/conflicts, simultaneous claims, expiry/reclaim fencing and retry/manual-review behavior.
- `src/lib/payment/refund-lifecycle.test.mjs`, `src/lib/payment/capture-routes.test.mjs`, `tests/prepaid-refund-lifecycle.emulator.test.mjs`, `tests/coupon-order-lifecycle.emulator.test.mjs` — event-ID headers and regression assertions for the existing signed webhook flows.
- This document.

## Inbox schema and evidence

Collection: `razorpayWebhookEvents/{eventKey}` where `eventKey` is SHA-256 of `mode + NUL + "razorpay" + NUL + eventId`.

The parent stores:

- `schemaVersion`, `provider`, `mode`, `eventId`, `eventType`
- `payloadHash` of the exact signed request bytes
- allowlisted `entityIds` (payment ID, Razorpay order ID, refund ID, dispute ID)
- allowlisted `normalizedPayload` with only relevant provider entity fields
- `state`, `attempts`, monotonically increasing `generation`
- lease owner/deadline while processing, safe `lastFailureCode`, `reviewRequired`
- receipt, processing and update timestamps

Subcollections:

- `evidence/receipt` stores the immutable normalized receipt evidence and payload hash.
- `history/{action}` records receipt, each claim/reclaim generation, and claim completion. Entries are created transactionally and are not updated by the application.

Conflicting reuse of one event ID with a different payload hash is recorded in `razorpayWebhookEventConflicts/{conflictKey}` with both hashes and a safe reason code. It is acknowledged for manual review and is not processed as a second event.

The application does not store the raw webhook JSON. This reduces retained personal/provider data while preserving the exact-body hash and normalized evidence needed to identify and investigate the event.

## Lifecycle, deduplication and concurrency

States are `pending`, `processing`, `processed`, `ignored`, `retryable_failure`, and `manual_review`.

1. Validate the required event-ID header and bounded body size.
2. Read the request stream with a 256 KiB cap and verify HMAC-SHA256 against those exact bytes using the configured webhook secret. Invalid signatures are rejected before any inbox write.
3. Parse and normalize only after signature verification. Structurally invalid signed events are durably recorded in `manual_review`; missing/invalid event IDs are rejected without a receipt.
4. Persist the parent receipt, immutable evidence and initial history atomically in a Firestore transaction. A duplicate ID with the same hash is deduplicated. A duplicate ID with a different hash is quarantined.
5. Claim pending/retryable events or expired processing events in a transaction. The lease is ten minutes; each claim increments the generation and records a new worker ID. A live claim returns a retryable conflict response.
6. Existing handlers run with the claim ID/generation. Financial transactions check that the owner, generation and lease are current. A stale worker cannot commit a fenced financial transition or finish a newer claim.
7. Completion updates the inbox state only if the claim remains current. A server error becomes `retryable_failure`; reconciliation/validation conflicts become `manual_review`; successful financial events become `processed`; informational or unsupported events become `ignored`.

An expired `processing` claim is safely reclaimable when the event is delivered again. There is no scheduled sweeper or separate operator redrive tool in this phase. If Razorpay does not redeliver, recovery requires a future authenticated internal operational process; operators must not edit inbox records directly or replay financial updates by hand. Monitoring and an audited redrive tool remain rollout work.

## Refund event handling and financial boundary

| Event | Inbox treatment | Financial behavior |
| --- | --- | --- |
| `refund.created` | Persisted and marked `ignored` after existing route acknowledgement | Does not prove completion and does not mark a refund paid/processed |
| `refund.speed_changed` | Persisted and marked `ignored` | Informational only; no financial transition |
| `refund.processed` | Persisted, claimed and processed or sent to review/retry according to existing handler outcome | Existing cancellation safeguards and amount/payment/attempt checks remain authoritative; no shared ledger is introduced |
| `refund.failed` | Persisted, claimed and processed or sent to review/retry according to existing handler outcome | Existing cancellation attempt/order safeguards remain authoritative; no automatic retry or new ledger transition is added |

Invalid or incomplete refund payloads are retained as `manual_review`. Unknown/mismatched refund identities continue through the existing reconciliation/review behavior. Duplicate and out-of-order events are deduplicated by event ID and the existing refund-attempt/order state guards. The inbox is not transactionally coupled to those legacy financial writes; if a process crashes between a financial commit and inbox completion, redelivery re-enters the existing idempotent handlers under a new fenced claim.

No new shared refunded balance or refund reservation is created here. Existing cancellation refund attempts, `activeRefundAttemptId`, legacy review records, and `refundedAmountPaise` behavior remain unchanged except that webhook attempt transitions now require the current inbox claim.

## Firestore security

Firestore rules explicitly deny all client reads and writes for `razorpayWebhookEvents`, every nested evidence/history document, and `razorpayWebhookEventConflicts`. Server-side Admin SDK access is used for receipt and processing writes. No browser query or inbox API was added.

The rules test was updated to cover unauthenticated/customer/seller/admin access denials. The emulator test was **not run** in this environment because the existing `firestore-debug.log` is protected project state and the Firebase emulator may overwrite it. The rule change therefore has source review and test coverage added, but no emulator verification claim.

## Validation

- Focused local payment/webhook suites: **83 passed, 0 failed, 0 skipped** (`razorpay-webhook-inbox`, `refund-lifecycle`, `capture-routes`). They use deterministic in-memory transaction fakes; they do not prove Firestore production transaction behavior.
- TypeScript: `tsc --noEmit` passed.
- Targeted ESLint: passed with no errors after removing two unused declarations.
- Scoped `git diff --check` for the changed tracked source, rules and test files: passed; the new report also passed a whitespace scan.
- Repository-wide `git diff --check`: reported a pre-existing blank line at end of `firestore-debug.log`; that file was not modified.
- Firestore Rules emulator: not run to preserve `firestore-debug.log`.
- Production build: not run because the existing `.next` directory contains pre-existing build artifacts and a build would overwrite them.

The local test runner required a temporary process-only `os.userInfo` compatibility preload due to the Windows host account lookup error. The preload was outside the repository and removed after each run; no project configuration or environment file was changed.

## Known limitations and rollout requirements

- Local tests do not establish production webhook reachability, Vercel deployment status, secret compatibility, or successful Razorpay delivery. The configured URL remains `https://casaio.in/api/payment/webhook`; verify it through authorized Dashboard and deployment evidence before rollout.
- Confirm production Firestore service-account permissions, transaction behavior, indexes/operational monitoring, backup/retention needs, and alerting before enabling this inbox in production.
- Add an authenticated, audited operator redrive/review workflow or a reliable event-retry operational procedure before relying on lease recovery when deliveries stop.
- Reconcile how legacy refund review records and the planned shared ledger will consume inbox evidence. Do not migrate or rewrite historical records in this phase.
- Razorpay event delivery/retry guarantees and account-specific event behavior were not re-verified externally in this implementation phase.
- No claim is made that refund-ledger processing is ready or active.

## Safety confirmation

No Razorpay or Shiprocket provider API was called. No payment, refund, shipment, production Firebase operation, production setting, deployment, staging or commit was performed. No environment file was modified. `firestore-debug.log` was preserved. Production refund processing remains disabled; this work only adds local signed-event receipt and coordination around the existing webhook behavior.
