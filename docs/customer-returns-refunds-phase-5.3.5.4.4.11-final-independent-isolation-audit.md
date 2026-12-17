# Phase 5.3.5.4.4.11 — Final Independent Finalizer & Legacy Isolation Audit

## Verdict: CONDITIONAL PASS

The Phase 5.3.5.4.4.10 finalizer guard closes the identified source-mutation path: finalization classifies the persisted parent receipt inside its Firestore transaction and exits before claim, conflict, quarantine, retry, marker, or history mutations unless the schema version is exactly numeric `2`. The normal recovery and webhook call paths also pass through the v2-only claim gate.

Conditional status reflects validation limits: the transaction tests use a deterministic in-memory fake rather than the Firestore emulator, and composite indexes are present locally but have not been deployed or verified in any Firebase environment. No remaining code path was found that lets v1 receipts enter automatic recovery or lets markers authorize a financial posting.

## Scope inspected

Reviewed the reports from Phases 5.3.5.4.4.7 through 5.3.5.4.4.10 and the current implementation in:

- `src/lib/payment/razorpay-webhook-inbox.ts`
- `src/lib/payment/razorpay-webhook-processing.ts`
- `src/lib/payment/webhook-recovery-audit.ts`
- `src/lib/payment/webhook-inbox-operator.ts`
- `src/lib/payment/refund-webhook-review.ts`
- `src/app/api/payment/webhook/route.ts`
- `src/app/api/admin/webhook-inbox/route.ts`
- `src/app/api/admin/refund-webhook-review/route.ts`
- `src/app/api/admin/refund-webhook-review/recover/route.ts`
- `src/app/(admin)/admin/webhook-inbox/page.tsx`
- `firestore.rules`
- `firestore.indexes.json`
- `src/lib/payment/razorpay-webhook-inbox.test.mjs`
- `src/lib/payment/webhook-inbox-operator.test.mjs`
- `src/lib/payment/refund-lifecycle.test.mjs`

No production receipts, provider APIs, or production settings were accessed.

## Findings by severity

### Critical — none found

### High — none found

### Medium — Firestore transaction retry/concurrency is not emulator-verified

The fake database tests serialize transactions and stage writes until callback completion. They meaningfully test application-level transaction ordering, no-write early returns, and stale/concurrent outcomes, but do not emulate Firestore optimistic transaction retries, cross-process contention, or an index-backed query. The code's transaction boundary is correctly placed; actual SDK/emulator concurrency behavior remains unverified locally in this phase.

### Low — indexes are local declarations only

The recovery indexes must be deployed to each Firebase project/environment where the recovery worker can run. Production and staging index build state is unverified. No index deployment was attempted.

### Low — financial outcome projections remain non-ledger data

The signed receipt and current domain records support the existing webhook reconciliation. Inbox outcomes and effect markers are still not a shared financial ledger or independent journal. The planned ledger must independently verify canonical payment/order/refund records and must not use an inbox status, marker, or outcome class as posting authority.

## Finalizer and schema-version boundary

`finishRazorpayWebhookInboxEvent` at `src/lib/payment/razorpay-webhook-inbox.ts:516-618` now performs these steps inside one transaction:

1. Reads the trusted parent receipt.
2. Returns `stale_claim` if the parent does not exist.
3. Classifies `event.schemaVersion` at `:531-533` and returns `legacy_excluded` for every class other than `v2`.
4. Only then checks the current owner, generation, and lease at `:534` and loads receipt evidence.
5. Continues to parent/evidence identity, effect-marker, financial-evidence, and state checks before writes.

The classifier at `:53-65` accepts only exact numeric `2`. Numeric `1`, absent, null, string `"2"`, fractional, non-numeric, and unsupported values are rejected. Because the rejection precedes every write-producing branch—including `effectConflict`—the finalizer does not alter receipt fields, timestamps, retry/due state, lease, attempt count, embedded marker, separate effect marker, evidence, or history for a rejected version.

Transaction semantics also protect a concurrent version change: if the parent changes after the transaction reads it, Firestore will retry the transaction callback on conflict; the retried callback sees the new version and returns before writes. This behavior follows from the source transaction structure and Firestore transaction semantics, but was not independently exercised against an emulator here.

The regression at `razorpay-webhook-inbox.test.mjs:453-499` creates a current-looking processing claim, exercises v1/missing/malformed/string/unsupported versions through the finalizer, and deep-compares all stored fake-database records before and after. Existing valid-v2 completion, stale generation, and concurrent-finalizer cases are at `:174-188`, `:313-330`, and `:501-518`.

## Callers, recovery and administrative paths

- **Webhook ingress:** `src/app/api/payment/webhook/route.ts:116-159,188` validates the event ID, authenticates the raw body, persists the receipt, then calls `processInboxEvent`. Duplicate or conflicting event-ID handling in `persistRazorpayWebhookInboxEvent` preserves non-v2 source receipts (`razorpay-webhook-inbox.ts:294-375`).
- **Normal processing:** `processInboxEvent` claims before reconciliation and exits on `legacy_excluded` (`razorpay-webhook-processing.ts:681-715`). Claim checks the persisted version before any claim/recovery write (`razorpay-webhook-inbox.ts:379-513`).
- **Automatic recovery:** `recoverWebhookBatch` filters the Firestore query by numeric `schemaVersion == 2`, then by the selected mode's due timestamp; it defensively filters loaded rows again (`razorpay-webhook-processing.ts:753-767`). The admin recovery endpoint calls this function (`src/app/api/admin/refund-webhook-review/recover/route.ts:9-40`), so it does not provide a separate legacy path.
- **Legacy inbox view:** admin `GET ?view=legacy` scans and projects non-v2 receipts without source writes (`src/app/api/admin/webhook-inbox/route.ts:23-75,163-175`). The UI offers no processing or review controls in that section (`src/app/(admin)/admin/webhook-inbox/page.tsx:142-153`).
- **Inbox review POST:** active-admin and same-origin checks precede `recordWebhookInboxReview` (`src/app/api/admin/webhook-inbox/route.ts:241-271`). Its v1 review action writes only append-only documents under `webhookInboxReviewState`; it does not update the source receipt (`src/lib/payment/webhook-inbox-operator.ts:17-57`).
- **Older refund webhook review:** `recordLegacyRefundReview` appends a disposition to `refundWebhookReviewActions` and updates only the separate review-state document (`src/lib/payment/refund-webhook-review.ts:17-57`). The associated API does not mutate `razorpayWebhookEvents` source receipts. This is distinct from automatic recovery.
- **Firestore client boundary:** rules deny browser access to webhook events and nested data, conflict records, effect markers, recovery invocations, and review state (`firestore.rules:345-362`), with default deny at `:368-370`. These source rules were inspected, not emulator-tested in this phase.

