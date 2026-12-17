# Casaio Phase 5.3.5.5.12 — Independent Non-Production Ledger Foundation Audit

## Verdict

**FAIL — do not accept this foundation as conformant with the normative ledger design or use it as the starting point for provider-connected processing.** The new module is isolated from current routes and accepts only fake provider identities, which contains the findings from production today. However, local emulator executions reproduced two invariant violations: a processed unit can be released and reclaimed after a later failed observation, and the same physical unit can be claimed under two different payment scopes. Other gaps affect cancellation exclusivity, allocation arithmetic, and environment binding. Correct these before any future provider adapter or customer/admin integration.

This is an audit of the current local source and tests. No production Firebase, payment, refund, Razorpay, or Shiprocket operation was accessed. The legacy cancellation implementation was not changed or connected.

## Findings

### High — A failure observed after processing can release a processed unit and permit a second claim

In `src/lib/refunds/ledger-store.ts:821-830`, nonterminal `failed`, `pending`, and `unknown` observations unconditionally set the operation projection to `submission_unknown`, even if it was already `processed`. More seriously, the terminal-failure branch at `:833-871` checks for `submissionStartedAt` and amount/history flags, but does not reject an operation or child already processed. It changes every child reservation and lifecycle to `released`, clears each guard's `activeGenerationId`, and marks the operation released (`:848-863`). The prior processed amount remains in the account. `reserveFakeChildSet` then considers that generation safely released and creates a new generation if no attempt document exists (`:304-337`).

I reproduced this against the isolated emulator: processed refund → terminal failed event for the same refund ID → new reservation of the same unit. The failed event returned `released_terminal_failure`; the next claim returned `reserved`. This directly contradicts the rule that a failure after processing cannot downgrade, release, or make the unit reusable (consolidated specification §5.5.7.B.2 and §5.5.9.G transitions 7, 9, 10; standalone 5.5.9 report lines 43–47).

**Required remediation:** before any failure/pending/unknown branch, detect an existing verified processed posting/provider-refund fact. Preserve the processed state and every consumed child, append the contradictory observation, freeze the account and require reconciliation. A failed event must never change a processed reservation to released. Add both event orderings and a subsequent reclaim-denial assertion.

### High — Physical-unit guard identity is payment-scoped, so a second capture bypasses the guard

`src/lib/refunds/ledger-model.ts:310-315` hashes `paymentKey` into `unitGuardId`. The normative guard is stable for `(Casaio order, order item, unit index)` and deliberately independent of payment, operation, request, allocation, and reservation (consolidated specification §5.5.2.A, lines 578–636). `reserveFakeChildSet` uses that ID for its uniqueness check (`src/lib/refunds/ledger-store.ts:255-260, 299-337`).

I reproduced two successful reservations for the same order/item/unit using two different fake captured-payment scopes; the guard IDs differed. If duplicate captures or mismatched payment associations exist, each capture can therefore claim the same physical unit.

**Required remediation:** remove payment scope from the stable unit-guard identity; retain payment identity in the immutable generation and reservation bindings. Add a cross-payment-scope same-unit contention test.

### High — `cancellation_full` does not enforce full-order completeness or order-wide cancellation/return exclusivity

`reserveFakeChildSet` accepts a caller-supplied `units` array and an `operationType` (`src/lib/refunds/ledger-store.ts:44-51, 219-249`). It does not load trusted order items/quantities, verify that a `cancellation_full` contains every physical unit, or read/write the deterministic order-level cancellation guard required by the design. The existing race test supplies only one unit to both the cancellation and return operations (`tests/refund-ledger-foundation.emulator.test.mjs:144-155`), so it proves only same-unit exclusion.

**Failure scenario:** a multi-unit order's `cancellation_full` claims one unit; a return for a different unit then uses a different unit guard and can also reserve. This is incompatible with full-order cancellation exclusivity and the specification's requirement that both operations serialize on an exact order guard and the account (§5.5.2.B, §5.5.4.B, and §5.5.9.G transitions 2–3).

**Required remediation:** either make this fake foundation reject `cancellation_full` until it has trusted order completeness and order-guard inputs, or implement a bounded full-order validator and deterministic cancellation guard with all-child atomicity. Test both arrival orders and a partial cancellation input against a multi-unit order.

### High — Injected Firestore client is not bound to the verified emulator

