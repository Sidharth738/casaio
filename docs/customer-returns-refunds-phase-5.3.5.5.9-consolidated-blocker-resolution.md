# Casaio Phase 5.3.5.5.9 — Consolidated Refund Ledger Blocker Resolution

**Verdict: CONDITIONAL PASS — only explicitly listed prerequisites remain.** The design now specifies fail-closed resolutions for all findings in the Phase 5.3.5.5.8 review and is suitable for implementation planning. This is not approval to implement, migrate, submit refunds, or release to production. Required infrastructure, owner/accountant/provider approvals, production evidence and measured transaction limits have not been verified. Where any prerequisite is absent, refund submission remains disabled and the affected payment remains blocked.

## Scope and evidence boundary

This is a documentation-only resolution. The consolidated specification was updated at its end in **Design Review Remediation — Phase 5.3.5.5.9**; that section is normative over contradictory earlier proposal wording. Earlier phase reports remain historical evidence. Source inspection confirms there is no shared refund-ledger implementation in the current source tree. No production records, Firebase settings, Razorpay account, provider API, or production deployment were accessed. No provider behavior is asserted beyond the supplied integration/code evidence; account-specific behavior remains an external gate.

## Phase 5.5.8 finding-to-resolution matrix

| Finding and 5.5.8 evidence | Resolution and consolidated-spec reference | Remaining condition / interim behavior |
|---|---|---|
| **Critical — legacy and ledger submitters could both refund one capture; rollback could reactivate legacy submission.** 5.5.8 §Finding, lines 13–21; consolidated spec §§8, 10, 14. Source evidence: `processOnlineCancellation` and the customer/admin cancellation routes. | Spec §B adds a monotonic per-account `refundControl` epoch/mode for compatible code, drained cutover, evidence census, legacy credential isolation, and forward-only rollback to `submissions_disabled`. | An epoch does not fence an old binary that never reads it. A sole refund broker or equivalent proven credential/network boundary must make every legacy deployment unable to authenticate a refund. Until negative tests prove that, no ledger submission is allowed. |
| **High — provider refund ID key omitted merchant/account/environment/payment scope.** 5.5.8 §Finding, lines 23–29; consolidated spec §§4.1, 5.5.2. | Spec §C defines the full tuple and deterministic key; persist and compare all fields. Webhook event ID is delivery dedupe only. | Confirm the stable merchant namespace and Razorpay refund-ID/idempotency scope with the account representative. Never assume provider IDs are globally unique. |
| **High — submitted failure retry and attempt cardinality were undefined.** 5.5.8 §Finding, lines 31–37; consolidated spec §§4.3, 4.6, 5, 5.5.3; owner DEC-40 in `docs/customer-returns-refunds-phase-5.3.5.3-decision-resolution.md`. | Spec §D permits only same-body/key replay under confirmed idempotency; ambiguity remains held. New retry requires evidence-backed release then a new operation/generation/attempt/key. | If Razorpay cannot prove finality/no-funds for the account and method, retain the hold and require manual reconciliation. No new key after idempotency expiry for an ambiguous request. |
| **High — legacy source, exposure and processed amounts were ambiguous.** 5.5.8 §Finding, lines 39–45; consolidated spec §5.5.5; legacy inventory `docs/customer-returns-refunds-phase-5.3.5.2.1-legacy-inventory.md`, sections on missing captures and unmatched attempts. | Spec §E distinguishes source request, validated exposure and actual processed amount. Strict `legacy_single_hold` has zero children, empty-set digest, one hold, no `authorizedAmountPaise`, and one balance delta. | Do not infer missing amounts. Unquantified/mismatched records block the payment, or the environment gate if the payment cannot be identified. Census and provider reconciliation precede any migration. |
| **High: finance authorization did not define action-level roles (historical finding).** This was the 5.5.8 finding at the time. | Later owner decision DEC-49 confirms the merchant/user as sole approver for routine refunds and financial reconciliation; no independent reviewer or maker-checker exists. The server must still enforce the sole-approver capability, audit requirements, and separate exceptional-action gates. | No authorization workflow exists. Generic admin is not finance authority; exceptional actions and production release remain separately blocked. |
| **High — Dashboard/manual refund could race account serialization.** 5.5.8 §Finding, lines 55–61; consolidated spec §§7.G, 12, 16. | Specs §§B.6 and I explicitly reject pre-submit history fetch as a lock and require operational access control/reconciliation or provider-side serialization. | Actual Dashboard access controls and provider serialization are unverified. Keep submissions disabled until operations can prevent or control the race. |
| **Medium — 60 units / `12 + 6N` was not a verified, transition-specific bound.** 5.5.8 §Finding, lines 63–69; consolidated spec §§5.5.4, 5.5.7, 5.5.9 §G/H. | Enumerate reads/writes and atomic boundaries for 14 transition classes. Treat 60 physical units and `12 + 6N` only as planning estimates. Measure actual reads, writes, bytes, retries, contention, SDK behavior and failure atomicity with the pinned implementation/emulator; set a lower tested cap if needed. | No cap is validated. Reject over-cap operations before writes. If the complete child set cannot be atomic, redesign; never split one claim across independently committed batches. |
| **Low — older 200-unit proposal could be mistaken as current.** 5.5.8 §Finding, lines 71–75; 5.5.2 historical proposal. | Consolidated normative text retains only the unverified 60 / `12 + 6N` planning estimate. The old figure is historical and superseded. | Use the consolidated specification; no index deployment or capacity claim is made. |

