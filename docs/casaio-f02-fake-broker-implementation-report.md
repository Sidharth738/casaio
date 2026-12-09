# Casaio F-02 Fake-Provider Refund Broker Implementation

## Verdict: CONDITIONAL PASS — fake-provider foundation only

The demo-only broker provides one durable dispatch authorization followed by at most one application-level fake-provider POST attempt. Concurrent and duplicate requests cannot obtain a second authorization for the same operation. Unknown outcomes remain held and are not automatically retried, released, or replaced. Provider-response persistence now preserves processed and conflict states and reconciles a processed event that wins the race against the provider response.

This does **not** authorize a real Razorpay call, production ledger cutover, deployment, credential changes, or live refund processing. The existing direct Razorpay cancellation submitter remains in place and is not fenced by this work. A full F-02 independent design-review document was not present in the local `docs` tree; this implementation follows the attached phase requirements and the available refund-ledger specification and remediation records.

## Files changed

- `src/lib/refunds/fake-refund-broker.ts` — server-only fake broker, assertion fixture, dispatch intent, module-private fake provider, monotonic response finalization, and evidence-only intent reconciliation.
- `src/lib/refunds/ledger-emulator-db.ts` — permits the fixed alternate demo loopback endpoint `127.0.0.1:28080` for isolated testing while retaining demo project, explicit emulator, synthetic credential, and credential-source checks.
- `tests/refund-broker.emulator.test.mjs` — broker race, authorization, crash, freeze, recovery, adapter non-injection, and already-processed tests.
- `tests/refund-ledger-foundation.emulator.test.mjs` — scopes the competing-refund posting assertions to that test's deterministic provider refund IDs.
- `tests/refund-ledger-rules.emulator.test.mjs` — includes broker control, intent, review, and test-fixture collections in the existing browser-denial matrix.
- `docs/casaio-f02-fake-broker-implementation-report.md` — this report.

No route, `processOnlineCancellation`, Firestore rule, production environment, credential, provider adapter, or customer-facing payment flow was connected or changed.

## Broker and state model

The broker is in `src/lib/refunds/fake-refund-broker.ts` and imports the existing emulator database guard. It accepts no payment scope, UID, role, amount, payment ID, refund ID, or policy decision as request authority. A short-lived HMAC assertion binds issuer, audience, subject, role, order, operation, epoch, issue/expiry times, and a unique token ID. The signing key and issuer exist only as synthetic test material in the fake-only module; the test issuer requires a harness actor and demo emulator database.

The broker independently reads the fake principal, fake order authorization record, operation, capture, account, control epoch, order cancellation guard, immutable allocation manifest, order allocation snapshot, unit allocations, reservations, generations, lifecycle records, and stable unit guards. It validates payment/order/currency associations, integer paise, account exposure and freeze state, child-set identity, reservation ownership/current generation, and existing payment-scoped processed facts and posting markers before writing.

`fakeRefundBrokerControls/{paymentScopeKey}` holds the fake-only mode, epoch, and freeze state. `fakeRefundDispatchIntents/{deterministic operation key}` and the existing deterministic `refundAttempts` record are created in the same Firestore transaction. The transaction also moves the operation to `submission_unknown` and records `submissionStartedAt`, which keeps the child holds from being treated as safely releasable. Every transaction read occurs before writes; the fake provider is called only after `runTransaction` commits.

| State/event | Behavior |
|---|---|
| No intent; control/account valid; operation reserved | One transaction creates the intent and attempt and returns the one in-memory dispatch authorization. |
| Competing transaction or duplicate request | Reads and returns the current intent state. It never calls the provider. |
| `already_applied` | Returns an existing financial state only. It never authorizes another POST. |
| Crash after authorization, before fake POST | Intent and attempt remain `submission_started`; the reservation stays held; retries do not dispatch. |
| Fake provider timeout/throw | Intent remains or becomes `submission_unknown`; no retry, release, replacement intent, or new order is created. |
| Fake provider accepted response | Intent/attempt record `provider_accepted`; operation remains unresolved/pending and the reservation remains held until financial evidence is applied. |
| Malformed fake response | Intent/operation require reconciliation and the payment account is frozen; no reservation is released. |
| Verified processed fake evidence | Existing ledger processing posts the effect. `reconcileFakeDispatchIntentAfterEvidence` validates the corresponding provider fact and posting marker before changing intent coordination state. |
| Missing or inconsistent fact/posting evidence | Reconciliation preserves the financial amount/state, records one review record, freezes account/order reconciliation, and does not create or repair a posting. |