`LedgerDb` is any injected `Pick<Firestore, 'collection' | 'runTransaction'>` (`src/lib/refunds/ledger-store.ts:23`). `ensureLocalEmulatorOnly()` validates process environment values (`:74-90`), but none of the exported methods validates that the injected client itself targets the fixed loopback emulator (`:131-132, :219-221, :561-563`). `admin.ts` pins its own client to the emulator when initialized after the environment guard (`src/lib/firebase/admin.ts:21-31, 47-61`), but the store does not require or verify that instance; an already-created or separately constructed cloud Firestore client could be passed while the process environment claims emulator mode.

Current application code has no route/caller for the store, and `NODE_ENV=production` is rejected by the shared environment resolver. Thus no current production route reaches this code, but the stated invariant that the injected database is checked against the intended non-production environment is not established for all callers.

**Required remediation:** eliminate arbitrary Firestore injection from runtime exports, or accept a client constructed by a private emulator-only factory whose project and emulator endpoint are bound before initialization. Add a negative test passing a non-emulator client/adapter while emulator variables are set.

### Medium — Allocation validation does not bind component amounts to refund deltas or preserve required provenance

`validateComponents` checks integer safety, a few signs, and a nonnegative aggregate (`src/lib/refunds/ledger-model.ts:342-382`), but does not require each `refundDeltaPaise` to equal or be bounded by its component's `amountPaise`. For example, `outboundShipping.amountPaise = 1` with `refundDeltaPaise = 100` passes if the other components make the total positive; a reverse-shipping deduction can similarly exceed its stated amount. The input type also carries no component evidence/policy references (`:14-35`), and persisted bundles contain only numeric component values and a source snapshot hash (`src/lib/refunds/ledger-store.ts:343-359`).

The normative allocation bundle requires signed component arithmetic, source references, policy versions, reason eligibility, and exact reconciliation to the authorized unit amount (consolidated specification §4.4 and §5.5.7.A.1–A.4, lines 1141–1193). Current fixtures do not establish those financial rules.

**Required remediation:** implement strict component-specific bounds/equalities and preserve evidence/policy identity before any non-fake amount can be accepted. Keep all unapproved policy-dependent components blocked.

### Medium — Strict mode/schema and persisted identity validation are incomplete

`applyFakeProviderOutcome` verifies many child associations and the recomputed set/amount (`src/lib/refunds/ledger-store.ts:651-760`), but its mode check only rejects `legacyReservationId`; it does not reject every legacy-only field or require the normative manifest kind (`:653-665`). The manifest writer omits a discriminating `manifestKind` (`:431-457`). `unitEntryCount` is not checked against operation child count. `buildChildSet` rejects duplicate allocation IDs and physical units but not duplicate guard, generation, or reservation IDs (`src/lib/refunds/ledger-model.ts:385-414`).

The persisted `RefundUnitGuardRecord` type omits the design's monotonic guard version, current lifecycle state, and transition event pointer (`src/lib/refunds/ledger-model.ts:143-155`). Bundle/component types omit source/evidence/policy fields (`:14-50`). These may be acceptable scaffolding omissions only while the fake boundary remains absolute; they cannot be treated as schema-complete implementation.

**Required remediation:** use strict discriminated schemas and reject all mixed/extra mode fields; persist and compare the complete expected identity; check manifest kind/count and uniqueness of every deterministic child reference. Add malformed-mode and identity-tampering fixtures.

### Medium — Idempotent duplicate operation response does not revalidate the existing child set

When `operationSnap.exists`, reservation returns `duplicate_operation` after comparing the operation's input digest and some top-level fields (`src/lib/refunds/ledger-store.ts:271-280`). It does not verify the existing manifest, every child reservation, allocation, generation, lifecycle, guard, account hold, or recomputed child-set digest before returning that result. A caller could be told an idempotent operation is present even when its persisted financial set is incomplete or inconsistent. There is no provider caller today, but a future caller must not interpret this return as a verified complete hold.

**Required remediation:** on duplicate requests, validate the complete bounded persisted child set and account linkage, or return a non-authorizing “existing operation requires reconciliation” result on any discrepancy. Add missing-child and tampered-digest duplicate tests.

### Medium — Reservation balance validation is weaker than the paise/account invariant

