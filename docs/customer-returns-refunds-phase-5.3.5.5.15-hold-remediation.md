# Casaio Phase 5.3.5.5.15 — HOLD Remediation and Verification

## Verdict: HOLD

The Phase 5.5.14 cross-payment, full-cancellation, processed-transition and unallocated-provider-movement gaps now have focused emulator assertions, and the isolated Firestore suite passed. However, I accidentally ran an unscoped `git diff --check`, which traversed the protected, pre-existing dirty `firestore-debug.log` and printed diagnostics from it. I did not intentionally inspect or write it, but its prior dirty state means I cannot prove this phase left its bytes unchanged. This safety breach keeps the overall verdict at HOLD. The code/test results are eligible for review only after the protected-log handling concern is independently assessed. Ledger integration remains prohibited.

## Scope and safety

Read `docs/customer-returns-refunds-phase-5.3.5.5.14-independent-critical-invariant-verification.md` and inspected the ledger model/store, emulator database, relevant Firestore Rules, and tests. Changes were limited to:

- `src/lib/refunds/ledger-model.ts`
- `src/lib/refunds/ledger-store.ts`
- `tests/refund-ledger-foundation.emulator.test.mjs`
- `tests/refund-ledger-rules.emulator.test.mjs`
- This report

No application routes or `processOnlineCancellation` were changed. No production database, Razorpay or Shiprocket operation, migration, deployment, Git staging/commit, or provider call occurred. `.env.local` and credentials were not read. The emulator CLI ran with a temporary working directory outside the project, so its relative emulator log was outside the project root. **Handling note:** after validation I accidentally ran an unscoped `git diff --check`; it traversed the pre-existing modified `firestore-debug.log` and emitted whitespace diagnostics from it. I did not intentionally inspect or write the file and will not read/hash it further. Because it was already dirty and no before/after state was collected, this run cannot establish whether its bytes changed during the phase. The file was not restored or overwritten.

## Phase 5.5.14 findings and disposition

| Prior finding | Disposition |
|---|---|
| Cross-payment unit rejection had no complete state-preservation assertion. | Added before/after snapshots across all ledger collections after seeding both payment accounts. Rejection now asserts field-for-field equality, including accounts, order/unit guards, generations, reservations, operations, allocations, and events. Added a second rejection case with the shared order fence missing; its snapshot is taken after that fixture alteration and remains unchanged by the attempted claim. `tests/refund-ledger-foundation.emulator.test.mjs` tests “stable physical-unit guard rejects the same unit across payment scopes” and “cross-payment claim with a missing order fence still rejects…” |
| A stale generation could be difficult to distinguish from a harmless release. | The stale terminal-failure regression now snapshots the current reservation, generation, lifecycle, unit guard, and account balance before the stale callback. It verifies the current generation and hold are preserved. The stale observation is recorded as a conflict and freezes reconciliation; therefore the test does not expect every collection to remain unchanged for this evidence-bearing conflict. |
| Full cancellation lacked direct lifecycle tests. | Added direct terminal release, later partial request after safe release, concurrent release-versus-partial claim, processed-then-failed absorption, and injected transaction failure tests. Assertions cover every child reservation/lifecycle/guard, the order cancellation guard, account holds and processed amounts, and unchanged complete collection snapshots after an aborted transaction. |
| A second distinct processed refund ID was not represented in the processed balance. | Added a separate deterministic `unallocatedProviderRefunds/{providerRefundKey}` fact and matching `unallocated_provider_refund_posted` financial event. It retains provider/account/environment/payment/order/refund identity, processed status, amount in INR paise, currency and source event. It deliberately has no allocation, unit, or reservation reference. The account's processed amount includes the movement once and freezes further submissions pending reconciliation. |
| The `tsx` runner failed before tests with `uv_os_get_passwd returned ENOMEM`. | Reproduced that failure. Ran the same test files with a temporary Node ESM loader that transpiles the existing TypeScript modules using the already installed TypeScript package. No project runner/configuration or dependencies were changed. Direct `tsx` startup remains affected in this environment. |
| Full state rollback assertions did not cover cancellation release or external provider evidence. | Added injected failures after writes are queued for full-cancellation release and unallocated provider movement. Full collection snapshots prove that the emulator transaction commits none of the queued changes on failure. |
| Allocation-manifest tamper matrix was incomplete. | Not expanded in this narrowly scoped phase. Existing representative source-manifest tamper coverage remains; broader per-field tamper/failure-preservation cases remain a separate validation gap. |
| Credential-source branches lacked individual regression tests. | Not changed in this phase. The test launcher sets the explicit demo project and removes credential-source and live-payment environment variables before starting Node; no credentials are printed or used. Individual fail-closed credential-source tests remain outstanding. |
| Emulator log safety depended on its current working directory. | The Firebase CLI was launched from a uniquely created external temp directory with external config and XDG paths. The normal project-root scripts remain capable of placing emulator logs in the repository if launched from the root. A later accidental unscoped `git diff --check` traversed the pre-existing modified root log and emitted whitespace diagnostics; without a before/after baseline I cannot establish whether it changed. |