No alternate current caller was found that invokes finalization without first obtaining the version-checked claim. The finalizer now independently enforces the boundary even if a future internal caller supplies a legacy-looking claim.

## Identity, fencing and financial checks retained

- Receipt/parent identity binds explicit v2 schema, provider, event ID/type, mode, deterministic event key, payload digest, entity IDs, and normalized payload (`razorpay-webhook-inbox.ts:203-217`). The webhook route authenticates the raw request before persistence.
- Effect identity binds the deterministic effect key/idempotency identity, event key/ID/type, mode, expected effect kind, provider payment/order/refund IDs, and generation (`:139-200`). Claim and finish check marker and embedded generations; current-claim validation checks processing state, owner, generation, and unexpired lease (`:273-292,423-477,534-560`).
- Capture reconciliation maps the Razorpay order ID to one Casaio order, checks payment method and identifiers, and verifies status, INR currency, and integer-paise amount against the persisted order (`razorpay-webhook-processing.ts:468-677`). Refund reconciliation maps provider payment ID to the order and validates refund ID, durable attempt/order/payment association where available, status, INR, and amount (`:145-237`); legacy full-refund handling remains separately guarded (`:239-465`).
- Finalizer financial evidence is matched against the authenticated normalized entity's status, IDs, amount and currency (`razorpay-webhook-inbox.ts:237-258`). This finalization outcome is transient reconciliation evidence, not an independently auditable ledger posting; the shared ledger must re-read and validate canonical domain records.

## Effect-marker boundary

Markers in `razorpayWebhookEffects` are mutable processing coordination records. They are prepared/reclaimed/finalized under generation fencing and are preserved unchanged when a mismatched marker is quarantined. Marker identity and the descriptive `recordPurpose` / `ledgerPostingAuthority: none` fields are checked by the coordinator (`razorpay-webhook-inbox.ts:163-200,478-499,564-589`). Repository search found marker reads/writes in the inbox coordinator and safe admin projection, but no financial ledger consumer or payment/inventory path that treats a marker as authority.

These records cannot independently prove captured payment, processed refund, refund balance, or inventory restoration. Older markers are not migrated, and descriptive purpose fields are not cryptographic controls. Future ledger code must derive authority from its own server-verified payment/refund/order records and transactional posting/reservation state.

## Composite index requirements

`firestore.indexes.json:51-66` defines two collection-scope composites:

| Query mode | Required fields |
|---|---|
| Live recovery | `schemaVersion ASC`, `liveRecoveryAt ASC` |
| Test recovery | `schemaVersion ASC`, `testRecoveryAt ASC` |

These support the equality filter on numeric schema version and the range/order on the selected due timestamp in `recoverWebhookBatch` (`razorpay-webhook-processing.ts:759-763`). Both index definitions should be deployed to every Firebase project/environment that may run recovery, including a separate staging project if it runs the recovery route. Emulator/local test execution does not deploy indexes. Actual staging/production index status was not checked.

## Tests and validation

Ran the focused suites:

- `razorpay-webhook-inbox.test.mjs`
- `webhook-inbox-operator.test.mjs`
- `refund-lifecycle.test.mjs`

Result: **104 passed, 0 failed, 0 skipped** (86 top-level tests including nested cases). Coverage includes numeric version classification, due/expired legacy isolation, finalizer source preservation for rejected versions, valid v2 finalization, concurrent claims/finalizers, stale fencing, identity mismatch, webhook/refund lifecycle, and v1 sidecar review.

- TypeScript (`tsc --noEmit`): passed.
- Targeted ESLint across inbox, processing, audit/operator, admin routes and relevant tests: passed with no output/errors.
- Scoped whitespace/diff checks: passed; `firestore.indexes.json` parsed successfully.
- Firestore emulator: not run. The concurrency fakes do not establish emulator or production transaction behavior.

The first test start hit the known local `tsx` prerequisite failure from `os.userInfo()` (`uv_os_get_passwd: ENOMEM`). The same test command passed with a temporary process-only preload outside the repository; that preload was removed. This did not change project configuration.

`firestore-debug.log` SHA-256 before and after validation: `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`. The file was not modified.

## Next step

Accept the .4.4.10 code-level fix for local/non-production testing. Before enabling recovery in a deployed environment, deploy and verify both applicable composite indexes in that environment and run an isolated Firestore emulator transaction/query suite that covers concurrent finalization and a version change during transaction retry. Do not begin shared refund-ledger integration until that validation and the independent ledger evidence contract are addressed.

Only this audit report was created in this phase. No application code, tests, rules, indexes, environment files, credentials, or production settings were changed. No production/provider operation, migration, scheduler, staging, deployment, commit, or push occurred.
