# Casaio Phase 5.3.5.5.8 — Final Independent Shared Refund Ledger Review

**Verdict: FAIL — do not begin shared-ledger implementation yet.** The 5.5.7 clarification resolves the prior allocation-cardinality and failed-then-processed accounting contradictions. The consolidated design still leaves a critical old/new cancellation cutover and rollback gap, plus material provider-identity, retry, legacy-import, and financial-authorization decisions. Those gaps could permit a refund outside the shared balance authority, mis-scope a provider refund, or make an unsafe retry/release decision. The 60-unit limit is still an estimate, not a tested application limit.

This verdict is about design readiness. No shared refund ledger implementation, migration, emulator validation, production records, or account behavior was verified in this review.

## Scope and evidence boundary

The Phase 5.3.5.5.1 consolidated specification and every available Phase 5.3.5.5.2–5.3.5.5.7 report were read in full. Earlier decision, legacy-inventory, and webhook reports were consulted for the applicable policy, evidence, and schema-version boundaries. Relevant existing cancellation/refund code was inspected to confirm the live legacy submission path. No provider or production system was accessed.

## Findings

### Critical — No durable old/new submission fence or rollback protocol

**Evidence:** The specification says to close the old submit path before enabling ledger submissions and not to re-enable dual submission on rollback (§8, lines 327–339; §10, lines 376–378; §14, lines 455–461). It does not define a durable fence checked by every app version at the provider-call boundary, a mixed-version deployment sequence, in-flight request draining, or rollback after ledger/provider writes. The 5.5.6 review describes this gap directly (lines 55–61); 5.5.7 still lists it unresolved (line 163).

The source confirms the risk is concrete: `processOnlineCancellation` submits to Razorpay at `src/lib/orders/cancellation-refund.ts:163–183`, including the HTTP call at `:176–180`. Both customer and admin cancellation routes call this service (`src/app/api/orders/[orderId]/cancel/route.ts:7–12`; `src/app/api/admin/orders/[orderId]/cancel/route.ts:83–86`). There is no shared-ledger implementation in the current source tree to intercept or coordinate these paths.

**Failure scenario and consequence:** During a rolling deploy or rollback, a legacy instance can accept a cancellation and submit a Razorpay refund while a new instance reserves/submits through the shared account. The Firestore account transaction cannot serialize the legacy request. Casaio could issue two refunds against one capture, while its internal ledger records only one or later discovers an over-refund it cannot undo.

**Required correction:** Before implementation approval, specify and test a monotonic server-enforced cutover mode/epoch that every old and new submit path checks atomically immediately before committing submission intent. Define deployment ordering, in-flight draining, migration interlock, mixed-version behavior, and rollback as “refund submission disabled until compatibility is re-established,” never reactivation of the old submitter. Prove old binaries fail closed after the fence changes. Do not enable any shared submission before that fence is deployed and verified.

### High — Provider refund identity is not scoped to a merchant account/environment

**Evidence:** The `providerRefunds` key is `hash(["razorpay-refund-v1", refundId])` (§5.5.2, consolidated spec lines 678–691). The document stores provider/environment/payment associations and requires exact comparison, which should make a detected mismatch fail closed. However, the deterministic key itself omits environment, merchant-account namespace, and payment ID. The capture schema records environment but no stable merchant-account identity (§4.1, lines 60–84). The unresolved namespace is acknowledged in §5.5.7, line 163.

**Failure scenario and consequence:** If a provider refund ID is not globally unique across Casaio’s test/live environments or accounts, two legitimate records target the same document. Exact comparison should quarantine the collision, but it prevents safe independent reconciliation; if any implementation path fails to compare the full identity, deduplication could bind evidence to the wrong payment/account.

**Required correction / external decision:** Define a versioned key from a non-secret stable provider merchant-account identifier, environment, payment ID, and provider refund ID; persist and revalidate the complete tuple. Confirm with Razorpay whether refund IDs are unique at a narrower scope and how multiple Casaio accounts/environments are represented. Do not assume IDs or API keys provide the required account namespace.