## Normative design resolutions

### Cutover and rollback fence

The current legacy refund path is `processOnlineCancellation` in `src/lib/orders/cancellation-refund.ts`; customer and admin routes call that service. It submits to Razorpay outside the future ledger's transaction. A Firestore control record cannot protect against old code that never reads it. Therefore cutover requires both the monotonic `refundControl/{merchantAccountNamespace}` epoch/mode **and** a hard provider credential boundary: preferably a sole refund broker with credentials unavailable to all application versions, or an equivalent verified isolation/rotation arrangement. If the refund API credential is shared with checkout functions, route those server operations through the broker or keep refunds disabled; do not distribute a replacement credential to old immutable deployments.

Cutover order: quiesce admission and increment epoch; drain in-flight requests and stop delayed jobs; read-only census legacy attempts; reconcile submitted/unknown attempts and complete refund history; prove old submitters cannot authenticate; deploy ledger-compatible code with submissions disabled; perform separately approved dry-run/import; verify per-payment and provider totals; then set `ledger_only` at a higher epoch. New reserve/submission intent binds the current epoch. Mixed-version requests fail closed. Interrupted work moves to `submissions_disabled`, never back to legacy. After any ledger submission/import, rollback is forward-only: preserve all data and the higher epoch, keep refund submissions disabled, and recover with a forward-compatible broker/application release. A legacy rollback build may provide read-only/support functions only. No old credentials, routes or jobs are reactivated.

### Provider identity and evidence

Refund identity is the complete tuple `(provider, merchant account namespace, environment, verified payment ID, provider refund ID)` under the canonical v2 tuple in the consolidated spec. The capture/payment scope and account key use the corresponding merchant/environment/payment tuple. The full tuple is persisted and compared on every read. Any collision or mismatched association is quarantined; there is no merge or overwrite. Signed webhook event IDs identify deliveries, not financial postings. Multiple events for a single refund converge on one provider-refund identity; only one independently verified processed amount can affect `processedAmountPaise`.

Capture status, refund status, integer-paise amount, currency and payment/order association must come from authenticated provider evidence or a trusted provider fetch. Webhook receipt, effect marker, local attempt status and browser response do not prove financial posting. Conflicting or incomplete evidence freezes the account; verified provider money movement is preserved even when it exceeds intent or captured amount.

### Attempt and refund state machine

| Observation | Outcome/action | Hold and retry rule |
|---|---|---|
| Intent exists but no dispatch | Commit exact attempt and `submission_started` before any network call. A demonstrably pre-dispatch transport failure may repeat the same request/key. | Hold all children; no second operation. |
| Provider accepted/pending | Record provider observation. | Hold; reconcile the same refund identity. |
| Timeout, crash, reset, ambiguous response, persistence failure | `submission_unknown`; retrieve exact provider entity and full paginated refund history outside transaction. | Hold all exposure. No new key or automatic retry. |
| Provider says failed | Append observation; failure alone is not terminal. | Hold until account/method-specific no-funds terminal evidence and full history. |
| Verified terminal no-refund | Only after provider evidence proves terminal no-refund and complete history, a separately authorized decision by the sole approver under a defined procedure may permit release. | Release old reservation/generation atomically only under that separately approved procedure; this owner decision alone does not authorize release. A later legitimate request is a new operation, generation and key. |
| Late processed after failure/release | Preserve both facts; post the verified refund once, freeze account, compute overage; do not compensate or recreate a hold. | No new claim until reviewed. |
| Idempotency window expired / provider behavior unknown | Manual review only; never replay under a fresh key. | Keep hold/block. |
| Duplicate/out-of-order event | Reconcile current provider state and history; append evidence, use refund identity for dedupe. | One posting maximum; processed cannot be undone by a later failure event. |

