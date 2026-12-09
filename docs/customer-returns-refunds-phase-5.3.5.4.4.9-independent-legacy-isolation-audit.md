# Phase 5.3.5.4.4.9 — Independent Legacy Isolation & Effect-Marker Boundary Audit

**Verdict: CONDITIONAL PASS**

The normal webhook-ingress and recovery paths isolate every receipt whose persisted `schemaVersion` is not the exact numeric value `2`. The separate legacy listing is bounded, admin-authorized, and read-only with respect to source receipts. Effect markers are used as coordination state and are not consumed as financial authority elsewhere in the application.

One defense-in-depth gap prevents an unconditional pass: `finishRazorpayWebhookInboxEvent` does not independently check the persisted receipt version before its mismatch/quarantine branch can update the parent receipt. Current call flow obtains a claim through the version-checked claim function, so this is not a demonstrated external route into v1 mutation. However, the finalizer itself does not enforce the stated invariant if called with a current-looking claim for a non-v2 processing record. Add an early non-v2 return before any writes and a regression test before declaring strict isolation complete.

## Scope and evidence

Inspected the .4.4.8 implementation report and current source in:

- `src/lib/payment/razorpay-webhook-inbox.ts`
- `src/lib/payment/razorpay-webhook-processing.ts`
- `src/lib/payment/webhook-recovery-audit.ts`
- `src/lib/payment/webhook-inbox-operator.ts`
- `src/app/api/payment/webhook/route.ts`
- `src/app/api/admin/webhook-inbox/route.ts`
- `src/app/(admin)/admin/webhook-inbox/page.tsx`
- `firestore.rules`
- `firestore.indexes.json`
- `src/lib/payment/razorpay-webhook-inbox.test.mjs`
- `src/lib/payment/webhook-inbox-operator.test.mjs`
- `src/lib/payment/refund-lifecycle.test.mjs`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.8-legacy-isolation-marker-boundary.md`

No production receipts or provider systems were accessed. Code and fake-client tests cannot establish production receipt shapes, index deployment state, or provider delivery behavior.

## Findings by severity

### Medium — finalizer lacks an independent v2 version guard

`finishRazorpayWebhookInboxEvent` at `src/lib/payment/razorpay-webhook-inbox.ts:516-532` checks the current claim, then loads the evidence receipt. It does not first require `isV2RazorpayWebhookReceipt(event)`. A non-v2 processing record with matching owner/generation and an unexpired lease can therefore reach `receiptMatchesParent`; that check fails for v1/missing/malformed schema and calls `effectConflict` (`:219-235`), which updates the source receipt state, lease, recovery timestamp, error code, and reconciliation projection.

Current production call flow is protected because `processInboxEvent` calls `claimRazorpayWebhookInboxEvent` first (`src/lib/payment/razorpay-webhook-processing.ts:681-687`), and claim returns `legacy_excluded` before writes for non-v2 receipts (`src/lib/payment/razorpay-webhook-inbox.ts:378-398`). No other current production caller of `finishRazorpayWebhookInboxEvent` was found. The gap is therefore an internal API/defense-in-depth path, not a demonstrated customer or admin bypass. Still, it violates the stronger invariant that every processing boundary independently refuses legacy records.

**Required fix:** in the finalizer transaction, classify the trusted persisted parent version immediately after reading it and return an excluded/manual-review result before `effectConflict` or any write. Test v1, missing, malformed, and unsupported versions using a synthetic current-looking claim and assert byte-for-byte source preservation, including no history, marker, timestamps, attempts, or lease changes.

### Low — no Firestore emulator proof for the new compound queries

The tests assert query construction through fakes, but do not prove Firestore accepts the compound query against an emulator or that deployed indexes are built. Local index declarations exist; deployment status is unknown. This is an environment-validation gap, not evidence that the definitions are incorrect.

### Low — current evidence checks are reconciliation guards, not a ledger contract

`validFinancialEvidence` in `src/lib/payment/razorpay-webhook-inbox.ts:237-258` checks provider IDs against the signed normalized receipt, positive integer paise, INR, status, and event-specific entity associations. `domainOrderId` is checked only for non-empty text at finalization; the processing handler derives it from its matched order transaction. The evidence object is transient, and new finalization clears persisted `financialEvidence` (`:590-607`). This is consistent with the declared coordination-only boundary, but it means the marker/outcome is not independently auditable as a financial posting. The future ledger must independently resolve the order and verify provider/order/payment/refund linkage and existing ledger effect.

No Critical or High findings were identified in the normal recovery/query path or read-only legacy listing.

## Version isolation and recovery path

### Classification

`classifyRazorpayWebhookReceiptVersion` at `src/lib/payment/razorpay-webhook-inbox.ts:53-65` accepts only exact numeric `2` as v2. Numeric `1` is v1; an absent field is `missing`; null, strings, fractions, and non-integers are `malformed`; other safe integers are `unsupported`. `isV2RazorpayWebhookReceipt` uses that classifier.

### Automatic recovery query and processing

`recoverWebhookBatch` issues a Firestore query with `.where('schemaVersion', '==', 2)` before the mode-specific due timestamp filters, ordering, and bounded limit (`src/lib/payment/razorpay-webhook-processing.ts:753-766`). It also filters returned rows in memory through `isV2RazorpayWebhookReceipt`, protecting injected loaders and query regressions. `processInboxEvent` obtains a transactional claim and exits on `legacy_excluded` before reconciliation (`:681-693`).

`claimRazorpayWebhookInboxEvent` reads the parent in a transaction and rejects non-v2 before inspecting or writing status, due time, retry count, lease, history, or marker (`src/lib/payment/razorpay-webhook-inbox.ts:389-398`). Thus a due v1 receipt, expired v1 claim, or malformed-version receipt is excluded from the current automatic batch and direct event processing. Mixed-version rows from a loader are removed before processing. Repeated recovery leaves those source records unchanged. Concurrent v2 workers are serialized by transactional claim/lease/generation checks; an excluded legacy receipt never receives a claim.

The finalizer gap above remains the one identified exception to a fully independent boundary: the routine call graph cannot obtain a v1 claim, but the finalizer does not enforce version isolation for itself.

### Ingress and duplicate event IDs

`src/app/api/payment/webhook/route.ts:116-159` reads Razorpay's event ID, verifies the raw-body HMAC, and persists the normalized receipt. At `:188`, it invokes `processInboxEvent` for the receipt key. Event keys are derived from mode and event ID (`src/lib/payment/razorpay-webhook-inbox.ts:108-123`). Re-delivery with the same payload hash returns duplicate without changing the receipt; conflicting payload reuse creates a sidecar conflict record. For a historical non-v2 receipt, the source is preserved (`:306-336`); automatic processing then returns `legacy_excluded`. A same-ID collision is therefore held for operator investigation rather than promoted into v2 processing.

## Legacy operator view and administrative actions

`GET /api/admin/webhook-inbox?view=legacy` requires server-side admin authorization (`src/app/api/admin/webhook-inbox/route.ts:163-175`). It validates limits and cursor input, scans at most 500 source documents per request in document-ID order, and returns at most the requested page (maximum 50). Its projection includes only receipt key, event ID/type, version classification, state, receipt timestamp, and a read-only marker (`:23-75`). It omits normalized/raw payloads, entity IDs, payment/refund references, customer data, and marker content. The page labels this section read-only and supplies pagination only (`src/app/(admin)/admin/webhook-inbox/page.tsx:142-153`).

The ordinary admin recovery list filters to numeric v2 (`src/app/api/admin/webhook-inbox/route.ts:216-235`). The review POST is separately protected by active-admin authorization and same-origin validation (`:241-271`). `recordWebhookInboxReview` may append an admin disposition for an explicitly version-1 receipt, but writes only to `webhookInboxReviewState` and its `actions` subcollection (`src/lib/payment/webhook-inbox-operator.ts:17-57`); it never updates the source receipt. V1 review is therefore a sidecar audit note, not recovery or mutation of historical evidence. The recovery endpoint uses `recoverWebhookBatch`, so its automatic work inherits the v2-only query and claim checks.

Firestore Rules explicitly deny browser access to webhook receipts, nested evidence/history, conflict records, effect markers, recovery invocations, and review state (`firestore.rules:345-362`), with a default deny at `:368-370`. Admin access occurs through server routes using the Admin SDK, not direct browser Firestore access. Rules emulator tests were not run in this audit; the rules themselves were inspected only.

## Effect-marker identity and financial boundary

`getExpectedEffect`, `markerMatchesExpected`, and `embeddedMatchesExpected` bind marker identity to provider, event key/ID, mode, event type, expected-effect kind, deterministic effect key, payment/order/refund IDs, and generation (`src/lib/payment/razorpay-webhook-inbox.ts:139-200`). Receipt-to-parent validation binds schema v2, signed event identity, payload hash, event type, mode, entity IDs, normalized payload, and deterministic event key (`:203-217`). Claim generation and lease fencing are checked transactionally before domain writes by `isRazorpayWebhookClaimCurrentInTransaction` (`:273-292`), and claim/finalization validate marker generations (`:423-477`, `:524-559`). Quarantine updates the v2 parent to unresolved/conflicting but leaves the effect marker itself unchanged (`:219-235`).

New markers carry `recordPurpose: webhook_processing_coordination_only` and `ledgerPostingAuthority: none` (`:7-8`, `:478-499`, `:564-589`). Search found the marker collection used only by inbox coordination and admin projection; no payment/refund/inventory code reads a marker to authorize a financial transition. Domain payment/refund effects are instead applied by the authenticated webhook processor's own order/refund transactions (`src/lib/payment/razorpay-webhook-processing.ts:145-236`, `:257-465`, `:584-677`). `refund.created` and `refund.speed_changed` are retained as non-financial outcomes by tests; only authenticated processed refund events may enter the existing handler path.

The `recordPurpose` and `ledgerPostingAuthority` fields are descriptive metadata, not an immutable cryptographic boundary. For compatibility, validators permit those fields to be absent on older markers but reject conflicting explicit values (`razorpay-webhook-inbox.ts:163-200`). Existing older marker records may contain fields written by prior versions; no records were migrated. Future ledger code must not infer posting, refund completion, or inventory restoration from marker status, outcome, reconciliation projection, or old marker evidence.

## Index audit

`recoverWebhookBatch` has two query variants: `schemaVersion == 2` plus a range/order on `liveRecoveryAt`, or the same equality plus a range/order on `testRecoveryAt` (`src/lib/payment/razorpay-webhook-processing.ts:759-763`). `firestore.indexes.json:51-66` defines matching collection-scope composites with `schemaVersion ASCENDING` followed by the applicable recovery timestamp `ASCENDING`. These are the indexes required by the v2 live/test recovery queries.

The legacy list uses a single collection query ordered by document ID with an optional document-ID cursor (`src/app/api/admin/webhook-inbox/route.ts:48-52`); it does not require either composite. The basic active admin view uses a simple collection limit, and recovery result pagination orders only by `eventKey` within one invocation's results subcollection; neither adds a composite-filter requirement. Index JSON parsed successfully during prior implementation validation; this audit did not deploy or verify indexes in Firebase.

## Test coverage reviewed

Focused tests inspected and run:

- `razorpay-webhook-inbox.test.mjs`: exact version classification; due v1 and expired v1 claims preserved; missing/malformed versions excluded; duplicate delivery and event-ID conflict behavior; transactional competing claims; expired-lease generation fencing; event/payment/order/refund/effect-key identity mismatches; marker authority mismatch preservation; ignored/non-financial outcomes; duplicate financial evidence; marker payload not used as ledger evidence.
- `refund-lifecycle.test.mjs`: signed event/refund lifecycle regressions, out-of-order and concurrent refund events, recovery query v2-only behavior, mixed-version batch filtering, direct v1 processing exclusion, concurrent recovery behavior, bounded legacy pagination and payload redaction, and repeat/idempotency cases.
- `webhook-inbox-operator.test.mjs`: v1 review writes append-only sidecar notes without changing the historical receipt.

Coverage gaps:

1. No test calls `finishRazorpayWebhookInboxEvent` with a synthetically current-looking claim for v1, missing, malformed, or unsupported receipt versions and verifies the source remains byte-for-byte unchanged. This corresponds to the Medium finding.
2. Concurrency and query tests use in-memory/fake Firestore behavior, not emulator contention or actual compound-index execution. They verify application query construction and expected logic, not Firestore's deployed index state or cross-process transaction semantics.
3. Identity mismatches are explicitly tested at claim time; finalization has focused event-type and generation mismatch cases, but does not repeat every independent payment/order/refund/effect-key mismatch at the finish boundary.
4. Legacy listing API pagination/redaction is tested through a fake route harness. No browser-level test verifies the admin page rendering or continuation control.

## Validation performed

- Initial focused test invocation failed before tests ran because this Node environment's `os.userInfo()` returned `uv_os_get_passwd: ENOMEM` through `tsx`'s temporary-directory setup.
- The same three focused test files were rerun with a temporary process-only preload outside the repository to provide `os.userInfo()`; result: **95 passed, 0 failed, 0 skipped** (84 top-level tests, including nested subtests). The temporary preload was removed afterward.
- `npm exec -- tsc --noEmit`: passed.
- Targeted ESLint on inbox, processing, recovery audit, operator, admin API/page, and relevant tests: passed.
- Scoped `git diff --check`: passed; only line-ending normalization notice for the pre-existing modified index file. Audit-document trailing-whitespace check: passed.
- Firestore Rules emulator: not run. No emulator result is claimed.
- `firestore-debug.log` SHA-256 before testing: `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`; after testing: the same hash. The file was not modified.

## Acceptance and next step

**Phase 5.3.5.4.4.8 can be conditionally accepted for non-production testing of the ordinary recovery path. It should not be considered fully complete for the strict legacy-isolation invariant until the finalizer version guard and regression tests are added.** Before shared refund-ledger integration, first close that guard gap, then run the focused tests and an isolated Firestore emulator query/transaction suite. Deploy neither code nor indexes as part of this audit.

Remaining independent risks are unchanged: actual historical receipt versions/shapes and counts are unknown because production data was not inspected; old effect markers are not migrated; and the new composite indexes' deployed state is unverified. No shared refund ledger was implemented or assessed as production-ready.

## Safety and file-change confirmation

This audit made no application, test, rules, index, environment, or provider-configuration changes. The only file created by this phase is this audit report. No production data, Razorpay, Shiprocket, payment, refund, migration, scheduler, deployment, staging, commit, push, reset, stash, clean, or discard operation occurred. `.env.local` was not edited. `firestore-debug.log` was preserved with the SHA-256 above.