The provider implementation is module-private and constructed inside `submitFakeRefund`; callers cannot pass a provider instance, subclass, or alternate adapter. The test seam selects only among built-in fake outcomes. Its counter measures calls to the in-memory simulator only. The guarantee is at-most-one **application fake POST attempt** after one durable authorization, not exactly-once provider execution.

The provider-response transaction validates the current intent, attempt, operation and account identities and only permits the expected unresolved operation transition. It preserves processed, failed, released and reconciliation states. If processed evidence wins the race, the broker reconciles the intent from the existing verified provider fact and posting marker. A mismatched provider response is retained in a deterministic review record, freezes the account, and opens reconciliation without changing the financial posting or downgrading the operation.

## Freeze, epoch, and F-01 boundary

The intent transaction checks the assertion epoch, fake-only mode, control freeze, account reconciliation/invariant flags, verified capture, operation exposure, and reservation set. The fake account's existing `refundSubmissionsBlocked: true` remains true; that flag continues to represent that real submissions are disabled in this foundation. A separate fake control enables only the local simulator.

Deterministic tests prove both orderings:

- Freeze/epoch change commits first: the stale assertion or frozen account is rejected without creating an intent or changing the hold.
- Intent commits first: a paused authorized fake worker can reach the fake provider after a later freeze/epoch change. Its response is recorded as reconciliation-required; the freeze cannot revoke a durable authorization already granted. This remains an explicit non-production limitation and blocks any live cutover until the operational in-flight dispatch protocol is defined.

The broker delegates financial observations to the existing fake ledger store. Failed event history remains in its append-only evidence; a nonterminal failed observation keeps the hold; a later processed event posts once. Processed-then-failed leaves the consumed reservation intact and opens reconciliation. Duplicate delivery is idempotent. The new intent reconciliation observes ledger facts and markers only; it cannot release reservations, synthesize allocations, or make a missing financial posting.

The broker does not read or write customer order financial projections. Existing customer/admin cancellation routes still call `processOnlineCancellation` in `src/lib/orders/cancellation-refund.ts`; that function still directly calls the Razorpay refund endpoint. The customer route is `src/app/api/orders/[orderId]/cancel/route.ts`; the admin route is `src/app/api/admin/orders/[orderId]/cancel/route.ts`. They remain outside this fake-only work and are not fenced. Webhook/legacy order projection writers and any old deployed submitters also remain unchanged.

## Tests and validation

The isolated emulator used project `demo-casaio-rules`, Firestore at `127.0.0.1:28080`, and a temporary `firebase.json`, TypeScript loader, CLI config directory, and emulator working directory under:

`C:\Users\sidha\AppData\Local\Temp\casaio-f02-broker-cf6e44a447d74951bf9ca21dd1b7a881`

The default `127.0.0.1:18080` port was already occupied by a Java process. It was left untouched. The isolated emulator CLI ran from the temporary directory, where Firebase reported its relative `firestore-debug.log`; no emulator command was run from the project root. The protected project-root `firestore-debug.log` was not read, inspected, hashed, or modified. `.env.local` and credentials were not inspected.

Final test command:

```powershell
node --no-warnings --experimental-loader 'file:///C:/Users/sidha/AppData/Local/Temp/casaio-f02-broker-cf6e44a447d74951bf9ca21dd1b7a881/loader.mjs' --test --test-concurrency=1 --test-reporter=dot tests/refund-broker.emulator.test.mjs tests/refund-ledger-foundation.emulator.test.mjs tests/refund-ledger-rules.emulator.test.mjs
```