### High — Provider-submitted terminal-failure retry and attempt cardinality remain undefined

**Evidence:** The operation schema has a singular `activeAttemptId` (§4.3, lines 111–148), while §4.6 describes one provider submission attempt per operation and says a retry of the same operation uses the same key/body (lines 220–247). The state table permits release only after strong terminal no-funds evidence (§5, lines 255–270), and the generation model prohibits ordinary reclaim after submission intent; a submitted failure needs a separately designed resolution (§5.5.3, lines 625–640, 809–810). Owner decision DEC-40 permits a manual retry only after reconciliation, with reason and audit, but provider terminality remains gated (`docs/customer-returns-refunds-phase-5.3.5.3-decision-resolution.md:96`). The spec still lists attempt/retry cardinality as open (§5.5.7, line 163).

**Failure scenario and consequence:** After Razorpay identifies a refund and reports `failed`, the design does not say whether a safe retry is a new attempt under the same operation, a new operation and generation after release, or permanently blocked. Reusing a provider idempotency key may refer to the old operation; using a new key without a fully specified authorization/release boundary can create a second refund. Conversely, a permanent lock can leave cases without a recovery path.

**Required correction / external decision:** Choose one normative state/identity model for a provider-submitted terminal failure, including attempt cardinality, `activeAttemptId`, whether the unit generation can ever be released/reclaimed, and how a new key/body is authorized. If Razorpay cannot provide authoritative terminal no-funds evidence for the relevant account/method, prohibit retry and keep the operation blocked for manual resolution. Confirm idempotency and terminality semantics with Razorpay Support before enabling retries.

### High — Legacy amount fields do not have one state-specific meaning

**Evidence:** The legacy import manifest stores `sourceRequestAmountPaise`, `validatedLedgerAmountPaise`, and optional `providerRefundAmountPaise` (§5.5.5, lines 1050–1085). It requires operation amount to equal the imported reservation amount in legacy mode (lines 1040–1048), while processed imports affect processed balance and released imports affect neither. The 5.5.6 review already identified that the relationship between these fields and the operation amount needs a per-state mapping (lines 63–69); 5.5.7 still lists precise legacy amount semantics unresolved (line 163). The source/schema-only inventory reports missing capture amounts, multiple attempts, inconsistent `refundedAmountPaise`, and unmatched partial evidence as possible categories, without production counts (`docs/customer-returns-refunds-phase-5.3.5.2.1-legacy-inventory.md:19–21,41–53`).

**Failure scenario and consequence:** A historical request amount, provider-processed amount, and current reservation exposure differ. An importer could treat an intended amount as processed, reserve a released amount, or count the source attempt and imported hold twice. A partial or Dashboard refund could be misrepresented as a full cancellation.

**Required correction:** Add a state-by-state mapping table for every supported legacy classification: source amount, provider amount/evidence, operation amount semantics, imported reservation amount/state, account reserved delta, processed delta, and required complete-history evidence. Keep all mismatched, multiple, missing-capture, or unattributed records blocked. Legacy import must remain disabled until a separately approved census and provider reconciliation can apply that mapping.

### High — Financial authorization and dual-control boundary is not a permission model

**Evidence:** §9 (lines 345–352) requires “active authorized finance/admin” checks and says separation of finance reconciliation from general order administration should be considered and approved. It does not map actions to roles, define who may authorize a refund versus reconcile/release it, bind service identities, or decide whether the same person may initiate and resolve a high-risk discrepancy. Phase A lists roles as a gate (§14, lines 443–449). 5.5.7 still requires a finalized least-privilege matrix (line 163).

**Failure scenario and consequence:** An ordinary order administrator may be given both refund authorization and reconciliation/release rights, allowing one actor to create a monetary operation and clear its own discrepancy or release a hold without independent review. Firestore Rules do not protect server Admin SDK routes.

**Required correction / owner decision:** Approve a role/action matrix covering create/approve/submit, provider reconciliation, terminal release/reclaim, legacy import, mapping, overage resolution, and manual correction; define active-status checks, service-account scope, audit actor requirements, and whether maker/checker separation is mandatory. Implement route/service authorization separately from client Rules tests. Do not infer dual control from a generic admin role.

