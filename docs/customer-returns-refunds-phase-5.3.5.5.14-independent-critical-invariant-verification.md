# Casaio Phase 5.3.5.5.14 - Independent Critical Invariant Verification

## Verdict: HOLD

The transaction source contains fail-closed checks for the two original defects, and existing assertions cover the principal processed/failed state transitions. However, this independent run could not execute the test suites, the cross-payment regression does not assert complete state preservation, full-cancellation terminal transitions lack direct tests, and one conflicting processed-refund path does not preserve the reported amount in the account total. Do not integrate this foundation with customer/admin refund flows or authorize provider submission yet.

## Scope and evidence boundary

Inspected the Phase 5.3.5.5.13 report; the complete normative sections of the Phase 5.5.1 specification, including the Phase 5.5.9 resolution; all Phase 5.5.13 ledger source and test files; the fake provider fixture; Firebase emulator configuration; and the installed Firebase CLI logging implementation. No production data, Razorpay, or Shiprocket was accessed. `.env.local` was not read. The pre-existing worktree is heavily modified; only this report was created by this audit.

The Phase 5.5.13 report states that 36 emulator/Rules tests, 5 pure-model tests and 91 legacy refund/cancellation tests passed during that phase. I inspected the actual assertions, but did not treat those earlier results as independent test execution.

## Original failure A: processed, then failed

**Source behavior:** `applyFakeProviderOutcome` performs its Firestore reads inside one transaction, validates the capture/account/operation association, then derives `hasProcessedEvidence` from the persisted processed operation/provider/posting records or consumed child state (`src/lib/refunds/ledger-store.ts:943-973, 1211-1254`). Before the terminal-failure release branch, a later non-processed outcome with processed evidence records a conflict, freezes account submissions, preserves the operation's processed state, and returns without releasing children (`1281-1320`). The normal release branch is later (`1388-1456`); it is not reached for the processed-then-failed case.

**Assertions inspected:** `tests/refund-ledger-foundation.emulator.test.mjs:483-510` applies processed then terminal-failed. It asserts the operation remains processed, the reservation remains consumed with zero exposure, account processed/reserved amounts remain correct, reconciliation is required, and a new claim is rejected. The duplicate-delivery case at `393-412` separately asserts one processed balance delta and zero reserved balance. The event-count assertion at `509` is only `>= 3`, not an exact financial-event or posting-total reconciliation.

**Reverse and concurrent ordering:** failed-then-processed release/reconciliation is asserted at `433-460` and `463-481`; concurrent processed/failed callbacks are submitted with `Promise.all` and the processed amount and account freeze are asserted at `513-535`. These invoke concurrent requests without sleeps, but there is no barrier forcing both transactions to read the same pre-commit snapshot. The source's transaction serialization and retry checks are sound by inspection; the tests are not a deterministic interleaving harness.

**Finding:** Source-level behavior prevents the original release-after-processed defect. Existing tests assert the central state outcomes, but exact posting/event totals and barrier-controlled concurrency remain unverified in this audit.

## Original failure B: cross-payment claim of one physical unit

`unitGuardId` is derived from `(orderId, orderItemId, unitIndex)`, excluding payment scope (`src/lib/refunds/ledger-model.ts:324-329`). Allocation IDs remain payment-scoped (`351-364`). Reservation transactions read the order guard and unit guards before writes, reject an order guard bound to a different payment, and validate the physical-unit guard before creating any generation, allocation or reservation (`src/lib/refunds/ledger-store.ts:473-499, 548-575, 610-697`). Firestore transaction writes are first queued later at `788-906`. Thus the mismatched payment is rejected before that transaction queues ledger mutations.

`tests/refund-ledger-foundation.emulator.test.mjs:211-220` seeds and reserves payment one, seeds a second payment for the same order, then asserts the second reserve rejects and that the deterministic unit guard ID is identical across payment scopes. It does **not** snapshot and compare the second account, existing order/unit guards, generation documents, reservations, allocations, operations, or financial events before/after the failed claim. It therefore proves rejection, but not the requested complete no-partial-mutation outcome through assertions.

**Finding:** The checked transaction path rejects before writes, but the required persisted-state regression assertion is missing. Add a before/after comparison for every affected destination and both payment accounts before treating this scenario as fully verified.

## Full-cancellation and partial-return exclusion