Attempt identity/body/hash/key is frozen before dispatch. Replays use the exact same key and body only while Razorpay confirms its semantics and retention window. No automatic retry follows any provider-submitted failure. A new provider refund is a distinct, explicitly approved operation only after evidenced terminal release; if the provider cannot establish finality, the operation remains unresolved indefinitely rather than risking a duplicate.

### Legacy mapping and migration

Only the five defined classifications are eligible: safely not submitted (`released_no_refund`, zero balance delta); submitted/pending or unknown with valid frozen request and durable submission intent (one hold equal to validated maximum exposure); provider-pending with exact verified provider identity/amount (one pending exposure); verified processed (actual provider amount posted once, no remaining exposure for that amount); or blocked/unquantified (no inferred balance, payment/environment frozen). Dashboard refunds without a local operation are payment-level provider facts, not invented Casaio operations or unit allocations.

Required migration sequence: authorized read-only census; zero-write dry run; evidence classification; deterministic source-path migration ID and idempotency marker; bounded transaction that validates the strict legacy branch and changes exactly one balance component; pre/post reconciliation to complete provider history; separate explicit authorization from the sole approver under a migration-specific procedure, and abort on any variance. No migration is authorized here; no independent reviewer exists. Historical nested attempts, orders, webhook receipts and refund-review records remain unchanged. Do not infer from order totals, `refundedAmountPaise`, local status, admin notes or effect markers.

### Authorization and transaction model

The exact 14-transition matrix—capture, operation/reservation, cancellation-vs-return, submission intent, provider response, unknown, processed webhook, terminal release, late processed, duplicate/conflicting webhook, external mapping, legacy import, account freeze and administrative recovery—is in the normative §G of the consolidated spec. Each row declares exact reads, atomic writes, idempotency, failure and recovery. The serializing account, exact unit guards, operation and bounded child set are read directly. All child updates, account deltas and append-only events commit together or none do. Provider calls stay outside transactions. Missing child or stale fence causes no partial financial write. A Firestore failure after provider success retains exposure and reconciles; it never triggers blind resubmission.

Ordinary admin and client security are not trusted as a finance boundary. Server routes must validate active scoped capability and approval digest. Until sole-approver capability and audit controls are implemented, all financial actions remain unavailable. Exceptional release, retry, migration, mapping, correction and unfreezing additionally require separate explicit authorization, complete evidence, and any applicable accountant/provider approval; no independent reviewer or maker-checker process exists. Firestore Rules deny browser access to private financial records but do not replace Admin SDK authorization.

### Capacity and testing prerequisites

`60` physical units and `12 + 6N` writes are unverified planning figures only. The fixed allowance is not proven complete. Measure every transaction at the worst-case child count with the pinned SDK/runtime and isolated emulator: document reads/writes, request bytes, per-document size, query/index behavior, retries/aborts, contention, concurrent claims, full event/provider/audit fan-out, and crash recovery at each boundary. Verify no partial writes when exceeding the measured bound. Set the supported cap at or below the largest fully tested atomic bound; if processing/release cannot fit, reduce the cap or redesign. Do not split a financial claim across batches.

Required tests include: epoch race and stale legacy denial; old/new mixed requests; rollback with ledger records; same refund ID across accounts/environments/payments; tuple tampering and collision; same-key replay and changed-body rejection; idempotency expiration; terminal failure vs late processing; duplicate/out-of-order events; all legacy mapping classes and missing evidence; same-unit cancellation/return race; sole-approver authorization, generic-admin denial, and exceptional-action denial without separate scoped authorization; each of the 14 transaction boundaries under injected failure; and atomic size-cap rejection. All provider behavior uses fixtures; no live request is needed.

## External decision register

| Decision owner | Required confirmation | Safe interim rule | Implementation / production effect |
|---|---|---|---|
| Merchant owner | Final reason eligibility, cancellation timing, item-specific coupon and shipping allocation edge cases; prohibit/control Dashboard refunds; sole approver for routine refunds and financial reconciliation is confirmed, while exceptional procedures require separate authorization. | Block amounts not covered by approved policy; no automated provider submit. | Amount logic and production release blocked until approved. |
| Indian tax adviser/accountant | GST for cancellations/returns; credit notes; partial tax and discount allocation; shipping tax; refund accounting; supplier commission reversal/settlement. | Tax-specific component remains blocked; no tax inference. | Tax-affected refund calculation and release blocked. |
| Razorpay/account representative | Refund ID scope, merchant namespace, partial/sequential refunds, idempotency scope/retention/replay, terminal failure/no-funds evidence, status finality/corrections, complete pagination and payment-method behavior. | Hold unknown exposure; no automatic retry/release. | Provider submission/retry blocked until written account/method evidence. |
| Production owner/operations | Authorized read-only legacy/provider refund census; capture associations; actual external refunds; pending/unknown cases; manual-access controls and reconciliation authorization. | Block affected payment or environment. | Migration and production balance initialization blocked. |
| Security/platform owner | Sole broker or equivalent credential/network isolation; old instance/job denial; epoch enforcement; stale-worker denial; forward-only rollback exercise. | `submissions_disabled`; old path never reactivated. | Any live-capable submit implementation blocked. |
| Sole finance approver / merchant owner | Sole routine approver is confirmed; no independent reviewer or maker-checker exists. Implement scoped server capability and audit requirements; separately define and authorize exceptional actions, service identity, revocation and audit retention. | Deny all privileged finance actions until implemented and authorized. | Financial authorization implementation/release blocked. |
| Implementation owner | Pin SDK/runtime and provide emulator/size/concurrency evidence with accepted cap. | No cap and no over-cap writes. | Transaction implementation cannot be enabled until tested. |

