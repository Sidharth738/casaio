# Casaio Phase 5.3.5.5.17 — Integration Blocker Remediation

## Verdict: CONDITIONAL PASS

The two code/test findings from Phase 5.3.5.5.16 are remediated in the non-production fake ledger foundation. Deterministic barriers force competing transactions to begin from the same Firestore snapshot; exact duplicate processed observations now verify their persisted financial evidence before returning a duplicate result. The focused emulator suite and static checks passed.

Razorpay refund-ID uniqueness scope remains unconfirmed. This is a blocker for choosing the real provider identity key and for integration. No route integration, production handling, or provider submission is authorized by this result. The result is eligible only for another independent review.

## Findings from Phase 5.3.5.5.16 and disposition

| Finding | Disposition |
|---|---|
| Concurrency tests did not force both transactions to read the same initial state. | Added actor-gated test-only post-read barriers and emulator tests for full cancellation versus partial return, competing processed refund observations, and released-unit generation reclaim. They assert both transactions reach the barrier before writes and verify final state. No production operation has a timing hook. |
| Exact duplicate processed observations could bypass posting-marker validation. | The duplicate branch now validates the stored observation identity and exactly one corresponding mapped or unallocated provider fact plus deterministic posting event. Missing or inconsistent evidence returns `duplicate_processed_effect_conflict`, records conflict evidence, freezes submissions, and opens reconciliation. It does not repost, synthesize a missing posting, or alter the prior processed amount. Tests cover same-event/same-digest replay, absent and mismatched markers, repeated quarantine, and injected transaction failure. |
| Razorpay refund-ID uniqueness scope was unknown. | **Unresolved; not guessed.** Public documentation describes refund IDs, payment association, refund lookup and request idempotency, but does not state the ID's merchant/account/environment uniqueness namespace. The current fake foundation key includes provider, merchant namespace, environment, payment ID and refund ID. No production key behavior changed. Written provider/account confirmation remains required before adapter integration. |

The other 5.5.16 observations—broader allocation-manifest tamper matrix, per-variable credential-source tests, and the temporary loader's lack of Next.js bundle-boundary validation—remain open validation limitations. The prior protected-log preservation status remains unknown; this phase did not investigate it.

## Source and test files changed

- `src/lib/refunds/ledger-store.ts`
- `tests/refund-ledger-foundation.emulator.test.mjs`
- `docs/customer-returns-refunds-phase-5.3.5.5.17-integration-blocker-remediation.md` (this report)

No payment routes, `processOnlineCancellation`, Firestore Rules, provider runtime, database configuration, or refund submission behavior changed.

## Deterministic concurrency design and outcomes

`FakeReserveInput` and `FakeProviderOutcome` accept the optional `testOnlyAfterTransactionReads` callback. `runTestOnlyReadBarrier` rejects it unless the actor is active and has role `ledger_test` with a harness ID (`ledger-store.ts:48-99`). Existing entry-point authorization runs before the transaction. The callback runs only inside these fake foundation operations after their initial serialization state is read (`ledger-store.ts:510-519, 974-983`). The barrier helper releases both first attempts only after every participant has arrived; retry attempts do not wait. A negative test verifies an admin-role actor cannot invoke the hook (`refund-ledger-foundation.emulator.test.mjs:615-625`). No sleep-based synchronization is used.

New tests and assertions:

- **Full cancellation vs partial return:** `refund-ledger-foundation.emulator.test.mjs:205-230` forces both claims through the read barrier, expects exactly one winner, and checks the order guard cannot hold full-cancellation and partial authority simultaneously, with a bounded reserved balance.
- **Distinct processed refund IDs:** `:339-372` forces both provider observations to read the same reserved operation/account. The final state has one mapped unit posting and one unallocated provider movement, the sum of both processed amounts once, zero reserved exposure, a frozen account, and one unit generation still attached to the consumed unit.
- **Released unit generation reclaim:** `:830-853` forces two reclaimers to read generation 1 as released. Exactly one creates generation 2; the account holds one reservation and the stable guard points to generation 2.

The barriers prove a controlled common-read interleaving in the Firestore emulator, not every possible production scheduling behavior or production contention/capacity.