### High — Dashboard/manual refund actions can race the account transaction

**Evidence:** The spec correctly notes that Dashboard refunds occur outside Firestore serialization and require an operational prohibition or freeze/reconciliation process (§7.G, lines 765–772; §12, lines 411–422; §16, lines 525–529). The owner/operations confirmation remains open in 5.5.7, lines 143–149.

**Failure scenario and consequence:** An operator issues a Dashboard refund while the application has just reconciled provider history and is reserving the remaining balance. Neither action locks the other at Razorpay. The second action may exceed the captured amount; freezing after discovery reports the incident but cannot undo provider movement.

**Required correction / owner decision:** Before any production submission, adopt and operationalize a no-manual-refunds rule outside the ledger, with named access controls, monitoring, escalation and emergency procedure. If manual refunds cannot be prohibited, design a provider-side/operational serialization mechanism and keep automated submissions disabled until it exists. Pre-submit reconciliation alone does not remove this race.

### Medium — The transaction budget is not a tested bound and the fixed-write allowance is not transition-specific

**Evidence:** The design consistently calls 60 physical units and `12 + 6N` writes a provisional planning estimate, not a validated cap (§5.5.4, lines 938–971; §5.5.7, lines 1189–1191, 167–180). The fixed allowance says it includes operation/account/manifest and “any” attempt/provider/event updates, but does not give a complete per-transition read/write and serialized-byte inventory. Create, process, release and reconciliation have different event and projection writes.

**Failure scenario and consequence:** A maximum-size provider processing transaction needs additional inbox, attempt, provider-refund, operation, account, and event writes or exceeds document/request-size limits. It aborts after the provider has processed; the design retains evidence/holds, which is safe financially, but reconciliation can become unavailable at the nominal cap and block customer cases.

**Required correction:** Produce a per-transition exact document-read/write table and worst-case serialized-size estimate, then measure with the pinned Firebase Admin SDK and isolated emulator, including transaction retries, contention, event fan-out, and post-provider Firestore failure. The application cap must be the measured safe bound (possibly below 60); all over-cap work must fail before partial child writes. No SDK limit or application capacity was verified here.

### Low — No additional stale normative schema was found in the current consolidated spec

The older 5.5.2 report contains the superseded claim model and 200-unit estimate, but it is explicitly historical and 5.5.3–5.5.5 supersede those details (`docs/customer-returns-refunds-phase-5.3.5.5.2-design-remediation-report.md:13`; consolidated spec lines 802, 856, 139). This was not treated as a new blocker. Readers should use the consolidated specification as normative.

## Transition-by-transition Firestore atomicity assessment

“Specified” below means the paper design describes a transaction boundary; none of these future ledger transitions was exercised against an emulator in this review.