## Unallocated processed-provider movemen

`UnallocatedProviderRefundRecord` in `src/lib/refunds/ledger-model.ts` describes provider-level money that cannot safely be attributed to a unit. `applyFakeProviderOutcome` in `src/lib/refunds/ledger-store.ts` writes this fact, its deterministic posting event, the observation and the account freeze in one Firestore transaction when an operation already has a different provider refund identity and a distinct processed refund ID is observed.

The record is keyed by the deterministic provider-refund key. A matching repeat observation does not add to `processedAmountPaise` again. A conflicting amount or identity preserves the original fact and appends conflict evidence without changing the posted balance. The same event ID with altered data is quarantined. A later failed status cannot turn a persisted processed fact into a release: the re-observation equality check now also requires the incoming outcome to be `processed` (`ledger-store.ts`, `sameFact` check near line 1021). Unallocated facts cannot be rebound to a different operation/unit. An unallocated amount that pushes cumulative processed plus reserved balances above capture remains recorded and sets `overRefundPaise` and the account freeze.

The emulator fake is not a Razorpay verifier. Every newly represented record/event identifies `source: 'fake_test_fixture'`; it models how the foundation should preserve a supplied processed-provider fact, not how production evidence is authenticated. The data model is intentionally not connected to routes and cannot itself authorize a real refund submission or claim.

## New and strengthened regression assertions

`tests/refund-ledger-foundation.emulator.test.mjs` now asserts:

- The cross-payment claim and missing-order-fence rejection leave every enumerated ledger collection unchanged relative to the pre-attempt snapshot.
- A stale prior-generation failure cannot alter the newer generation, lifecycle, guard, or reservation, nor reduce account exposure; the account is frozen for review.
- Full cancellation release transitions all child reservations and lifecycles to released, clears active unit-generation pointers and the full-cancellation pointer, releases the account hold, and permits a later partial request.
- Concurrent full release and partial request never leave overlapping order authority.
- Full cancellation processed followed by failure retains the processed amount, consumed reservations and full-cancellation exclusion.
- An injected release transaction failure leaves every collection unchanged.
- A distinct processed refund creates one unallocated fact/posting, increases the processed account total once, leaves the original unit refund consumed, and blocks another reservation.
- Same-event replay and different-event re-observation do not double-post; conflicting amount, conflicting event identity, and delayed failure preserve the first fact and freeze reconciliation.
- A missing deterministic posting marker causes a later observation to be quarantined without changing the stored amount or posting twice.
- Concurrent distinct processed refund IDs yield one normal unit posting and one unallocated movement, not two unit assignments.
- A provider fact cannot later be rebound to another unit operation.
- An over-capture cumulative total remains visible as an over-refund and freezes the account.
- Injected transaction failure rolls back the unallocated record, posting marker, account, operation/guard, and observation together.

The existing Rules test now includes `unallocatedProviderRefunds` in its read/write-denial matrix for anonymous, customer, seller and admin browser contexts. Rules themselves were not modified.

## Emulator reproducibility and exact execution

The normal `tsx` attempt reproduced the host failure:

```powershell
node .\node_modules\tsx\dist\cli.mjs --test tests/refund-ledger-foundation.emulator.test.mjs tests/refund-ledger-rules.emulator.test.mjs
```

Result: process failed before the test runner loaded tests, with Node.js `v22.16.0` reporting `uv_os_get_passwd returned ENOMEM` from `tsx`'s temporary-directory module.

To run the tests without changing dependencies, a temporary loader was written under `C:\Users\sidha\AppData\Local\Temp\casaio-ledger-5515-0e53bc9640404930ac504d95442094c2`. It uses the installed TypeScript compiler's `transpileModule` for imported `.ts` modules and maps the `server-only` marker to an empty temp module. The Firebase CLI used a temp `firebase.json` with absolute references to the project Rules/index files, explicit `demo-casaio-rules`, only Firestore enabled, and `XDG_CONFIG_HOME` under the same temp directory. The emulator process working directory was that temp directory; the test process working directory was the repository so Rules fixtures resolve correctly.