Before reserving, the code checks the requested total but does not first assert that the persisted `reservedAmountPaise`, `processedAmountPaise`, and `capturedAmountPaise` are nonnegative safe integers (`src/lib/refunds/ledger-store.ts:293-296`). A malformed persisted account can therefore evade the comparison through JavaScript coercion or `NaN` and be updated with an invalid balance. The provider-outcome path performs stronger balance checks (`:766-771`), but the reserve path should fail closed too.

**Required remediation:** validate all account/capture monetary fields, exact account identity, and balance invariants before computing capacity. Add missing, string, negative, fractional, and `NaN` balance fixtures.

### Medium — The retry/concurrency suite does not prove several normative races or failure boundaries

`Promise.allSettled` exercises one local same-unit contention case (`tests/refund-ledger-foundation.emulator.test.mjs:144-155`) but has no transaction barrier/failure injection. There are no tests for processed-then-failed, same unit under different payment scopes, full cancellation completeness, full cancellation versus a different-unit return, concurrent identical operation idempotency, corrupted duplicate child sets, or Firestore failures between any transaction boundaries. The test named “retains every child” checks aggregate exposure/account only (`:183-200`); the processed test checks aggregate balances but not every child (`:202-221`). These are gaps against consolidated specification §5.5.9.G and H and §15 transaction/concurrency strategy.

## Confirmed protections and transaction review

- `seedFakeCapturedPayment`, `reserveFakeChildSet`, and `applyFakeProviderOutcome` call the local-emulator environment guard and require fake provider/test identities. `authorizeLedgerAction` always returns `false` (`ledger-model.ts:417-430`). Submission remains absent; the store creates no provider request, and there is no route/webhook/legacy-cancellation integration (implementation report lines 5–9, 43–45).
- `FakeRefundProvider` has no HTTP client, Razorpay SDK, environment credential lookup, or network side effect (`tests/fixtures/fake-refund-provider.mjs:1-4`).
- Reservation reads capture, account, operation, manifest, guards, prior-generation evidence, and all destination documents before its first write (`ledger-store.ts:264-375`; first reservation writes are `:459+`). Provider outcome processing reads the operation, manifest, every allocation/reservation/generation/lifecycle/guard, and posting/provider refs before writes (`:584-803`). Transaction callbacks contain no provider calls; Firestore atomicity makes the queued child/account writes all-or-none within the emulator transaction.
- Reserve and outcome functions bind fake payment/order/operation/refund/event identities and use integer INR paise. The child manifest amount and set hash are recomputed before outcome processing (`:667-705, 709-760`). Unknown outcomes retain exposure (`:821-830`). A late processed event after a released operation is posted and freezes the account without changing the guard (`:894-950`), though the reverse event ordering is unsafe as described above.
- Webhook/event coordination is not connected to these functions. Fake event IDs and observations are not authenticated provider evidence and cannot authorize a real posting.
- Firestore rules retain a default deny (`firestore.rules:364-370`). The rules test checks anonymous, customer, seller, and admin browser read/write denial across all 13 ledger collections (`tests/refund-ledger-rules.emulator.test.mjs:7-13, 37-46`). This does not test server Admin SDK authorization, which bypasses Firestore Rules, or production-deployed rules.
- Historical cancellation and return/refund code remains unconnected and unchanged. The 5.5.10 gate says the legacy direct Razorpay submitter is still unfenced and provider submission/migration/finance authorization remain blocked (`docs/customer-returns-refunds-phase-5.3.5.5.10-implementation-gate-closure.md:19-43, 125-140`).

## Test and validation evidence

### Executed in this audit

- Foundation pure, transaction, and Rules tests: **23 passed, 0 failed, 0 skipped** (5 pure, 17 transaction, 1 Rules). Rules denial diagnostics were expected; the assertions passed.
- Existing cancellation/refund lifecycle regression tests: **110 passed, 0 failed, 0 skipped** across `src/lib/payment/refund-attempts.test.mjs`, `src/lib/payment/refund-lifecycle.test.mjs`, and `tests/prepaid-refund-lifecycle.emulator.test.mjs`.
- TypeScript `tsc --noEmit --pretty false`: **passed**.
- Targeted ESLint on the six requested implementation/test files: **passed**.
- Two disposable emulator probes reproduced the processed→failed→reclaim bug and cross-payment-scope same-unit claims. These were ad hoc probes, not added regression tests.

### Transaction measurements