## Remaining risks, readiness and release gates

The protocol addresses the 5.5.8 design gaps but cannot manufacture external evidence. Risks remain if credentials are shared with old deployments, manual provider refunds cannot be controlled, Razorpay cannot establish terminality/idempotency, production legacy history is incomplete, finance roles are not staffed, or full-set Firestore transactions exceed measured limits. Those cases are explicit holds, not exceptions.

**Implementation planning gate:** conditional pass. Teams may plan schemas, fixtures and disabled code only after owner approval of the workstream. Actual refund submission, production migration and enabled finance actions remain separately blocked until external and measurement prerequisites pass.

**Production release gate:** require successful nonproduction security/transaction tests; approved owner/tax/accountant decisions; account-specific Razorpay evidence; authorized read-only production census and complete reconciliation; verified old-writer credential fence; operational control over Dashboard refunds; separate explicit production authorization (not implied by routine sole-approver authority); tested forward-only rollback; and monitoring/runbook approval. This report establishes none of those production facts.

## Files read, changed and validation

**Design documents read:**

- `docs/customer-returns-refunds-phase-5.3.5.5.1-shared-refund-ledger-readiness-specification.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.2-design-remediation-report.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.3-unit-claim-generation-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.4-operation-child-reservation-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.5-legacy-adapter-schema-clarification.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.6-independent-design-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.7-blocker-resolution.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.8-final-independent-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.1-decisions.md`
- `docs/customer-returns-refunds-phase-5.3.5.2.1-legacy-inventory.md`
- `docs/customer-returns-refunds-phase-5.3.5.3-decision-resolution.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.11-final-independent-isolation-audit.md`

**Source paths inspected:** `src/lib/orders/cancellation-refund.ts` (`processOnlineCancellation`); `src/app/api/orders/[orderId]/cancel/route.ts`; `src/app/api/admin/orders/[orderId]/cancel/route.ts`; `src/lib/payment/refund-attempts.ts` (`reserveCancellationRefundAttempt`, `transitionRefundAttempt`); `src/types/order.ts` (`OrderPayment`, `RefundAttempt`); `src/lib/payment/razorpay-webhook-inbox.ts`; `src/lib/payment/razorpay-webhook-processing.ts`; and the source/schema searches for proposed shared-ledger collection names. The source paths establish the current legacy flow only; they do not establish production data or provider behavior.

**Files changed:**

- Updated `docs/customer-returns-refunds-phase-5.3.5.5.1-shared-refund-ledger-readiness-specification.md` with the normative Phase 5.5.9 section and readiness wording.
- Created this report.

**Validation:** whitespace/diff validation only for these two documentation files. No application tests, emulator, build, provider, production or migration validation was run or is claimed. The pre-existing working tree and `firestore-debug.log` were preserved; the log's pre-work SHA-256 was recorded for comparison and was not intentionally read, written or truncated.

**Not implementation approval:** This phase changes documentation only and does not authorize ledger code, production migration, live refunds, deployment, or provider configuration changes.

## Subsequent finance-authority decision update

A later owner decision recorded in `docs/customer-returns-refunds-phase-5.3.5.3-decision-resolution.md` establishes the merchant/user as the sole approver for routine refunds and financial reconciliation decisions. No independent finance approver or maker-checker arrangement has been designated. This supersedes this report's earlier assumption that naming a second reviewer is a prerequisite for routine approval. It does not establish a server-enforced capability, authorize any provider submission, or authorize exceptional reconciliation, unfreezing, legacy migration, or production release. Those actions remain separately gated and require explicit scoped authorization and evidence. Generic admin access is not finance authority; accountant approval remains required for unresolved tax/accounting matters.