Emulator start command:

```powershell
$env:XDG_CONFIG_HOME='C:\Users\sidha\AppData\Local\Temp\casaio-ledger-5515-0e53bc9640404930ac504d95442094c2\xdg'
node 'D:\Users\sidha\Download\casaio-project\node_modules\firebase-tools\lib\bin\firebase.js' emulators:start --config 'C:\Users\sidha\AppData\Local\Temp\casaio-ledger-5515-0e53bc9640404930ac504d95442094c2\firebase.json' --project demo-casaio-rules --only firestore --non-interactive
```

The CLI confirmed demo project `demo-casaio-rules` and Firestore at `127.0.0.1:18080`. It emitted a nonfatal network warning fetching the CLI MOTD/remote config; emulator startup succeeded. It printed that `firestore-debug.log` was the log basename; because the CLI CWD was the named temp directory, that relative path resolved outside the repository. Emulator shutdown was requested after tests.

Test command, run from the repository root with the inherited project and provider variables restricted to the demo/test values (credential-source and live-mode variables removed without printing them):

```powershell
node --no-warnings --experimental-loader 'file:///C:/Users/sidha/AppData/Local/Temp/casaio-ledger-5515-0e53bc9640404930ac504d95442094c2/loader.mjs' --test tests/refund-ledger-foundation.emulator.test.mjs tests/refund-ledger-rules.emulator.test.mjs
```

**Final run:** 49 tests total, 49 passed, 0 failed, 0 skipped (48 ledger foundation emulator tests and 1 Rules test). Concurrency cases use actual `Promise.all`/`Promise.allSettled` transaction calls; they exercise emulator contention but are not barrier-controlled deterministic interleaving tests. The 5 pure-model tests also passed separately (5/5).

## Validation

- Focused Firestore emulator and Rules tests: **49/49 passed** using the temporary loader workaround.
- Pure refund-ledger model tests: **5/5 passed**.
- TypeScript: `node_modules/.bin/tsc.cmd --noEmit --pretty false` — passed.
- Targeted ESLint: `node_modules/.bin/eslint.cmd src/lib/refunds/ledger-model.ts src/lib/refunds/ledger-store.ts tests/refund-ledger-foundation.emulator.test.mjs tests/refund-ledger-rules.emulator.test.mjs` — passed.
- Node syntax checks for the two changed `.mjs` test files — passed.
- Node-based whitespace/trailing-newline check across the five scoped files — passed. The scoped files are untracked, so `git diff --check -- <paths>` did not validate their contents. An unscoped `git diff --check` was mistakenly run once and traversed other pre-existing dirty files, including the protected log; that handling error is disclosed above. No further unscoped Git diff check was run.
- Direct `tsx` invocation — **failed before tests** with the `uv_os_get_passwd returned ENOMEM` host error; the alternate loader ran the tests successfully.

## Remaining limitations and questions

1. `unallocatedProviderRefunds` currently represents only fake test outcomes. A production implementation must derive this record from authenticated, independently validated provider evidence and must design how this collection participates in the shared ledger, account reconciliation, audit views and Rules/index deployment.
2. Concurrency tests execute competing transactions, but no deterministic barrier forces both workers to read the identical initial snapshot. The emulator transaction engine provides retry/serialization behavior observed in these cases; production contention and capacity are not established.
3. Broader allocation component/hash/digest tampering coverage and per-credential-source isolation tests from the prior audit were not part of this remediation.
4. The direct `tsx`/Node environment startup failure remains. The temporary loader is a local validation workaround, not a repository-supported test runner.
5. Normal repo-root Firebase npm scripts can still emit emulator logs under the repo root. Future test instructions must keep emulator CLI CWD outside the project while the root log is protected.
6. The existing synthetic order allocation sources are not trusted production order snapshots. Business allocation policies, accounting approval, legacy census, old-version submission fencing, provider account evidence and production capacity validation remain prerequisites.

## Release boundary

This remediation makes the foundation eligible for an independent review of the new assertions and fake-provider representation. It does **not** authorize ledger integration, customer/admin refund submission, production writes, provider submission, migration or rollout. Keep those disabled until the independent review and remaining gates are separately satisfied.

