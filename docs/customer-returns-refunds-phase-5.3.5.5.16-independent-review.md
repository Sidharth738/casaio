# Casaio Phase 5.3.5.5.16 — Independent Review of 5.5.15 Remediation

## Verdict: CONDITIONAL PASS

The reviewed non-production ledger foundation and the Phase 5.5.15 assertions substantiate the main remediation claims: cross-payment unit claims fail without partial ledger mutation; full cancellation and partial returns share a transactionally read/written order guard; processed refunds cannot be turned into released reservations by a later failure observation; and a second processed provider refund can be recorded once as unallocated payment-level movement while freezing further submissions.

This verdict means only that the foundation may proceed to a separately scoped integration-readiness assessment. It does **not** authorize application-route integration, a real provider adapter, refund submission, migration, production data access, or deployment. Important assurance items remain before implementation relies on this foundation: concurrency tests do not force deterministic interleavings, the exact-duplicate path does not recheck required posting evidence, and provider refund-ID uniqueness scope has not been confirmed for Casaio's Razorpay account. The existing 5.5.15 report remains `HOLD` for its disclosed protected-log handling uncertainty; this review did not investigate that history or inspect the protected file.

## Scope and evidence

Reviewed the 5.5.15 report and actual source/test assertions, including:

- `src/lib/refunds/ledger-store.ts`: `reserveFakeChildSet`, `verifyExistingOperationChildSet`, `applyFakeProviderOutcome`, transaction write helpers and failure injection.
- `src/lib/refunds/ledger-model.ts`: `UnallocatedProviderRefundRecord`, `providerRefundKey`, `assertSafePaise`, `canonicalJson`, `validateComponents`, and deterministic child/operation identity helpers.
- `src/lib/refunds/ledger-emulator-db.ts`: `assertExplicitDemoConfiguration`, `getRefundLedgerEmulatorDb`, `assertRefundLedgerEmulatorDb`.
- `tests/refund-ledger-foundation.emulator.test.mjs`: fixture safety checks, complete collection snapshots, cancellation, cross-payment, processed-state, unallocated movement, retry and rollback tests.
- `tests/refund-ledger-rules.emulator.test.mjs`: browser-role denial matrix.
- `tests/fixtures/fake-refund-provider.mjs` and the temporary TypeScript loader described by the 5.5.15 report.
- `firestore.rules`: explicit server-only webhook matches and the final default-deny rule.
- `docs/customer-returns-refunds-phase-5.3.5.5.15-hold-remediation.md`.

No application route references the new `ledger-store` or emulator database modules in the searched `src/app` and `src/lib` paths. The reviewed store is intentionally fake-provider-only and is not an active refund path.

## 5.5.15 claim review