## Duplicate processed posting-marker validation

`applyFakeProviderOutcome` now treats a matching observation digest as insufficient proof by itself for a processed result (`ledger-store.ts:1005-1095`). Before returning `duplicate_observation`, it checks the persisted event's schema, deterministic event identity, event type, payment/order/operation/refund association, amount, currency and status, then verifies either:

1. the mapped provider-refund record and matching `refund_processed_posted` event; or
2. the unallocated provider-refund fact and matching `unallocated_provider_refund_posted` event.

Exactly one complete path must match. For missing or conflicting evidence, the transaction records `provider_posting_evidence_conflict`, freezes the refund account, marks the operation for reconciliation, and moves the order guard to reconciliation. It leaves the captured/processed balances, unit claims, original provider fact and malformed/missing marker state untouched; it does not write a replacement posting marker (`ledger-store.ts:1073-1095`). Repeated quarantine uses the deterministic conflict record and cannot add a financial posting.

Regression coverage:

- `refund-ledger-foundation.emulator.test.mjs:1117-1151`: deletes the unallocated posting marker, retries the **same event ID and digest**, first injects failure after queued quarantine writes and proves full collection state equals the post-deletion snapshot, then verifies quarantine preserves the original fact and amount, freezes the account, does not recreate the marker, and remains safe on repetition.
- `:1153-1172`: changes a mapped posting marker's amount and retries the exact original observation; verifies quarantine, unchanged balance, retained inconsistent marker, and no replacement posting.
- Existing same-ID identity conflicts, amount conflicts, delayed failed events, repeated provider observations and marker deletion with a distinct event ID remain covered at `:1030-1103`.

No compensating/balancing entry is created. A missing or inconsistent marker requires reconciliation; verified money movement is not discarded or counted a second time.

## Razorpay evidence and identity-key decision

### Public documentation reviewed

- [Razorpay Refunds Entity](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/entity/) describes `id` as the refund identifier and includes `payment_id` in the entity.
- [Fetch Refund With ID](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/fetch-with-id/) documents `GET /v1/refunds/:id` and describes the path parameter as the refund identifier.
- [Create a Normal Refund (Idempotent Request)](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/normal-refunds-idempotent/) documents `X-Refund-Idempotency`, use of the same key and identical body for retry, and a conflict response while a request with that key is in progress.

These pages do **not** state whether refund IDs are unique per payment, merchant account, environment, or across environments. Request idempotency-key scope/retention is also distinct from refund-ID uniqueness and does not answer that question.

### Local evidence and limits

The current legacy cancellation model stores one refund attempt with `paymentId`, `refundId`, and an internal idempotency key (`src/lib/payment/refund-attempts.ts:19-29, 67-73, 93-112, 237-249`). Its single-order attempt structure does not establish provider refund-ID uniqueness across payments/accounts/environments. The normative Phase 5.5.9 register specifies the tuple `(provider, merchant account namespace, environment, verified payment ID, provider refund ID)` while explicitly requiring account-representative confirmation (`docs/customer-returns-refunds-phase-5.3.5.5.9-consolidated-blocker-resolution.md:14, 32, 75`). No Casaio Dashboard/account evidence or written Razorpay response was available or sought in this phase.

### Key design pending confirmation

Retain a versioned tuple-derived key, with the confirmed provider, immutable server-configured merchant/account namespace, environment, provider refund ID, and payment ID **if the confirmed uniqueness scope is payment-level**. Persist and compare the full tuple on every observation. If Razorpay confirms a broader account-level refund-ID namespace, add an account/environment-level unique identity index in addition to the payment association; never silently move or merge existing records. Freeze the chosen `identityScopeVersion` in each stored record so later code cannot reinterpret historical keys. Until the namespace and identifier semantics are confirmed in writing for Casaio's account and environment, do not create the real adapter key or enable submissions.

No merchant ID, environment identity, or uniqueness guarantee has been invented. No production provider handling was changed.

## Validation

### Emulator setup

The Firestore emulator used project `demo-casaio-rules`. Firebase CLI configuration pointed to the repository's `firestore.rules` and `firestore.indexes.json` by absolute path, and only Firestore ran. The emulator process working directory, `XDG_CONFIG_HOME`, stdout/stderr, and CLI-relative emulator log location were under:

`C:\Users\sidha\AppData\Local\Temp\casaio-5517-2463ee9dc8ae4d7980f12517142b5d1d`

Emulator startup command (launched hidden with that temp working directory):

```powershell
node 'D:\Users\sidha\Download\casaio-project\node_modules\firebase-tools\lib\bin\firebase.js' emulators:start --config 'C:\Users\sidha\AppData\Local\Temp\casaio-5517-2463ee9dc8ae4d7980f12517142b5d1d\firebase.json' --project demo-casaio-rules --only firestore --non-interactive
```

The test process used explicit demo project/emulator settings and the temporary ESM TypeScript loader from that same external temp directory. `tsx` was not used. Tests ran from the repository so their Rules fixture could read `firestore.rules`; the emulator CLI itself did not run from the project root. The emulator process was stopped after the final run.

### Final results

```powershell
node --no-warnings --experimental-loader 'file:///C:/Users/sidha/AppData/Local/Temp/casaio-5517-2463ee9dc8ae4d7980f12517142b5d1d/loader.mjs' --test tests/refund-ledger-foundation.emulator.test.mjs tests/refund-ledger-rules.emulator.test.mjs
```

- Firestore foundation and Rules: **54 passed, 0 failed, 0 skipped** (53 foundation tests and 1 Rules test).
- TypeScript: `node_modules/.bin/tsc.cmd --noEmit --pretty false` — passed.
- Targeted ESLint: `node_modules/.bin/eslint.cmd src/lib/refunds/ledger-store.ts tests/refund-ledger-foundation.emulator.test.mjs` — passed.
- Test syntax: `node --check tests/refund-ledger-foundation.emulator.test.mjs` — passed.
- Scoped whitespace check: `git diff --check -- src/lib/refunds/ledger-store.ts tests/refund-ledger-foundation.emulator.test.mjs docs/customer-returns-refunds-phase-5.3.5.5.17-integration-blocker-remediation.md` — passed. No unscoped Git command was run.

An earlier full run during remediation exposed three test failures in the first draft: the mapped provider fixture has no redundant `providerRefundKey` data field; unallocated event evidence needed to persist `operationId`; and the posting-count assertion needed to scope to its fixture. Those issues were corrected, and the final full run above passed. A subsequent run exposed an overly strong assertion about a retry callback occurring after generation validation; the barrier was moved to the initial shared read boundary, after which the final controlled interleaving test passed.

The temporary loader transpiles TypeScript for Node tests and stubs the `server-only` marker; it is not a replacement for type checking or Next.js client/server boundary validation. Type checking ran separately. The Rules suite covers browser access only; Firebase Admin SDK bypasses Rules.

## Remaining limitations and integration blockers

1. **Razorpay ID namespace:** requires written provider/account confirmation; no provider operation was made. This is the immediate unresolved blocker to a real provider identity key.
2. **Production evidence:** all new evidence is `fake_test_fixture`. Signature-verified webhook/refund-fetch evidence and its merchant/environment mapping are not implemented here.
3. **Old submitter fence:** Phase 5.5.9 requires an enforced credential/broker boundary for legacy refund submitters. This work does not implement or verify that boundary.
4. **Additional assurance:** broaden allocation-component/hash tamper cases and individually test every forbidden Firebase credential-source branch before integration.
5. **Runtime boundary:** run a Next.js build/bundle check when any route or adapter imports the ledger; the temporary Node loader intentionally disables `server-only` enforcement.
6. **Unresolved historical preservation status:** the prior 5.5.15 report says the protected log's preservation status was unknown. This phase did not read, hash, restore, overwrite, delete or reconstruct `firestore-debug.log`, and does not claim its status.

No route integration, change to `processOnlineCancellation`, production data access, live Razorpay call/refund, migration, deployment, staging, commit, push, reset, stash or clean operation occurred. `.env.local` and credentials were not accessed. No unscoped Git command was run.

**Conclusion:** The two remediated non-production findings pass the scoped tests. The provider identity namespace and other prerequisites remain unresolved, so ledger integration and production financial operations remain prohibited pending another independent review and explicit authorization.