| Transition | Design assessment | Remaining gate / risk |
|---|---|---|
| Capture canonicalization | External verification followed by a transaction over order, canonical capture, account and event (§7.1, lines 299–304). Identity conflicts block rather than overwrite. | Needs provider account/environment namespace, actual persistence/authorization, duplicate-capture tests and historical capture evidence. |
| Reserve a new child set | One transaction reads account, order guard, exact unit guards/generations and deterministic children; creates bundles, generations, reservations, operation and events atomically (§7.2, lines 306–310; §5.5.4, lines 942–947). | Exact ID scope and role checks must be finalized; actual read/write/byte bound is untested. |
| Pre-submit release and safe unit reclaim | All child/account/guard/lifecycle writes are specified atomically; reclaim requires evidence no submission intent existed and preserves the old generation (§5.5.3, lines 812–823, 827–850). | Provider-submitted terminal failure exception/retry remains undefined; no reclaim after submitted/unknown state absent a separate design. |
| Commit provider submission intent | Durable attempt/body/key and `submission_pending` before network call; no provider API inside transaction (§7.3, lines 312–319). | Cutover fence, attempt cardinality and durable retry boundary are unresolved. |
| Call provider and persist response | Provider call is outside Firestore; response should be fenced and checked against exact identity (§7.3, lines 314–317). | Provider refund key namespace and retry contract incomplete; Firestore failure after provider success relies on durable evidence/reconciliation, not tested. |
| Persist/claim webhook receipt | Existing webhook inbox has raw-body signature validation, event deduplication, v2 claim/fencing, and source-only handling for legacy versions; ledger design requires an independent evidence re-read (§7.4, lines 321–325; `docs/customer-returns-refunds-phase-5.3.5.4.4.11-final-independent-isolation-audit.md:51–73,77–88`). | Prior report records local tests, but this review did not rerun them; Firestore Rules/emulator evidence and integration from inbox to future ledger remain unverified. |
| Process verified provider refund | Full child set/account/provider-refund identity moves reserved to processed atomically; duplicates are no-ops and conflicts freeze (§5.5.4, lines 949–953; §5.5.7, lines 1195–1231). | Provider-refund identity must be namespaced; actual amount, refund ID and event associations need race tests. |
| Provider failure / post-submit release | Complete provider history and terminal no-funds evidence precede all-child release (§5, lines 263–270; §5.5.4, lines 955–957). | Razorpay account/method terminality semantics and retry/reclaim policy remain unresolved; if evidence is not conclusive, remain blocked. |
| Timeout / unknown | Exact child set, operation and account remain held; reconciliation fetches outside then applies a bounded transaction (§5.5.4, lines 959–965). | Need incomplete-page, worker-crash, response-loss, and later event tests; must not create another key/operation. |
| Reconciliation / amount mismatch / late processed | Provider facts remain append-only; actual processed amount posts once, remaining exposure changes atomically, and overage blocks (§5.5.7, lines 1197–1231). | Full pagination and stale provider observation races need emulator/fake-provider tests; semantics for terminal provider failure must be confirmed. |
| Legacy import | One deterministic import transaction/marker changes one balance component; source remains unchanged (§5.5.5, lines 1050–1119). | Field semantics and per-state amount mapping are unresolved; no production census. Keep disabled/blocked. |
| External/Dashboard refund mapping | Verified external refund is recorded once and account blocked for mapping (§5.5.2, lines 678–693). | External action cannot be transactionally serialized; operational prohibition and provider ID namespace are blockers. |

No multi-child financial transition may be split across transactions without a separately proven protocol: reserve/create, process, release, unknown-state projection, reconciliation, and full-cancellation exclusivity all need the complete bounded child set plus account/guard updates to commit together. The design does not establish that any specific transition exceeds Firestore's supported limit; it also does not establish that the 60-unit estimate fits. Until measured, reject over-cap operations before writes. A provider HTTP request itself must remain outside Firestore, separated by a committed submission-intent transaction and durable reconciliation path.

## Resolved-finding checklist

- [x] One immutable, bounded allocation bundle per physical unit; components do not create extra claims (`§4.4`, lines 150–191; `§5.5.7 A`, lines 1125–1191).
- [x] One matching immutable generation and one child reservation per unit, with exact deterministic enumeration and identity checks (`§5.5.3`, lines 804–823; `§5.5.4`, lines 882–936).
- [x] Child sum, operation amount and provider attempt amount are equal; aggregate operation/attempt is not a second hold (`§5.5.4`, lines 911–936; `§5.5.7 A.4`, lines 1162–1175).
- [x] Failed-then-processed handling preserves both provider facts, posts actual processed amount once, retains unresolved exposure, and never uses artificial compensation (`§5`, lines 257–270; `§5.5.7 B`, lines 1193–1231).
- [x] `child_set` and `legacy_single_hold` are strict, mutually exclusive modes; legacy import has zero children, empty-set digest, one hold, no synthetic allocation/generation, and one balance effect (`§5.5.5`, lines 998–1119).
- [x] Webhook inbox schema-v2 recovery/finalization and effect-marker boundary are supported by the prior source audit (`docs/customer-returns-refunds-phase-5.3.5.4.4.11-final-independent-isolation-audit.md:51–88`). This is prior local evidence, not new emulator or production verification.
- [x] 60 units and `12 + 6N` are marked unverified planning estimates; no production cap is claimed (`§5.5.4`, lines 967–992; `§5.5.7`, lines 1189–1191, 180).

