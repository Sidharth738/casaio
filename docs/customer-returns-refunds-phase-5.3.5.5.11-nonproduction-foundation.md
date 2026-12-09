# Casaio Phase 5.3.5.5.11 — Nonproduction Shared Refund Ledger Foundation

## Scope and safety boundary

This phase adds a server-only, Firestore-backed **test foundation** for the shared refund ledger. The implemented store functions require the fixed local Firebase demo emulator (`demo-casaio-rules`, `127.0.0.1:18080`) and an explicitly injected Firestore instance. They do not default to `adminDb`. The only seeded capture identity and provider/refund/event identifiers use `fake_test` / `fake_*` namespaces. The fake provider fixture has no HTTP client, Razorpay package import, environment credential lookup, or external side effect.

There is no route, UI, scheduled task, legacy adapter, migration, webhook connection, or provider submission function in this foundation. The fake outcome adapter writes simulated provider observations to emulator records only. All production ledger authorization checks return denied until an approved finance-role assignment and trusted server-auth adapter exist.

This does **not** disable the separate legacy cancellation integration already present in the repository. `src/lib/orders/cancellation-refund.ts` still contains the existing Razorpay submission path; it was not changed or connected to this foundation. Phase 5.5.10 identifies the old/new submission fence as a blocker for any provider-integrated release. No production service call, customer record read, provider operation, migration, deployment, or production configuration change occurred.

## Files added

- `src/lib/refunds/ledger-model.ts` — canonical identity helpers, integer-paise/component validation, typed records for capture/account/operation/attempt/reservation/generation/events, child-set digest, test-scope checks, and fail-closed production authorization scaffold.
- `src/lib/refunds/ledger-store.ts` — server-only emulator-guarded transactions for synthetic capture seeding, child-set reservation, and fake provider outcome application. Every method requires an injected Firestore client; no production `adminDb` default exists.
- `tests/fixtures/fake-refund-provider.mjs` — deterministic fake event/refund identities and success, failure, unknown, duplicate, late-event, and conflicting-event helpers.
- `src/lib/refunds/ledger-foundation.test.mjs` — pure domain and authorization tests.
- `tests/refund-ledger-foundation.emulator.test.mjs` — local Firestore transaction and recovery tests.
- `tests/refund-ledger-rules.emulator.test.mjs` — browser-client denial tests for ledger collections.
- This report.

No application route, customer-return flow, cancellation service, Razorpay webhook, Firestore rule, index, package manifest, environment file, or provider configuration was changed. Existing default-deny Firestore rules deny browser access to the new collection paths; this is exercised by a dedicated rules test, but emulator execution is reported separately below.

## Record model and identities

All identity keys use canonical JSON tuples with SHA-256. Provider payment identity includes provider, merchant namespace, environment, and payment ID. The fake scope is accepted only when provider is `fake_test`, environment is `test`, namespace starts `casaio_fake_`, and payment ID starts `fake_pay_`. Fake refund and event IDs must use `fake_rfnd_` and `fake_evt_` prefixes. INR money is integer paise, guarded by safe-integer validation.

The current test schema writes:

| Collection | Purpose | Identity / invariant |
|---|---|---|
| `capturedPayments/{paymentScopeKey}` | Synthetic immutable captured-payment evidence. | Exact fake provider/payment/order association, captured amount paise, INR and fixture evidence reference. |
| `refundAccounts/{paymentScopeKey}` | Serialized balance projection. | One account per payment scope; `reservedAmountPaise + processedAmountPaise` is checked against capture before reservation. Submission remains blocked. |
| `refundOperations/{operationId}` | Idempotent aggregate cancellation/return operation. | Deterministic key from payment scope, Casaio order and idempotency identity; `reservationMode: child_set`; operation amount equals child sum. |
| `refundAllocationManifests/{manifestId}` | Bounded deterministic child links. | Entries sorted by order item and unit; each child includes ordinal, allocation, guard, generation, reservation, amount and digest inputs. |
| `refundAllocations/{allocationId}` | One per-unit immutable allocation bundle. | One source snapshot hash and fixed component map per physical unit. Tax is metadata only (`refundDeltaPaise: 0`) until approved policy exists. |
| `refundUnitGuards/{guardId}` | Stable per-physical-unit serialization point. | Deterministic from payment scope, order, item and unit index; monotonic generation counter/current generation and active reference. |
| `refundUnitClaimGenerations/{generationId}` | Immutable unit claim generation. | Exactly one operation, allocation, child reservation and physical unit. |
| `refundUnitClaimLifecycles/{generationId}` | Mutable transition projection for a generation. | Versioned and updated in the same transaction as its reservation/account effect. |
| `refundReservations/{reservationId}` | One child hold per unit. | Amount and identity are fixed; remaining exposure changes transactionally with the account and lifecycle. |
| `providerRefunds/{providerRefundKey}` | Fake observed provider refund identity/status. | Scoped to the fake provider/payment/refund identity; no API submission is performed. |
| `refundFinancialEvents/{eventId}` | Append-once fake reservation, observation, conflict and posting events. | Deterministic event/posting identities; duplicate posting is not counted again. |