- **71 passed, 0 failed, 0 skipped** in the final serial isolated-emulator run: 17 broker tests, 53 fake-ledger foundation tests, and 1 Firestore Rules denial test.
- New assertions force processed evidence to commit while the built-in fake provider is paused, then verify the operation remains processed, intent and attempt reconcile, the posting exists once, the reservation is consumed, and the fake POST count is one. A conflicting delayed response preserves the provider fact and posting identity and amount, keeps exactly one processed posting, preserves the consumed reservation, records the conflicting response for review, and freezes reconciliation. New identity tests verify dispatch preflight freezes on a provider namespace mismatch and reconciliation quarantines a fact whose persisted namespace conflicts with the trusted scope, without creating another posting.
- Existing coverage includes customer/customer and customer/admin interleavings within one Node test process, one intent and one POST, transaction callback retries, duplicate requests, crashes before and after fake POST, timeout/unknown, freeze-before-intent, intent-before-freeze, stale epoch, failed-then-processed and processed-then-failed evidence, missing posting marker quarantine, client-field tampering, projection non-mutation, existing ledger lifecycle regressions, and browser read/write denial.
- The concurrency tests do **not** launch independent OS processes. They use controlled barriers and concurrent Firestore transactions from one Node process; the report no longer describes them as separate broker processes.
- The Rules suite denied anonymous, customer, seller, and admin browser reads/writes for the broker and ledger collections. No Firestore Rules source change was needed because the current catch-all deny applies.
- `node_modules/.bin/tsc.cmd --noEmit --pretty false` — passed.
- Targeted ESLint on the changed TypeScript and test files — passed.
- `node --check` on the changed emulator test files — passed.
- Scoped `git diff --check` — passed before the final report; final scoped check also passed.

The first isolated CLI startup was blocked when Firebase CLI attempted to open its user-level configuration and received `EPERM`. It was retried with `XDG_CONFIG_HOME` directed to the temporary test directory; the Firestore emulator started there. The initial parallel test run reported 65 pass and 4 fail; one observed failure was a whole-collection rollback snapshot seeing concurrently seeded randomized fixtures. During this hardening rerun, an initial serial run exposed two assertions that counted all events carrying a refund key rather than only the refund posting marker. The assertions were narrowed to `refund_processed_posted`; the final serial run passed all 71 tests. The emulator log/configuration remained outside the project root. No live service calls were made.

## Remaining limitations and gates

1. The test assertion issuer and fake principal/order records are fixtures, not a production Firebase Auth/admin authorization adapter. No production token, key management, or broker service boundary was implemented.
2. The fake provider's accepted response is in-memory. A simulated crash after POST intentionally leaves the durable intent unresolved; there is no automatic lookup/retry, and the fake adapter does not model a provider's durable status API. Fake signed webhook-style evidence must be applied separately through the existing test-only ledger path.
3. The broker is not integrated into customer/admin cancellation or any live refund path. The old direct submitter remains active in source and no Vercel/deployment/credential fence is established.
4. No Razorpay behavior is validated: refund ID uniqueness scope, idempotency guarantees/expiry, finality of failed statuses, webhook ordering/correction semantics, or payment-method behavior remain provider/account questions.
5. A later freeze or epoch update cannot revoke a worker that already received durable dispatch authorization. Production cutover still needs credential isolation/rotation, an in-flight dispatch drain/reconciliation protocol, and evidence that old workers are quiescent.
6. The per-payment fact scan is bounded at 60 records and fails closed above that bound. This is a test-foundation bound, not a production capacity validation.
7. No production data, live refund, payment, migration, deployment, settings change, staging, commit, or push occurred.

**Conclusion:** the fake-only foundation passes its local emulator tests. It is eligible only for another independent review. Production refund submission and live-ledger integration remain prohibited until the F-01/F-02 design, finance/provider evidence, authorization, credential fence, deployment cutover, and reconciliation runbooks are separately approved and verified.