| Claim | Source and assertion evidence | Review |
|---|---|---|
| Cross-payment physical-unit rejection preserves state. | `ledger-store.ts:416-501, 612-640` reads the stable order/unit guards and validates their payment/order identity inside `reserveFakeChildSet`'s transaction before writes. Tests at `refund-ledger-foundation.emulator.test.mjs:349-375` snapshot every collection in `LEDGER_COLLECTIONS` (`:9-14, 132-140`) after setup and compare the entire snapshot after rejection. The second case removes the shared order fence before taking its baseline and verifies the attempted claim still leaves the post-setup state unchanged. | **Substantiated.** The snapshot list covers all collection names written by this store; the extra `refundWebhookDeliveries` collection is harmless. These tests prove field-level equality for the seeded test state, not arbitrary production data. |
| Full cancellation and partial returns are exclusive. | `reserveFakeChildSet` reads the order cancellation guard in the same transaction as the payment/account and unit guards (`ledger-store.ts:475-501`), checks active/processed full cancellation and active partial claims (`:550-578`), then writes the guard and account with the child set (`:793-909`). Release updates all child reservations/lifecycles/unit guards and the account in one transaction (`:1662-1715`). Processed full cancellation retains the full-operation pointer and sets the order guard to `cancellation_processed` (`:1824-1833`). Tests at `:172-225, 227-293, 295-347` cover simultaneous claims, both sequential arrival orders, terminal release, partial request after verified release, release-vs-partial concurrency, processed exclusion, and transaction rollback. | **Substantiated for the fake emulator store.** The exclusivity boundary is a shared guard document, not query-based uniqueness. The concurrency tests are not deterministic interleaving tests (see finding H-1). |
| Processed is irreversible against later failure. | `applyFakeProviderOutcome` detects prior processed evidence and routes contradictory status to a conflict/freeze branch (`ledger-store.ts:1517-1595`). Its failed-terminal release path also refuses release after submission intent (`:1650-1695`). Processed posting consumes child exposure and updates account, operation, provider record, posting event, and order guard in one transaction (`:1733-1880`). Tests at `refund-ledger-foundation.emulator.test.mjs:295-329, 645-697` assert consumed children and unchanged processed totals after a later failure; concurrent processed/failed arrivals assert one processed amount and a frozen account. | **Substantiated for tested paths.** The race test is concurrent but lacks a barrier forcing both transactions to observe the same initial version. |
| A distinct processed refund ID is not omitted or assigned to a unit. | `UnallocatedProviderRefundRecord` contains provider/account/environment/payment/order/refund identity, processed status, integer paise, currency and `allocationStatus: 'unallocated'` (`ledger-model.ts:204-224`). A key is deterministically derived from provider, merchant namespace, environment, payment ID and refund ID (`ledger-model.ts:317-326`). In `applyFakeProviderOutcome`, a second processed ID after an operation already has a different refund key writes the unallocated fact, deterministic posting event, observation, account balance/freeze and reconciliation state transactionally (`ledger-store.ts:1076-1262`). Tests at `refund-ledger-foundation.emulator.test.mjs:858-935` check preserved identity/amount, absence of unit/allocation/reservation fields, balance inclusion, frozen submissions and no rebinding. | **Substantiated as a fake-provider foundation behavior.** It is not proof that a real Razorpay event is authenticated or that the account identity mapping is correct. |
| Repeated/conflicting provider observations are idempotent and preserve the first fact. | Same event IDs compare an observation digest and only identical observations return duplicate (`ledger-store.ts:994-1017`). Existing unallocated records require matching stored identity, amount, status and a matching deterministic posting marker before duplicate acceptance (`:1019-1074, 1117-1164`). Competing evidence freezes the account without overwriting the first fact. Tests at `refund-ledger-foundation.emulator.test.mjs:936-1022` cover same-event replay, new-event replay, amount conflict, delayed failure, altered identity under a reused event ID, and missing posting-marker quarantine. | **Substantiated for these identity and amount cases.** The model's refund key includes payment ID. Whether the provider guarantees refund IDs are unique only within a payment or across the merchant account remains externally unverified. |
| Over-refund accounting and account freeze work for unallocated movement. | The distinct processed fact contributes to `processedAmountPaise`, computes `overRefundPaise`, sets `reconciliationRequired` and `refundSubmissionsBlocked`, and does not add child allocation references (`ledger-store.ts:1195-1262`). Safe-integer overflow is retained as evidence and freezes the account (`:1217-1235`). Tests at `refund-ledger-foundation.emulator.test.mjs:1081-1100, 1158-1172` exercise over-capture and provider amount above verified capture. | **Substantiated within fake test bounds.** Overflow is deliberately not representable as a cumulative safe integer; it is quarantined/frozen rather than folded into a fabricated balance. |
| Transaction failures do not partially commit queued writes. | `testOnlyFailAfterQueuedWrites` is validated and throws inside the transaction after queued writes (`ledger-store.ts:38, 58, 74, 108` and call sites). Tests at `refund-ledger-foundation.emulator.test.mjs:331-347, 472-490, 1102-1116` compare snapshots after injected cancellation release, child-set reservation and unallocated-movement failures. | **Substantiated for Firestore transaction aborts in the emulator.** It does not simulate a network loss after a successful commit where the caller cannot tell whether commit succeeded; the idempotency/reconciliation behavior for such real transport ambiguity still needs integration testing. |
| Emulator execution is reproducible using a temporary loader. | The 5.5.15 report documents the `tsx` startup failure and an alternate `node --experimental-loader` command, with Firestore CLI launched from a temporary working directory and test process run against demo project `demo-casaio-rules` (`5.5.15-hold-remediation.md:61-88`). The test file sets explicit demo IDs, loopback emulator host, removes selected credential variables, and refuses obvious live/production configuration (`refund-ledger-foundation.emulator.test.mjs:7-60`). | **Reported, not rerun in this review.** The temporary loader transpiles TypeScript using `transpileModule`; that is a test execution workaround, not a supported project runner or type checker. The separate `tsc` result is reported in the prior report. The loader also stubs `server-only`, so it does not prove Next.js client/server bundling enforcement. |

## Detailed findings

### High — Concurrent tests do not force a shared-read interleaving