The exclusion is implemented with `refundOrderCancellationGuards/{orderHash}`. Every reservation transaction reads and writes the same order-scoped guard, validates its count/state, requires a full cancellation to claim the complete order-unit set, and prevents a partial operation when cancellation is active/processed or a full pointer exists (`src/lib/refunds/ledger-store.ts:453-477, 495-499, 548-575, 883-906`). Partial completion/release changes the guard in the provider-outcome transaction (`1429-1455, 1550-1573`). This avoids query-based uniqueness.

Coverage inspected:

- Same-unit full-cancellation/return contention: `tests/refund-ledger-foundation.emulator.test.mjs:156-168`.
- Full cancellation versus a different unit return: `170-180`.
- Partial-first and full-first sequential cases: `191-209`.
- Full cancellation with incomplete order-unit manifest: `182-189`.
- Partial terminal release and later unit reclaim: `538-575`.

The test file contains no explicit full-cancellation provider-outcome test: `cancellation_full` appears only in reservation/race cases. There is no direct test for full cancellation terminal release clearing the active full pointer, full cancellation processed state remaining exclusive, or a stale full-cancellation request after release/reclaim. Those branches exist at `1429-1455` and `1550-1559`, but code inspection is not a substitute for transition tests.

**Finding:** The shared transaction fence is a sound source-level exclusion boundary. Full-cancellation terminal and processed transitions still need focused tests, including their effect on later partial requests and stale/idempotent requests.

## Allocation integrity

### Verified in source and existing assertions

- Paise values are safe integers, nonnegative for amounts, and aggregate sums are checked for safe-integer overflow (`src/lib/refunds/ledger-model.ts:239-243, 366-425`). Currency is restricted to INR in child-set construction (`428-460`).
- Component names are restricted to a closed list, `merchandiseGross` and `couponDiscount` are required, canonical component key order is checked, and component delta relationships are validated (`366-425`).
- Child sets are sorted deterministically and check unique physical units, allocations, guards, generations and reservations; their amount and digest are derived from the sorted identities (`428-460`).
- Reserve input is normalized, duplicate physical units rejected, each selected unit compared to the order snapshot, and a full cancellation must include the complete unit set (`src/lib/refunds/ledger-store.ts:437-471`). Coupon and shipping input totals reconcile to the synthetic order source totals (`228-272`).
- Transaction input is re-normalized and digest-compared before writes (`500-509`). Persisted operation/manifest/child records and component hashes are revalidated in duplicate and provider-outcome paths (`275-412, 1034-1200`).
- Tests exercise invalid negative amounts, unsupported tax/other allocations, wrong shipping delta, missing required components, noncanonical component order, duplicate unit/allocation, order-level coupon/shipping mismatch, shipping remainder reconciliation, operation-manifest tampering and source-manifest tampering (`src/lib/refunds/ledger-foundation.test.mjs:60-109`; emulator test `248-315, 733-742`).

### Limits and gaps

- The order allocation source is caller-supplied synthetic fixture data, not trusted order-time pricing. `orderAllocationSnapshot` checks consistency and totals; it does not compute proportional coupon allocation or derive source components from a real order (`ledger-store.ts:228-272`). The 34/33/33 emulator case tests shipping remainder arithmetic only (`tests/refund-ledger-foundation.emulator.test.mjs:271-295`); it is not evidence of production coupon-allocation correctness.
- JavaScript object maps cannot retain duplicate identical property names after parsing. No test is needed for a duplicate-key object as a runtime map; malformed/unknown keys and duplicate physical components do need explicit persisted-shape tests if a serialized external manifest is introduced.
- The model rejects reordered component keys, but persisted tampering coverage does not independently mutate every component field, component hash, child digest, and child amount and then assert no operation/account writes. Existing tamper tests cover representative manifest/source mutations, not the full matrix.
- `approvedOther` and nonzero `taxBreakdown` fail closed by design, so those allocation categories remain unavailable pending policy approval.

**Finding:** Canonical arithmetic and child identity defenses are materially present. Production allocation is not validated; component tamper/failure-preservation coverage is incomplete and this fake-only source cannot establish policy allocation correctness.

## Provider outcome and account reconciliation issue

For a different provider refund ID already bound to an operation, `applyFakeProviderOutcome` writes an observed conflict event, freezes the account and returns `conflicting_operation_refund` (`src/lib/refunds/ledger-store.ts:998-1012`). The test explicitly sends a second `processed` outcome with a different refund ID and expects a conflict while `processedAmountPaise` remains at the first amount (`tests/refund-ledger-foundation.emulator.test.mjs:660-675`). The provider-ID collision branch similarly records/freeze-conflicts without adding a distinct reported processed amount (`ledger-store.ts:1256-1278`).