## Remaining decisions and evidence

### Owner / finance operations

- Approve a durable cutover/rollback fence and the prohibition, monitoring, and emergency process for Dashboard/manual refunds.
- Decide the exact retry policy after a provider-submitted terminal failure, including whether a separately authorized new operation/generation is ever permitted.
- Finalize coupon tie-breaking/special coupon cases, within-parcel shipping allocation, missing actual-freight behavior, reverse-shipping allocation, post-dispatch cancellation/“other” reasons, inspection exceptions, and freeze/unfreeze authority.
- Approve financial action permissions and whether second-review/dual-control applies to authorization, release, import, and reconciliation.

### Qualified Indian accountant / tax adviser

- Approve tax-inclusive/exclusive refund basis, partial allocation, GST/credit-note treatment, discount effect on taxable base, and shipping/reverse-shipping tax.
- Approve refund accounting for late processed failures, provider-proven over-refunds, historical imports, and any provider reversal (none is assumed).

### Razorpay Dashboard / Support

- Confirm merchant/account identity and refund-ID namespace, enabled methods and international card support, partial/sequential refund limits, idempotency scope/retention and 409 behavior.
- Confirm whether a provider-submitted `failed` outcome is terminal/no-funds-moved, status correction/out-of-order semantics, complete refund-list visibility/pagination, Dashboard refund visibility, and reversal behavior.
- Confirm account funding, refund age constraints and operational reconciliation evidence for Casaio’s actual account. No such confirmation was obtained here.

### Production evidence (separately authorized)

- No production records were inspected. Before migration/cutover, obtain an authorized read-only census and reconcile each captured payment with complete provider refund history; classify multiple/missing/orphan attempts, stale aggregates, unmatched webhooks, COD/non-captured orders, and external refunds. Ambiguous accounts stay blocked. This is not permission to access production data.

## Implementation gate

### Must be resolved before shared-ledger implementation starts

1. Specify the monotonic old/new cutover fence, deployment/drain/rollback sequence, and no-dual-submitter proof.
2. Finalize provider refund identity scope and the provider-submitted terminal-failure attempt/retry/generation model.
3. Define legacy amount semantics by state; decide whether legacy import remains excluded from the first implementation until separately reconciled.
4. Approve a least-privilege financial action matrix and manual-refund operating rule.
5. Keep tax/shipping/coupon components fail-closed until their owner/accountant inputs are approved; do not authorize amounts from unresolved components.

### May be validated during implementation, with all submission flags disabled

- Strict schemas and deterministic ID implementations; transaction-specific read/write and document-size inventory; exact emulator concurrency/failure tests below.
- Server-only Rules, route authorization tests, audit projections, and migration dry-run fixtures.
- Reduce the unit cap based on measurements. Do not represent 60 or `12 + 6N` as a validated limit.

### Must be complete before production migration or provider submission

- Written owner/accountant/Razorpay decisions and dated account-specific evidence; authorized production census and complete provider reconciliation; migration rehearsal and source-preservation proof.
- Verified rules/index deployment, cutover fence active on every instance, no old/new overlap, named operators/runbook, monitoring/escalation, and explicit separate production approval.
- Isolated emulator + fake-provider validation of all transitions and a tested cap. No production readiness follows from this documentation review.

## Focused emulator and integration test matrix