New operations always use `child_set`. The fake store rejects legacy or malformed operation/manifest modes and verifies child count, deterministic child digest, identities, currency, and aggregate amount before applying a provider observation. The legacy adapter is not implemented; no synthetic child allocations are generated for legacy records.

The aggregate operation represents the total amount held by the sum of its child reservations. It is not a second hold. `AggregateRefundAttemptRecord` defines the future aggregate attempt shape and explicitly has no `reservationId`, but this nonproduction foundation does not create or submit a provider attempt. Provider dispatch remains outside scope and disabled.

## Transaction behavior

### Synthetic capture seed

One transaction creates the immutable fake capture and its account. Repeating the same seed with the same identity is idempotent; a mismatch fails. The account begins with zero reserved/processed amounts and `refundSubmissionsBlocked: true`.

### Child-set reservation

Before the transaction, component maps, safe paise totals, unique physical units, snapshot hashes and deterministic identities are validated. The transaction reads capture/account/operation/manifest, every unit guard, any current generation needed for safe reclaim, and all destination documents before writing. It verifies the prior generation is safely released with zero remaining exposure, no submission start, and no provider-attempt document. Then it atomically creates allocation bundles, immutable generations, lifecycle and child reservations, operation/manifest, append-only reservation events, guard updates and the account balance increase. A competing claim for the same unit is rejected after transaction serialization. Different unit guards can proceed independently but still serialize on the payment account.

The code contains a defensive maximum of 60 children for this local foundation. This is a test input bound, not an accepted production cap. Neither 60 units nor `12 + 6N` writes are validated. The emulator suite returns callback attempt, read and write counts for completed operations when it runs; emulator results alone cannot validate production request size, server SDK behavior, or concurrency limits.

### Fake provider observations

`pending`, `unknown`, and nonterminal `failed` outcomes preserve all remaining child exposure and mark the operation unresolved. A terminal failure releases all children and the account hold only when the fixture explicitly supplies both `terminalNoFundsMoved` and `completeHistory`, and no submission intent exists. A processed outcome records one provider-refund-scoped financial posting and updates the account and every child transactionally.

Repeated event IDs with identical evidence are harmless. A reused event ID with different evidence writes a conflict event and freezes the account. A different refund ID for an operation already associated with another provider refund is recorded as a conflict and freezes new submissions. Amount mismatch or over-refund preserves the observed processed amount, marks reconciliation required, and blocks further submissions. A late processed observation after a simulated safe release is recorded as a real fake financial fact, does not restore a released guard or overwrite a newer generation, and freezes the account for reconciliation.

### Effect boundary

The unit guard and lifecycle are coordination state; they are not proof of capture or refund processing. The fake capture evidence and unique fake provider refund observation/posting event are separate records. A future ledger must independently verify trusted capture evidence, provider refund identity/payment/order/amount/currency/status, and existing posting identity; it must not infer a financial effect from a guard, operation marker, webhook receipt, or client callback.

## Authorization, access and unresolved policy

`authorizeLedgerAction` currently denies every production payment action, including maker/reviewer roles, because the approved role assignment and server-auth construction are not yet present. Test-store methods require a `ledger_test` actor with explicit test capabilities, fake IDs and a verified local emulator runtime. The actor object is an internal server/test contract and must never be accepted directly from an HTTP request.

The rules test checks anonymous, customer, seller and admin browser reads/writes across the ledger collections. No rules were relaxed. Production cross-service permissions and deployed rules/indexes were not checked. Owner refund policy, accountant-approved tax/credit-note rules, finance role assignments, Razorpay account behavior, complete legacy census, and old-writer credential fencing remain unresolved as specified in the preceding gate documents.

## Test evidence and limitations

### Executed