This is conservative against double-posting, but it does not satisfy the Phase 5.5.9 requirement to preserve independently verified provider money movement, including an actual processed overage or external refund. A conflict must not be silently counted as a new operation allocation, but a trusted distinct processed refund still needs an account-level provider-fact posting exactly once, with over-refund/account freeze and unresolved allocation mapping. The current fake foundation has no such separate account-level path. Because it is explicitly fake-only, this is an integration design blocker rather than evidence of a live payment defect.

## Transaction rollback and atomicity

Both store entry points call `assertRefundLedgerEmulatorDb` before use (`src/lib/refunds/ledger-store.ts:129-130, 414-415, 912-913`). Reserve transaction reads all capture/account/operation/manifest/order guard/unit guard and prior/destination documents before the first write (`492-697`); provider outcome reads capture/account/operation/event/order guard, manifests, source snapshot, allocations, reservations, generations/lifecycles/guards before the first write at `1241` (`943-1241`). All child/account/order-fence updates are in that transaction. A rejected transaction before commit cannot leave queued Firestore writes committed.

The failure-injection test queues writes and throws from `create`/`update` (`ledger-store.ts:104-121`) and checks account balance, operation query, order guard and unit guards after the rejected reserve (`tests/refund-ledger-foundation.emulator.test.mjs:317-329`). It does not assert absence of allocations, reservations, generations, lifecycles and financial events, nor does it inject failure into provider processing, terminal release or full cancellation. The test is useful, but does not prove every required boundary.

## Database isolation

`src/lib/refunds/ledger-emulator-db.ts:15-38` requires explicit emulator mode, the exact `demo-casaio-rules` project IDs, `127.0.0.1:18080`, and absence of Firebase credential-source environment variables. It creates a named Admin app with a synthetic ephemeral credential, refuses an already-present app with that name, and does not use a default app/database (`40-68`). The exported assertion requires object identity in a module-private `WeakSet`, the authorized database instance, and the same project ID (`72-80`). All three store entry points invoke it. Caller-provided flags or test actors alone do not authorize an arbitrary database.

The tests reject an injected Firestore object and project/environment drift (`tests/refund-ledger-foundation.emulator.test.mjs:352-372`). They do not individually test each forbidden credential source; the test harness deletes those variables before importing the module (`10-41`). The source check is present, but that branch lacks direct regression assertions. Production isolation also assumes this test-only module remains disconnected from application routes and that the process cannot be configured with a local service impersonating the loopback emulator. No production project or provider is reachable through this module's configured client path, but operational isolation is not established by code alone.

## Debug-log anomaly and isolated emulator check

The root `firestore-debug.log` was already marked modified in `git status` at audit start. Its SHA-256 was `D4C06A40162998BA61ABD4EC3BE625EDDB35B3B79B60258D6CFAAC89E271813B` before and after the isolated emulator start/stop and failed test-runner attempts. No log content was read, and the root file was not written or restored by this audit.

The cause of the earlier 5.5.13 hash sequence cannot be established from current evidence. Inspection of the installed Firebase CLI (`node_modules/firebase-tools/lib/emulator/downloadableEmulators.js:267, 361-365, 398-410`) shows it opens `${emulatorName}-debug.log` as a relative path in the CLI process working directory. Thus a CLI started with project-root CWD can write the root `firestore-debug.log`, regardless of a config file located elsewhere. The repo `firebase.json` has emulator ports but no log-path override, and `package.json` scripts invoke Firebase CLI from the repository root. A prior run from project root is one possible explanation, not a proven cause; an unrelated process or tool is also possible.

For this audit, a temporary config outside the repository pointed to the project's rules/index files by absolute path. The Firebase CLI was launched with that scratch directory as its CWD, explicit `--project demo-casaio-rules`, `--only firestore`, and a scratch `XDG_CONFIG_HOME`. The emulator reported the demo project and created its relative log in the scratch directory; the resolved path was outside the project. The emulator was stopped and the scratch directory removed after verifying it was the uniquely created temp path. This proves the isolated invocation did not target the protected root log. It does **not** make all future invocations safe: running existing npm emulator scripts from project root can still target it. Use a dedicated external CWD/config wrapper for any future run; do not invoke the current emulator scripts from root while the root log is protected.

The first CLI attempt could not read the global Firebase CLI config due OS `EPERM`; the isolated `XDG_CONFIG_HOME` avoided that global path without reading or changing it. Emulator startup then succeeded. The test runner itself did not start: `tsx` failed under Node.js 22.16.0 with `uv_os_get_passwd returned ENOMEM` while loading its temporary-directory helper. Two temporary startup shims did not resolve it. No test cases executed in this audit. The root log hash remained unchanged through these steps.

