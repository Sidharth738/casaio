# Casaio Phase 5.3.5.5.3 — Refund Unit Claim Generation Review

## Result

The shared refund ledger specification now uses a stable per-unit guard and immutable claim-generation records, with mutable lifecycle kept separately. Safe reclaim is limited to a terminal pre-submission release with an atomic prior balance release and proof that no submission intent or unknown outcome exists.

**Recommendation:** ready for another independent design review. This is not implementation approval.

## Findings and resolutions

| Review point | Resolution in the updated specification | Remaining uncertainty |
|---|---|---|
| Stable physical-unit uniqueness | Added `refundUnitGuards/{guardId}` keyed by a versioned canonical JSON tuple of order ID, stable order-item ID, and zero-based unit index. SHA-256 over canonical UTF-8 bytes avoids unsafe concatenation. The full tuple is stored and revalidated. Exact document references and transactions enforce uniqueness; no query-based absence check is relied upon. | Hash implementation, ID validation, and Firestore behavior require tests. |
| Immutable claim generations | Added create-only `refundUnitClaimGenerations/{generationId}`. Each record binds exactly one payment, operation, allocation, and reservation. Lifecycle is moved to `refundUnitClaimLifecycles/{generationId}`. | The actual collection/rule design must preserve create-only generation bindings. |
| Counter and references | Guard stores monotonic `generationCounter`, latest `currentGenerationId`, nullable `activeGenerationId`, current lifecycle projection, guard version, and `lastTransitionEventId`. Safe release clears active but retains current. Reclaim increments once and points both refs to the new generation atomically. | Transaction size/cap remains provisional pending emulator validation. |
| Safe reclaim transaction | Defined exact read checks and atomic writes: prior generation terminally released; reservation release and account decrement already committed together; no submission intent or unknown outcome; capture/account available and unblocked; new operation authorized; then create next generation/lifecycle/reservation and update guard, account and operation with an append-only event. | Provider-submitted failure is not reclaimable by this protocol. Any exception needs a separately designed evidence-backed process. |
| Concurrent reclaim and duplicate requests | Same request identity returns the same generation and never advances the counter. Competing new requests contend on the guard/account; only one can commit, while the loser retries and conflicts. | Must prove deterministic transaction retry and conflict handling in the selected Firebase Admin SDK/emulator. |
| Stale workers | All workers carry generation and fencing identity. They must re-read guard/lifecycle before mutation or provider submission. A stale generation cannot modify the guard or newer generation; provider submission requires a committed `submission_started` transition while current. | Concurrency tests must cover the API-call boundary and worker crash/retry cases. |
| `transitionEventIds` inconsistency | Standardized on `lastTransitionEventId` in guard/lifecycle projections. The append-only event collection stores full history. No event-ID array is part of the schema. | None in the design; implementation must follow the single schema. |
| Cancellation versus return | Both paths use exact order-level cancellation guard and the shared payment account. Full cancellation creates bounded per-unit generations, each bound to one per-unit allocation and reservation; their sum equals the aggregate provider attempt. Returns check the same order guard and their exact unit guard. | A provisional 60-unit transaction ceiling replaces the earlier 200-unit estimate because the per-unit schema adds more writes. The actual bound needs read/write/request-size testing; larger orders fail closed. |

## Transaction examples added

The specification includes three focused examples:

1. **Release then reclaim:** a pre-submit rejection atomically releases reservation and generation 1; a later separately authorized request creates generation 2 without changing generation 1 or its audit events.
2. **Two reclaim attempts:** both observe generation 1 released and derive generation 2; one commits. The other retries, returns the exact same operation only for an identical request, otherwise conflicts without creating generation 3.
3. **Stale generation worker:** worker for generation 1 re-reads after generation 2 exists and fails fencing before mutation or provider submission.

The specification also clarifies cancellation-versus-return serialization and uses a provisional write budget of `12 + 6N` (up to 372 document writes at 60 units). This estimate is explicitly unverified and must be recalculated against actual transaction contents before implementation.

## Resulting invariants

- One stable guard per physical order-item unit; generations are immutable, unique, and monotonic.
- Each generation binds exactly one payment, operation, allocation, and reservation.
- Only one active generation per unit; safe reclaim requires terminal pre-submit release and atomic account release.
- Processed, submission-started, unknown, and reconciliation-required generations cannot be reclaimed under this protocol.
- Stale workers cannot mutate a newer generation or submit a request without current fencing validation.
- Full cancellation and partial returns contend on the same exact order guard and payment account, not a query.
- Audit history is append-only; projections use one `lastTransitionEventId` pointer.

## Remaining questions and validation gates

- Confirm the maximum unit count, actual Firestore transaction read/write budget, document size, and request size using the chosen Firebase Admin SDK and isolated emulator.
- Test simultaneous generation allocation, release/reclaim atomicity, stale-worker fencing, duplicate request idempotency, cancellation/return races, and failures at each transaction boundary.
- Test Firestore Rules denial for client reads/writes to guards, generation records, lifecycle projections, reservations, and financial events. Rules tests do not replace server-route authorization tests.
- Confirm the operation-level provider request plus per-unit child reservation model in implementation types before coding; no separate shared aggregate reservation may ambiguously bind to a unit generation.
- Accountant/tax advice, exact owner allocation rules, Razorpay account/method verification, and legacy production/provider reconciliation remain unresolved and continue to block implementation/enablement.

No Firestore emulator or application tests were run because this phase is documentation-only. No production or provider data was accessed.

## Files changed

- Updated `docs/customer-returns-refunds-phase-5.3.5.5.1-shared-refund-ledger-readiness-specification.md`.
- Created this review note.

No application files, tests, rules, indexes, configuration, dependencies, environment files, credentials, production records, or `firestore-debug.log` were changed. No migration, provider call, deployment, commit, or push occurred.

## Validation record

Whitespace validation was run on both changed documentation files. The `firestore-debug.log` SHA-256 before and after remained `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`.