The tests use `Promise.all` / `Promise.allSettled` for competing claims, release-vs-claim, processed-vs-failed, concurrent reclaims, and distinct refund IDs (`refund-ledger-foundation.emulator.test.mjs:172-196, 262-293, 675-698, 719-737, 1024-1051`). This is useful actual emulator contention coverage, but the test does not hold both transactions at a barrier after reading the same initial snapshots. A passing run therefore does not prove that the specific stale-read interleaving was forced or repeatably reproduced.

**Disposition:** Before an implementation relies on these guarantees, add deterministic transaction/barrier tests where feasible. At minimum, use an instrumented transaction adapter or controllable pre-commit hooks to force both workers to reach the same read boundary, then assert one commit, transaction retry/rejection of the loser, and exact post-state. Keep emulator transaction tests too; a fake barrier alone does not establish SDK semantics.

### High — Provider refund-ID uniqueness scope is not established

`providerRefundKey` includes `paymentId` as part of the key (`ledger-model.ts:317-326`). That is deterministic and prevents same-payment duplicate posting, but the code cannot detect a refund ID reused or misassociated across two different payment IDs in the same merchant account because those IDs produce different document keys. The Phase 5.5.15 tests exercise same-payment repeated IDs and identity conflict (`refund-ledger-foundation.emulator.test.mjs:936-999, 1118-1142`), not cross-payment reuse. No real provider behavior or account setting was verified.

**Disposition:** Keep account-specific refund-ID uniqueness and idempotency semantics as a blocker for any real provider adapter. Confirm the Razorpay identifier uniqueness scope and reconciliation semantics from authoritative account/provider evidence. Then choose a provider-reference index key capable of enforcing the confirmed scope, or explicitly document why payment-scoped identity is sufficient. Do not infer a new refund from a cross-payment key mismatch.

### Medium — Allocation manifest integrity matrix remains partial

The store recomputes canonical input digests, sorts physical units, rejects duplicate unit keys, validates trusted order snapshot equality and binds child-set hashes during reservation (`ledger-store.ts:439-473, 497-511, 612-640`). Tests verify aggregate equality and one child-set tamper (`refund-ledger-foundation.emulator.test.mjs:148-169, 403-413`), exact coupon/shipping totals and deterministic paise shares (`:415-450`), and one order allocation source tamper (`:452-470`). They do not independently exercise each component hash/amount/delta mutation, missing component, duplicate/unknown component, reordered component encoding, every digest field mismatch, or state preservation for each tamper class.

**Disposition:** Add a table-driven tamper suite before financial integration. Each case should snapshot operation, manifest, allocations, child reservations/generations, guards, account, and financial events and prove invalid evidence is rejected before any balance/claim mutation (or that a deliberate conflict mutation is limited to the documented quarantine/freeze records).

### Medium — Exact duplicate event can bypass missing-posting-marker quarantine

`applyFakeProviderOutcome` returns `duplicate_observation` as soon as an existing observation has the same digest (`ledger-store.ts:994-1000`). The integrity check for an unallocated fact's deterministic posting marker occurs later (`:1019-1037` and `:1127-1140`). The marker-deletion test at `refund-ledger-foundation.emulator.test.mjs:1001-1022` deletes the marker, then replays the fact with a **new** event ID; it does not retry the original event ID. If the canonical unallocated posting marker were missing while the original event document remained, an exact redelivery would take the early duplicate return and would not quarantine the missing posting evidence.

This does not create a second posting, but it can classify a damaged financial record as a harmless duplicate and leave the missing effect evidence undiscovered. The same early duplicate branch also does not independently verify the canonical posting marker for ordinary processed observations.

**Disposition:** Before adapter integration, require the duplicate branch to validate the persisted outcome's required financial effect marker and associations before returning a duplicate outcome. If required evidence is absent or mismatched, write only conflict/quarantine evidence and freeze the account; do not repost or release. Add tests that delete the posting marker and replay the *same* event ID and digest for both mapped and unallocated processed outcomes, asserting no financial amount changes and reconciliation is blocked.

### Medium — Credential-source fail-closed branches are not individually regression-tested

`assertExplicitDemoConfiguration` requires explicit demo IDs and emulator host and refuses external credential environment variables (`ledger-emulator-db.ts:15-40`); the database is a named app with fixed demo project and ephemeral synthetic credential (`:43-68`), and store entry points validate object identity via a `WeakSet` (`:71-80`). The test launcher deletes selected credential variables and checks project/live-mode values (`refund-ledger-foundation.emulator.test.mjs:16-47`), while tests check injected database and environment drift (`:514-534`). It does not independently set each forbidden credential source and assert fail-closed behavior. Also, those checks protect only this demo-only adapter; they are not an infrastructure fence for a future production database adapter.