## Test coverage reviewed and current validation

The repository contains 35 `test(...)` cases in `tests/refund-ledger-foundation.emulator.test.mjs`, one Rules test in `tests/refund-ledger-rules.emulator.test.mjs`, and five pure-model tests in `src/lib/refunds/ledger-foundation.test.mjs`. The Rules case checks read/write denial for anonymous, customer, seller and admin contexts across the listed ledger collections (`tests/refund-ledger-rules.emulator.test.mjs:7-46`). The Phase 5.5.13 report's 36 emulator/Rules passing result is prior-phase evidence only.

Validation performed for this audit:

- Static inspection of source and assertions: complete for the listed ledger implementation/test files.
- Isolated Firestore emulator startup with demo project and external CWD: succeeded; no production service was contacted.
- Refund-ledger emulator/Rules test execution: **not run**; `tsx` startup failed before tests with the Node OS user lookup error above.
- Pure-model tests and TypeScript: not run in this audit.
- Root log hash before/after isolated run: equal; prior historical anomaly remains unexplained.
- Production/provider calls, data access, migration, deployment, and application changes: none.

## Findings by severity

### High

1. **Cross-payment rejection lacks complete state-preservation assertions.** Code validates order guard/payment identity before writes, but test `211-220` only asserts rejection and deterministic guard identity. Add a snapshot comparison covering the second account and all ledger destination collections.
2. **Distinct processed provider refund conflict does not preserve the reported processed amount.** Conflict branches freeze and record evidence without incrementing processed balance. Before integration, define a separate verified payment-level posting path for distinct provider facts and test duplicate/refund-ID collisions, over-refund and unallocated external refunds. Do not attach such a fact to a unit allocation without reviewed evidence.
3. **Tests could not be independently executed.** The test runner failure means the current code has static-review evidence plus prior report results, not reproduced Phase 5.5.13 execution. Resolve the Node/tsx `os.userInfo` environment failure or run in a supported isolated test environment before relying on emulator claims.

### Medium

4. **Full cancellation outcome coverage is missing.** Add full-cancellation release, processed, late processed, stale/idempotent request, and subsequent partial-return exclusion tests.
5. **Rollback assertions do not enumerate all child collections, and no provider-outcome transaction failure is injected.** Expand the reserve rollback test to assert allocations/reservations/generations/lifecycles/events are unchanged; add failure injection around processed posting and release to prove atomic account/child/order-fence preservation.
6. **Allocation mutation matrix is incomplete and inputs are synthetic.** Add persisted component/hash/digest/amount tampering tests with no-mutation assertions. Production order snapshot derivation and coupon policy remain separate prerequisites.

### Low

7. **No direct negative test per forbidden credential variable.** Source rejects `FIREBASE_CONFIG`, `GOOGLE_APPLICATION_CREDENTIALS`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY`, but the harness deletes them before module import. Add isolated subprocess tests that set each name to a dummy non-secret value and assert fail-closed behavior.
8. **Emulator log protection is invocation-dependent.** Firebase CLI chooses the log path from CWD; repository-root scripts remain capable of writing the root file. The external-CWD procedure is safe when followed, but no permanent project-level guard exists.

## Remaining blockers before ledger integration

- Re-run the 35 ledger emulator cases and Rules test in an isolated environment; run pure-model tests and record exact results.
- Add no-mutation assertions for cross-payment rejection and all transaction failure boundaries.
- Add full cancellation terminal/processed transition tests and direct transaction contention coverage.
- Design and test preserving distinct, verified provider refund facts without misallocating them to an operation/unit.
- Supply trusted server-derived capture and immutable order allocation inputs; define production coupon/tax/shipping sources and approvals.
- Keep the foundation disconnected from application cancellation/return routes until separate security, provider, old-writer fence, finance authorization, reconciliation and capacity gates pass.

## Exact next safe development step

Make a narrowly scoped, test-only verification patch: add deep before/after state assertions for the cross-payment attempt; add full-cancellation release/processed and provider-transaction rollback cases; and add a verified account-level external-refund evidence case that demonstrates one-time posting and account freeze without unit allocation. Then run these tests using a supported Node/tsx environment with the emulator CLI launched from an external working directory and explicit demo project configuration. Do not connect the ledger to existing cancellation or customer-return paths in that step.