The transaction instrumentation counts Firestore `get` and queued `create`/`update` calls and estimates bytes by `JSON.stringify` of write values. It does not measure Firestore RPC wire/request bytes, index mutations, production contention, or committed writes after retries.

| Child count | Reserve reads | Reserve writes | Callback attempts | JSON write-value estimate |
|---:|---:|---:|---:|---:|
| 2 | 14 | 16 | 1 | 11,446 bytes |
| 10 | 54 | 64 | 1 | 48,350 bytes |
| 30 | 154 | 184 | 1 | 140,630 bytes |
| 60 | 304 | 364 | 1 | 279,050 bytes |

These measurements cover only the fake child-set reserve transaction with minimal synthetic component payloads. The 60-unit run passing does **not** validate 60 as a supported cap. Capture, processing, release, reconciliation, realistic maximum payloads, retries/contention, request size, and production limits remain unmeasured. The code and helper enforce a 60-child foundation bound (`ledger-store.ts:26, 224-225`; `ledger-model.ts:391`), while the specification states 60 and `12 + 6N` are unverified planning figures only (5.5.9 report lines 63–67; consolidated spec §5.5.9.H).

### `firestore-debug.log` preservation incident

The hash recorded at the start of this audit was `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`. After the emulator run it was `D4C06A40162998BA61ABD4EC3BE625EDDB35B3B79B60258D6CFAAC89E271813B`. Although the emulator config and cache were isolated, the CLI was launched with the repository as its working directory and wrote its `firestore-debug.log` there. The emulator was stopped and the temporary scratch directory removed. No pre-run copy was made, so the original pre-existing modified file cannot be safely restored from its hash alone. It was not overwritten with a guessed Git version. The owner should recover the prior file from their own backup/version history if exact preservation is required.

## Remaining implementation blockers

1. Fix and add regression tests for both reproduced high-severity unit/financial integrity failures.
2. Enforce full-cancellation order completeness and a deterministic order-level cancellation/return guard, or reject `cancellation_full` from this foundation.
3. Bind the injected database to a fixed emulator instance by construction; do not rely on process environment claims alone.
4. Tighten component arithmetic, schema discriminants, identity validation, duplicate operation verification, and account balance validation.
5. Add deterministic concurrency and injected transaction-failure tests for all-or-none child reserve/process/release, same-payment capacity races, stale generations, duplicate events, late processing, and safe release.
6. Keep all provider submission, production capture verification, ledger routes, migration, and finance actions absent/disabled. The old direct cancellation submitter still requires a separately verified broker/credential fence before any provider-connected implementation.
7. Keep owner policy, accountant approval, Razorpay account semantics, legacy census, finance dual control, and transaction-cap measurement as separate gates. This audit supplies no external or production evidence.

## Files inspected and changed

Inspected:

- `src/lib/refunds/ledger-model.ts`
- `src/lib/refunds/ledger-store.ts`
- `src/lib/refunds/ledger-foundation.test.mjs`
- `tests/fixtures/fake-refund-provider.mjs`
- `tests/refund-ledger-foundation.emulator.test.mjs`
- `tests/refund-ledger-rules.emulator.test.mjs`
- `docs/customer-returns-refunds-phase-5.3.5.5.11-nonproduction-foundation.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.1-shared-refund-ledger-readiness-specification.md`, including the Phase 5.5.2–5.5.9 normative remediations
- `docs/customer-returns-refunds-phase-5.3.5.5.9-consolidated-blocker-resolution.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.10-implementation-gate-closure.md`
- `src/lib/firebase/emulator-config-core.ts`, `src/lib/firebase/admin.ts`, and relevant default-deny rules

Created this audit report. No application source, tests, rules, dependencies, environment files, production records/settings, refund records, or provider state were changed. No production or provider calls occurred. TypeScript, focused tests, ESLint, and isolated emulator measurements are reported above. No deployment, staging, commit, or push occurred.


## Subsequent finance-authority decision update

The owner has since confirmed the merchant/user as the sole approver for routine refunds and financial reconciliation decisions. No independent finance approver or maker-checker arrangement exists. References above to maker/reviewer roles or approval dual control record the design gate at the time of this report; they do not establish an available second approver. Generic admin access is not finance authority. Exceptional reconciliation, unfreezing, legacy migration, and production release require separate explicit, evidence-backed authorization and remain unauthorized; accountant approval remains required for unresolved tax/accounting treatment. This documentation update does not implement a capability or change the test-only/non-production boundary.