- Pure domain tests, Firestore transaction tests and Firestore Rules tests: **23 passed, 0 failed, 0 skipped** (5 pure tests, 17 transaction tests, 1 Rules test). Run with the repository tsx runner after a temporary process-local workaround for Node's `os.userInfo()` failure in this environment. The workaround file was removed immediately afterward.
- Existing refund-attempt, refund-lifecycle and prepaid-refund emulator regression suites: **110 passed, 0 failed, 0 skipped**. These used local/in-memory fixtures and the demo emulator with a fake Razorpay client; no Razorpay request was made.
- `tsc --noEmit --pretty false`: **passed**.
- Targeted ESLint for the added source and test files: **passed with no warnings**.
- Scoped `git diff --check`: **passed**; separate trailing-whitespace scan of all new files: **passed**.
- Pre-existing `firestore-debug.log` SHA-256 before and after emulator activity: `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`. Emulator logs/config/cache were isolated under a temporary workspace folder and that folder was removed after the emulator stopped.
- Existing worktree changes were preserved. No source or configuration outside the seven files listed above was changed by this phase.

### Emulator suite status

The emulator transaction suite covers synthetic capture, child-sum/digest, concurrent cancellation-vs-return claim, distinct unit/order identity, idempotent reservation, unknown hold retention, duplicate provider delivery, conflicting event evidence, terminal-failure amount/submission guards, safe generation reclaim, late processed event, over-capture freeze, strict legacy-mode rejection, and invalid allocation no-write behavior. The Rules suite checks browser denial for anonymous/customer/seller/admin contexts. These tests passed against the local demo emulator. Emulator success does not verify production cross-service permissions, rules deployment, provider settings, or production transaction limits.

Observed transaction measurements at **N=2 physical units**:

| Transaction | Reads | Writes | Callback attempts | JSON write-value size estimate |
|---|---:|---:|---:|---:|
| Capture/account seed | 2 | 2 | 1 | 1,079 bytes |
| Child-set reserve | 14 | 16 | 1 | 11,675 bytes |
| Unknown provider observation | 17 | 2 | 1 | 1,002 bytes |
| Processed provider observation | 12 | 7 | 1 | 2,863 bytes |
| Same-unit contention winner | 9 | 10 | 1 | 6,942 bytes |

The same-unit contention test committed one request and rejected the competing request. Payload bytes above are the JSON encoding size of write values passed to transaction wrappers; they do **not** measure Firestore RPC wire bytes, index mutations, or server request size. The `12 + 6N` planning estimate would predict 24 reserve writes at N=2, while this reserve transaction recorded 16. This result is specific to this implemented transaction and does not validate that estimate or a child-count cap; other lifecycle transitions have different write sets. Request-size instrumentation and larger-N measurements remain required before selecting a tested cap.

No production data or APIs are used by these tests. The emulator-rule suite intentionally generated `PERMISSION_DENIED` diagnostics for denied browser operations; all expected denials passed. No production data or APIs are used by these tests.

## Remaining blockers and rollout requirements

1. Keep this foundation unreferenced by customer/admin routes and leave every real provider submit capability absent.
2. Resolve owner, accountant, finance-role and Razorpay account decisions in the decision register.
3. Implement the sole credential-bearing refund broker and retire/fence the legacy direct cancellation submitter before connecting any new real provider path.
4. Complete the authorized read-only production legacy/provider census and reconcile every payment before initializing accounts.
5. Add signed webhook and provider reconciliation adapters only after source evidence and provider-specific semantics are confirmed. Unknown outcomes must retain all holds.
6. Measure complete transaction/read/write/request-size/index behavior with the pinned SDK and isolated emulator; determine a tested cap rather than adopting 60 or `12 + 6N`.
7. Add route-level authorization, approval dual control, immutable audit coverage, rules/index deployment review, sandbox integration, independent security review and a forward-only recovery runbook.

This foundation is not production-ready and is not implementation approval for customer returns, cancellations, refund submission, migration or settlement activity.


## Subsequent finance-authority decision update

The owner has since confirmed the merchant/user as the sole approver for routine refunds and financial reconciliation decisions. No independent finance approver or maker-checker arrangement exists. References above to maker/reviewer roles or approval dual control record the design gate at the time of this report; they do not establish an available second approver. Generic admin access is not finance authority. Exceptional reconciliation, unfreezing, legacy migration, and production release require separate explicit, evidence-backed authorization and remain unauthorized; accountant approval remains required for unresolved tax/accounting treatment. This documentation update does not implement a capability or change the test-only/non-production boundary.