**Disposition:** Add isolated child-process tests for each forbidden credential variable and each missing/wrong emulator/project variable, verifying no Firebase app initializes. Keep infrastructure/secret-manager and deployment identity restrictions as separate production gates.

### Medium — Alternate loader does not validate Next.js server-only boundary

The prior report's workaround replaces the `server-only` module with an empty module (`refund-ledger-foundation.emulator.test.mjs:49-59`, with its temporary loader described in the report at `5.5.15-hold-remediation.md:71-85`). This permits direct Node tests of the module but removes the package boundary enforcement for that test process. A scoped source search found no application imports of these ledger modules; the store and emulator DB both import `server-only` (`ledger-store.ts:1`, `ledger-emulator-db.ts:1`).

**Disposition:** The stub is acceptable only as a narrow test workaround. Add a Next.js build/bundle boundary check when an application adapter or route is introduced. Do not treat the stubbed test as proof the module cannot enter a client bundle.

### Low — Protected-log preservation remains unknown, and this review did not inspect it

The 5.5.15 report states that an unscoped `git diff --check` traversed the pre-existing dirty protected log and emitted diagnostics, so its preservation status cannot be proven (`5.5.15-hold-remediation.md:3, 17, 31, 97`). This phase's restriction expressly prohibited reading, hashing, restoring or otherwise investigating that file. No conclusion is made here about its current bytes or historical change. This is a worktree-handling issue, not evidence of a refund-ledger transaction defect.

## Security Rules and server-only boundary

`firestore.rules:368-370` denies all unmatched document reads and writes. The ledger collection names are not otherwise granted to browser users. `refund-ledger-rules.emulator.test.mjs:8-14, 18-48` seeds every listed collection with Rules disabled, then verifies read and write denial for anonymous, customer, seller and admin browser contexts. It includes `unallocatedProviderRefunds`.

This test supports browser-client denial under the supplied Rules. Firebase Admin SDK access bypasses Firestore Rules; the rules suite does not constrain Admin SDK callers. The current ledger store's non-production boundary is application-code-enforced by its demo-only database module, fake provider types, environment checks and authorized database object identity. No deployment-level identity or network policy was inspected, and no production adapter exists. This is acceptable for the isolated foundation, but not a production security conclusion.

## Test evidence and limitations

No tests or emulator processes were run during this read-only review. The prior Phase 5.5.15 report records 49/49 Firestore emulator/Rules tests, 5/5 pure model tests, TypeScript and targeted ESLint as passed; the exact alternate-loader and emulator commands are recorded there (`5.5.15-hold-remediation.md:61-98`). I inspected the actual assertions cited above but did not independently reproduce those counts.

Validation in this review consisted of scoped source/test/document reads and reference searches only. No Git diff/status command was run. The protected log was not read, opened, hashed, changed or otherwise examined. `.env.local` and credentials were not accessed. No provider or production operation occurred.

## Integration-blocker assessment and next step

The reviewed foundation has no demonstrated critical transaction defect within its fake-only scope. However, **production/refund-route integration remains blocked** by independent requirements that this foundation does not satisfy:

1. deterministic concurrency interleaving tests and the broader allocation-tamper matrix should be added before the implementation's invariants are relied upon by a real adapter;
2. account-specific Razorpay refund-ID uniqueness, status semantics, and idempotency behavior must be confirmed before key scope and provider reconciliation are finalized;
3. provider evidence must be authenticated and associated to the canonical captured payment; the current `fake_test_fixture` source does not establish that;
4. the old-version refund-submission fence and deployment/operational boundary remain separate prerequisites described by prior gate work;
5. finance/accounting decisions, legacy census, production ledger rules/indexes and migration plans remain outside this non-production foundation.

Recommended next step: address the deterministic interleaving, manifest-tamper, and credential-source test gaps in a bounded non-production test phase, while separately completing the Razorpay account evidence checklist. Then commission an integration-readiness assessment. Do not connect this store to a route or enable refund submission as a result of this review.

## Files changed and validation

Only this review document was created. No application code, tests, configuration, environment files, Rules, provider settings, production data, or existing worktree files were changed. No tests were run in this phase; prior test results are identified above as reported evidence rather than results reproduced by this review.