| Area | Required cases and assertions |
|---|---|
| Provider identity | Same refund ID repeated under same event, different event IDs, different payment, environment, or merchant namespace; exact duplicate is one posting, mismatched association quarantines and blocks, no cross-account reuse. |
| Submission/retry | Commit intent then crash before call; provider accepts but response is lost; webhook beats response; same key/body retry; changed body/key conflict; pending/unknown/failure cannot create second attempt; safe release/reclaim only for proven no-submission; submitted terminal failure stays blocked unless approved resolution protocol passes. |
| Cutover | Old/new mixed instances; fence changes during an in-flight request; old worker retries after fence; interrupted migration; code rollback; verify no path can issue outside shared account and rollback leaves submissions disabled. |
| Legacy | Every source state (`not_submitted`, `submission_unknown`, `pending`, `processed`, `failed/released`, missing/mismatched amount, multiple attempts, partial/unattributed provider refund); exactly one balance delta, no double count, source docs unchanged, ambiguous account blocked. |
| Authorization | Anonymous/customer/seller/support/admin/inactive admin/finance roles across every action; unauthorized caller cannot authorize, submit, release, import, map, or unfreeze; dual-control same-actor and separate-actor cases. |
| Atomicity | Inject failures after each write boundary for capture, reserve, release, process, unknown, reconciliation, and migration; assert no partial child set/account divergence; retries have no provider side effects. |
| Provider event ordering | Duplicate/out-of-order created, failed, processed, speed-changed; failed→processed before/after release; processed→failed; amount below/equal/above intent; incomplete pages; external refund race; actual provider totals never reduced or capped. |
| Limits | Exact per-transition reads/writes, serialized request bytes, max allocation bundle size, event fan-out, retry/contention at N values and N+1; over-cap fails before partial writes; post-provider transaction failure remains reconcilable. |

No tests or emulator runs were performed for this review.

## December 12 target assessment

As of December 8, 2026, the December 12 target is **not realistic for implementation and production readiness** on the available evidence. The critical cutover fence and several design decisions remain open, and owner/accountant/Razorpay answers, production census, code, isolated emulator validation, and separate production approval are still ahead. A narrowly scoped design resolution or disabled local prototype might be achievable if decisions arrive immediately, but that would not make the refund ledger safe to enable or migrate by December 12. Do not lower the safety gate to meet the date.

## Files inspected, changes, and validation

### Core review documents read in full

- `docs/customer-returns-refunds-phase-5.3.5.5.1-shared-refund-ledger-readiness-specification.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.2-design-remediation-report.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.3-unit-claim-generation-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.4-operation-child-reservation-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.5-legacy-adapter-schema-clarification.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.6-independent-design-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.7-blocker-resolution.md`

### Earlier policy/evidence documents consulted for relevant sections

- `docs/customer-returns-refunds-phase-5.3.5.1-decisions.md`
- `docs/customer-returns-refunds-phase-5.3.5.2-ledger-design.md`
- `docs/customer-returns-refunds-phase-5.3.5.2.1-legacy-inventory.md`
- `docs/customer-returns-refunds-phase-5.3.5.3-decision-resolution.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.2-webhook-audit.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.3-webhook-remediation-design.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.7-financial-evidence-recovery-audit.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.11-final-independent-isolation-audit.md`

### Source inspected to validate current legacy path and version boundary

- `src/lib/orders/cancellation-refund.ts` (`processOnlineCancellation`, especially lines 51–199)
- `src/lib/payment/refund-attempts.ts` (`isRefundAttempt`, `reserveCancellationRefundAttempt`, `transitionRefundAttempt`, lines 90–113, 184–220, 298–435)
- `src/app/api/orders/[orderId]/cancel/route.ts` (customer cancellation caller)
- `src/app/api/admin/orders/[orderId]/cancel/route.ts` (admin cancellation caller)
- `src/lib/payment/razorpay-webhook-inbox.ts` (version classifier, claim/finalizer, including `finishRazorpayWebhookInboxEvent`)
- `src/lib/payment/razorpay-webhook-processing.ts` (`recoverWebhookBatch`, including schema-version query filter)

Only this report was created. No application, test, Rules, index, dependency, configuration, or environment files were changed. No provider or production operation occurred. No migration, deployment, staging, commit, push, or application/emulator test was run. A documentation whitespace check was performed. The pre-existing `firestore-debug.log` remained unchanged; SHA-256 before and after review: `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`.
