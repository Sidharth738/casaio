# Casaio Phase 5.3.5.5.4 — Aggregate Operation and Child Reservation Review

## Decision

New refund operations use one bounded deterministic set of per-unit child reservations. A provider attempt references the operation and snapshots the child-set count/hash; it is not another reservation. The child reservation document itself is the deterministic operation-child link. This avoids both a second link collection and an ambiguous aggregate hold.

Historical cancellation attempts remain unchanged and use a separately tagged single-hold import adapter. It is not used for new return/cancellation operations and does not create unsupported unit allocations.

**Status:** design clarification complete; not implementation approval.

## Schema changes

### New operations

`refundOperations/{operationId}` replaces its singular `reservationId` with:

- `reservationMode: 'child_set'`
- bounded `childReservationCount`
- ordered `childReservationSetHash`
- `allocationManifestId`
- aggregate `authorizedAmountPaise`

`refundAttempts/{attemptId}` contains `operationId`, `paymentId`, aggregate amount/currency, and snapshots of the operation's child count/hash. It contains no reservation ID and never changes the account balance.

Each child is stored once at `refundReservations/{reservationId}`. Its deterministic ID is derived from the versioned canonical tuple `["casaio-refund-child-reservation-v1", operationId, childOrdinal]`. Its immutable binding contains the operation, ordinal, payment, allocation, stable unit guard, immutable generation, amount, and currency. The mutable reservation lifecycle is kept on the same document. Each claim generation binds exactly one payment, operation, allocation, and child reservation.

The operation stores only the child count and digest, not an unbounded reservation-ID array. Child IDs are derived for ordinals `0..N-1`; each is fetched by exact reference. The immutable allocation manifest defines deterministic ordinal order. Recomputed digest and sum must match the operation, attempt, and provider request.

### Amount and hold rules

- Every child amount is an integer INR paise value.
- `sum(child.amountPaise) == operation.authorizedAmountPaise == attempt.amountPaise`.
- The account's reserved amount increases by the child sum exactly once when the child set is created.
- There is no separate aggregate reservation document. Operation and attempt amounts are authorization/request metadata, not extra holds.
- A missing, duplicated, mismatched, or inconsistent child prevents the whole transition. No prefix can be processed or released.

### Atomic transitions

- **Create:** create all per-unit allocations, generations, lifecycles, deterministic child reservations, guard updates, operation, and audit events in one bounded transaction; increment account reserved by the exact child sum once.
- **Provider processed:** verify the full child set and provider attempt amount, then atomically move the aggregate from reserved to processed and transition every reservation, generation lifecycle, and guard. Duplicate evidence posts no second effect.
- **Verified terminal failure/release:** release every child and decrement the account by the aggregate in one transaction, or release none. After submission starts, release requires authoritative terminal no-funds evidence.
- **Unknown:** retain all children in reserved capacity and keep all guards unavailable for reclaim. Status refresh points to the same operation/attempt.
- **Reconciliation:** read all deterministic children and validate set digest, bindings and aggregate. Pending/ambiguous evidence retains every child; verified processed consumes every child; verified terminal no-funds evidence releases every child. Any integrity mismatch freezes the account; no partial child update.
- **Cancellation rejection before submission:** releases all child reservations, unit generations, and order cancellation exclusivity atomically. After submission intent, exclusivity and every child hold remain until reconciliation.

## Legacy cancellation representation

Old documents at `orders/{orderId}/refundAttempts/{attemptId}` and order payment fields are not rewritten. A separately authorized migration may create a tagged `legacy_single_hold` operation and one canonical imported reservation linked by `legacySourceAttemptRef`. It has zero unit children and no synthetic generation/allocation because old evidence may not identify units. That one imported hold is counted once in the new balance authority; the old attempt is provenance, not an additional hold. An uncertain or unmappable legacy attempt blocks the account and new returns until reconciled. COD and non-captured orders remain outside Razorpay refund accounts.

## Transaction cap

The sole current planning estimate is **60 physical units with `12 + 6N` writes** (372 at N=60). It is explicitly unverified; no transaction cap has been validated. The per-unit budget counts one guard, immutable generation, lifecycle, allocation entry, child reservation, and audit event. Fixed account/order/operation/manifest and any attempt/provider records must also fit the fixed allowance. Actual SDK reads/writes, request/document bytes, retries, and transaction behavior must be tested. Above the eventual tested bound, operations fail closed and are not split across transactions. This supersedes any earlier 200-unit estimate.

## Remaining uncertainties

1. Firestore Admin SDK transaction read/write and request-size budget, contention, and callback retry behavior need isolated emulator tests.
2. The actual cap may be lower than 60 after counting every write in the implementation.
3. Legacy captures/refunds still require authorized record inventory and complete provider reconciliation; the adapter does not infer balances.
4. Accounting/tax policy, Razorpay account/method capabilities, and owner policy gates remain unresolved.

No application code, tests, Firestore rules/indexes, configuration, dependencies, or environment files were changed. No production access, provider call, migration, deployment, commit, or push occurred. `firestore-debug.log` was preserved.
