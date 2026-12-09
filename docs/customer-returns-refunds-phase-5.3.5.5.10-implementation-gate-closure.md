# Casaio Phase 5.3.5.5.10 — Implementation Gate Closure

## Verdict

**CONDITIONAL — SPECIFIC PREREQUISITES.** A nonproduction, non-submitting implementation stage may begin only with fake provider evidence and submission/migration capabilities hard-disabled. The current source does **not** fence the legacy Razorpay refund submitter, and there is no infrastructure evidence that old deployments or credentials are disabled. Any stage that routes real cancellations/returns through the new ledger, submits provider refunds, or migrates balances is blocked until the prerequisites below are met.

No production data or settings were accessed. No Razorpay or Shiprocket request was made. No migration was run.

## Evidence status

| Prerequisite | Current evidence | Status / gate |
|---|---|---|
| Old/new provider submission fence | `processOnlineCancellation` directly calls Razorpay's refund endpoint; no `refundControl`, broker, or shared submission fence exists in application source. Local files do not establish Vercel deployment/credential state. | **BLOCKS provider-integrated implementation and release.** A design flag or new route alone does not fence old instances. |
| Provider identity and status behavior | Local webhook code authenticates and records event IDs, but no source establishes account-level refund ID scope, idempotency expiry, or terminal-failure semantics. | **BLOCKS retry/release policy and provider-enabled path.** Owner must obtain account-specific written evidence. |
| Legacy census | Existing admin views show bounded subsets of current attempts/reconciliation cases; they are not a complete payment/refund census and have no complete provider-history snapshot. Production census was not authorized or run. | **BLOCKS per-payment enablement and migration.** Read-only census plan below requires separate authorization. |
| Finance decisions/authorization | Current routes use generic admin authorization; no refund-specific finance capability exists. The owner has confirmed the merchant/user is the sole approver for routine refunds and financial reconciliation; no independent reviewer or maker-checker exists. Accountant-dependent treatment remains unresolved. | **BLOCKS refund approval, release, mapping, migration and production access.** Keep privileged actions disabled until the decision is implemented as a server capability with audit evidence; exceptional actions require separate authorization. |
| Firestore atomicity/capacity | Official platform limits can be documented; no ledger transaction exists to measure. | **BLOCKS selecting a production/tested cap and enabling full-set transactions.** 60 and `12 + 6N` remain unverified estimates. |

## Old-version refund submission fence

### What source enforces today

- `src/lib/orders/cancellation-refund.ts`, `processOnlineCancellation` (especially the direct request at lines 169–183), obtains Razorpay credentials, reconciles existing payment/refund state, records the legacy attempt, then posts to `/v1/payments/{paymentId}/refund` with the stored idempotency key. This is a source-code-enforced legacy path, not a shared-ledger path.
- `src/app/api/orders/[orderId]/cancel/route.ts` and `src/app/api/admin/orders/[orderId]/cancel/route.ts` invoke that service. Customer/admin route authorization does not add a ledger fence.
- `src/app/api/payment/webhook/route.ts` authenticates raw-body webhook signatures, validates the `x-razorpay-event-id`, and persists/processes events. Webhook processing reconciles/refers to existing attempts; it does not create a refund submission.
- `src/app/api/admin/payment-reconciliation/route.ts` GET reads bounded local records. Its POST fetches Razorpay payment/refund state and records reconciliation; it does not submit a refund. It can still make a provider read if called, so it is not a census command to execute in this phase.
- `src/app/api/admin/refund-webhook-review/route.ts` lists bounded legacy review rows and records review notes. A review note does not establish provider truth.
- Search of `src` found no ledger `refundControl` epoch, sole refund broker, legacy-path fence, refund task queue, or alternate scheduled refund submitter. No `vercel.json` or deployment manifest was present; `next.config.ts` contains site redirect/cache configuration, not a refund control. `firebase.json` contains local emulator settings, not production IAM or Vercel evidence.

### Restriction classification

| Restriction type | Verified? | Finding |
|---|---|---|
| Documented design intention | Yes | Phase 5.5.9 specifies a monotonic fence and forward-only rollback. A specification is not an active control. |
| Source-code-enforced restriction | **No for old/new exclusion** | The direct cancellation submitter above remains. No shared epoch is checked at the provider-call boundary. Existing attempt/idempotency safeguards do not serialize against a future independent ledger path. |
| Infrastructure-enforced restriction | **Not verified** | No Vercel, secret distribution, credential rotation, network egress, or provider account access configuration was inspected. |
| Deployment/operations change required | **Yes** | Old deployments and delayed invocations must lose refund capability before a ledger submitter is enabled. |

### Smallest safe later enforcement

Implement a **single refund submission broker** as the only holder of refund-capable Razorpay credentials. Move every application refund submission—including legacy cancellation—behind it. The broker must verify current account/environment `refundControl` epoch, operation/attempt identity, signed/approved authorization, frozen amount/body/hash/idempotency key, and current mode transactionally before dispatch. All application versions, background workers and delayed requests lack direct refund credentials. Deploy with submission disabled, drain old calls, rotate/isolate credentials, and prove an old build cannot reach a working refund credential. If the same Razorpay credential is needed by legacy payment operations, broker those operations too or keep refunds disabled; do not assume a feature flag fences an old binary. The broker and credential boundary are not present today.

After any ledger submission/import, rollback must set a higher fence epoch to `submissions_disabled`, preserve ledger/provider facts, and recover forward. Never restore legacy refund credentials, old submission routes, or a lower epoch. Until a negative old-build test and deployment evidence pass, the old/new fence is a blocking prerequisite.

## Razorpay account evidence checklist

The owner should collect a dated evidence packet from the Razorpay Dashboard/account representative. Do not include API secrets, webhook secrets, full customer data, or credentials.

| Evidence item | Owner must supply/confirm | Why it gates the ledger |
|---|---|---|
| Merchant/account identity | Non-secret merchant account identifier and confirmation that it maps one-to-one to Casaio's configured `merchantAccountNamespace`; account ownership and support contact. | Scopes deterministic capture/refund identity. Never use a secret or browser value as namespace. |
| Live/test identity | Separate confirmation of which key/configuration and webhook endpoint correspond to test and live; documented mapping without disclosing secret material. | Prevents test/live refund-ID collisions and cross-environment posting. |
| Refund ID uniqueness scope | Written answer whether refund IDs are unique per merchant, environment, payment, or narrower scope; evidence for reused IDs across accounts/payments if applicable. | The design conservatively keys by merchant namespace + environment + payment ID + refund ID. No global uniqueness is assumed. |
| Idempotency | Confirm refund endpoint/header support, exact scope, retention/expiry, same-key/same-body replay result, changed-body behavior, and response-loss recovery. Provide current official documentation/account confirmation date. | Determines whether an identical attempt can safely replay. Expired/unknown idempotency means reconcile only; no new key for ambiguity. |
| Refund status and finality | Define `pending`, `processed`, `failed`, status correction/late events, and evidence that proves terminal no-funds-moved status for each enabled payment method. Confirm whether failed may later process. | A `failed` webhook/API snapshot alone does not release a reservation. Unsupported terminality leaves the hold blocked. |
| Multiple/partial refunds | Confirm partial and sequential refund support, remaining refundable balance semantics, currency/amount units, and provider-side rejection behavior when balance is exhausted. | Validates the shared per-capture account model and amount checks. |
| Refund history completeness | Confirm list endpoint pagination/cursor semantics, consistency/visibility delay, duplicate behavior, and how to establish a complete history snapshot. | Incomplete history cannot release holds or reconcile a payment. |
| Webhooks | Confirm active events and endpoint environment; event ID header semantics; duplicate delivery/retry behavior; event ordering and retry schedule; signature-secret rotation procedure. Provide sanitized dashboard evidence. | Event ID deduplicates delivery only. Out-of-order events require provider-state reconciliation. |

**Evidence status:** none of these account-specific confirmations was obtained in this audit. Source shows a legacy request sends `X-Refund-Idempotency` (`src/lib/orders/cancellation-refund.ts`) and the webhook route reads `x-razorpay-event-id`; this does not prove Razorpay account behavior or dashboard configuration.

## Legacy refund census readiness — specification only

### Existing data access and limitations

- Canonical current order facts are in `orders`, including payment method/status, Razorpay IDs, optional `refundedAmountPaise`, active attempt pointer, order amount and cancellation state (`src/types/order.ts`, `OrderPayment`/`RefundAttempt`). These aggregates are not independently sufficient proof of captured or refunded amounts.
- Historical cancellation attempt documents are `orders/{orderId}/refundAttempts/{attemptId}`. They include frozen request amount/body, payment ID, INR, idempotency key and local/provider status. Local status does not prove submission or completion.
- `GET /api/admin/payment-reconciliation?refunds=true` in `src/app/api/admin/payment-reconciliation/route.ts` uses a collection-group query limited to 100 attempts and does not provide a complete paginated census. The order-specific GET reads one order, its attempts and at most 50 audit records. Its general payment-reconciliation GET is limited to 100 orders already flagged for reconciliation.
- `GET /api/admin/refund-webhook-review` in `src/app/api/admin/refund-webhook-review/route.ts` is limited to 100 review records. It is not a provider refund history or full-order scan. The existing POST reconciliation route makes provider read calls and writes operator audit/order reconciliation state; it must not be repurposed as a zero-write census.
- Webhook inbox/refund review records can contain signed event evidence, but receipt or effect-marker status alone does not establish a ledger posting (`src/app/api/payment/webhook/route.ts`, `src/lib/payment/razorpay-webhook-inbox.ts`, `src/lib/payment/razorpay-webhook-processing.ts`).
- No canonical `capturedPayments`, `refundAccounts`, `providerRefunds`, or shared `refundOperations` ledger collections were found in source/rules. Dashboard/manual refunds are not guaranteed to have local order associations.

### Future read-only census protocol

Do not run until the owner separately authorizes a narrowly scoped, read-only production exercise. Use an IAM principal with Firestore read-only access and a provider Dashboard viewer role; no write access, API secret, migration credential, or refund permission. Require a named operator and explicit approval from the sole finance approver; no independent reviewer exists, so do not represent this as maker-checker reviewed. First run against synthetic fixtures. Production output must be aggregate-first and retained in an access-controlled location; no customer names, addresses, emails, phone numbers, raw webhook payloads, credentials, or unrestricted order export.

1. **Enumerate payment/order sources:** page every order in stable document-ID order; classify `razorpay` versus historical `cod`, non-captured, missing payment ID, captured/paid, refund-related status, and malformed/legacy schema. Record read window/time, page cursor, counts, and query coverage. Do not filter only on `reconciliationRequired`.
2. **Enumerate attempts and reviews:** enumerate every nested `refundAttempts` document and associated `refundReconciliationAudit`; enumerate legacy `refundWebhookReview`, review states/actions, and v1/v2 inbox evidence without mutating them. Include attempts not pointed to by `activeRefundAttemptId` and multiple attempts per order.
3. **Obtain independent provider evidence:** through separately authorized Dashboard export or approved read-only provider process, gather all captured payments and all refund rows/pages per account/environment. No provider API is called by this phase. Record whether full pages/history are evidenced; if not, mark unknown. Include manual/dashboard refunds and those with absent local attempts.
4. **Join conservatively:** associate by exact payment ID first, then corroborate order/payment IDs, amount/currency, receipt/notes and account/environment. Never join solely by order total, receipt text, `refundedAmountPaise`, event ID or local state. Duplicate IDs, multiple candidate attempts, amount/currency mismatch, missing capture, missing page, or ambiguous order association become manual-review blockers.
5. **Reconcile each payment:** compute integer-paise verified capture; unique verified processed refund sum by scoped refund ID; pending/unknown maximum exposure; count and amount of local attempts; `refundedAmountPaise` separately; known manual/external refund totals; unresolved/unquantified exposure; and `capture - processed - reserved` only if all evidence is complete. COD/non-captured orders are excluded from Razorpay balance and reported separately as historical compatibility counts.
6. **Finance decision and audit:** Compare aggregate counts and paise totals against complete provider account reports. The sole finance approver may make a separately authorized, evidence-backed classification decision within the approved scope; record authenticated actor, server UTC timestamp, reason, evidence reference/digest, and immutable audit event. No independent reviewer exists. No production balance initialization or migration follows automatically.

### Report fields (no census executed)

Each restricted case row should include: opaque `censusCaseId`; account namespace/environment; internal order reference or keyed pseudonym; payment method; order payment/cancellation status; capture evidence class/reference, amount paise and currency; payment ID in a restricted masked/reference field; local `refundedAmountPaise` and its provenance; all attempt IDs/states/request amounts/currencies/submission evidence/provider refund references; provider refund IDs/statuses/amounts/currency/payment association and evidence reference; source category (local cancellation, webhook, manual/dashboard, unknown); completeness of provider pagination; duplicate/contradictory associations; proposed classification (`verified_capture`, `processed`, `pending_exposure`, `unknown_exposure`, `unattributed_external`, `non_captured`, `historical_cod`, `blocked`); reserved/processed/unknown totals; exact variance and block reason; evidence digests; authenticated decision actor and server UTC decision timestamp. Keep exact identifiers and source links in the restricted case store; the summary export uses pseudonyms and aggregates only.

Required rollups: counts and INR paise for captured payments; unique processed refunds; pending and unknown exposure; local legacy attempt totals; unassociated manual refunds; `refundedAmountPaise` totals separately; missing/contradictory evidence; COD/non-captured orders; per-payment apparent overage; and total blocked exposure. A total is **not reconciled** if provider history is incomplete or if any amount lacks trusted capture/refund evidence.

## Owner, accountant and finance decision sheet

No person's name or identity is recorded here. The merchant/user has confirmed being the sole designated approver for routine refunds and financial reconciliation decisions. No independent finance approver or maker-checker arrangement exists. This documents authority only; no capability is implemented or enabled.

| Decision | Required approver(s) | Open question | Safe interim restriction |
|---|---|---|---|
| Final owner refund policy | Merchant owner: `________________` Date: `________` | Confirm eligible cancellation/return reasons, post-dispatch/case exceptions, coupon rounding/tie-break, shipping allocation where actual parcel costs are missing/different, reverse-shipping allocation, and manual Dashboard refund prohibition/control. | Block any refund amount or external-refund action not determined by approved versioned rules. No automatic submission. |
| Tax/accounting rules | Qualified Indian tax adviser/accountant: `________________` Date: `________` | Confirm cancellation/return GST, credit notes, partial tax/discount allocation, shipping tax, refund accounting, and supplier commission reversal/settlement treatment. | Keep tax-dependent amount components blocked; do not infer tax from existing totals or labels. |
| Finance authority and audit record | Sole designated merchant/user approver; identity not supplied | Confirmed: sole approval authority for routine refunds and financial reconciliation; no independent reviewer or maker-checker. Exceptional reconciliation, unfreezing, legacy migration, and production release require separate explicit, action-scoped authorization and are not authorized by this decision. Accountant approval remains required for unresolved tax/accounting treatments. | Any future approval must record authenticated actor, server UTC timestamp, reason, evidence reference/digest, scope/version, and immutable audit event. Generic admin access is never a substitute. Keep submission, exceptional state changes, migration, and production release disabled absent their separate gates. |
| Operations and manual refunds | Operations owner: `________________` Date: `________` | Confirm how dashboard/manual refunds are disabled or operationally serialized, monitored and escalated. | Automated submissions remain disabled if dashboard refunds can race the ledger. |

Provider/account questions are in the separate Razorpay checklist; no owner selection substitutes for provider evidence.

## Firestore limits and validation plan

### Documented platform constraints versus measurements

Official Firestore documentation currently lists for Native/Standard quotas: maximum document size **1 MiB**; API request size **10 MiB**; transaction time limit **270 seconds** and **60-second idle expiry**; maximum **500 field transformations on a single document** per commit/transaction; up to **40,000 index entries per document**, **7.5 KiB per index entry**, and **8 MiB total index-entry size per document**. These are platform ceilings, not proof that a Casaio transaction fits.

Firestore release notes state the old general **500 writes-per-transaction** limit was removed on March 29, 2023. Do not apply the old limit as current. The transformation limit is per document and is a different constraint. Official docs say transactions can retry on contention, must read before writes, and apply writes atomically; server-client concurrency behavior depends on database concurrency mode. Actual project mode and deployment topology were not inspected. Current local `npm ls` reports `firebase-admin@14.5.0` and `@google-cloud/firestore@9.3.0`; this local install is not evidence of production's deployed dependency/runtime.

Sources: [Firestore quotas and limits](https://firebase.google.com/docs/firestore/quotas), [Firestore transactions and batched writes](https://firebase.google.com/docs/firestore/manage-data/transactions), [Firestore release notes — removal of 500-write limit](https://docs.cloud.google.com/firestore/docs/release-notes), [Firestore transaction contention and concurrency](https://firebase.google.com/docs/firestore/transaction-data-contention), and [Firestore Emulator limitations](https://firebase.google.com/docs/emulator-suite/connect_firestore).

### What requires implementation measurement

Measure using the pinned runtime/SDK and real proposed schemas: document reads and writes per transition; request bytes including index mutations; largest document and index footprint; serialized allocation/manifest size; query/index execution; transaction retries/aborts and latency; hot account/unit contention; concurrent operation throughput; all event/provider/audit writes; behavior after process loss between intent/provider response/Firestore commit; and the largest full child set that reserves, processes, releases and reconciles atomically. The 60 physical units and `12 + 6N` writes are **not validated**. No current implementation exists from which to produce measurements. Emulator results alone do not prove production limits because the emulator does not implement every production transaction behavior, does not track compound indexes, and may accept transactions too large for production.

### Smallest staged test plan

1. **Pure domain tests:** deterministic IDs/digests, integer-paise sums, strict child/legacy mode validation, idempotency/body immutability, schema and identity mismatch rejection.
2. **Isolated emulator transaction tests:** two concurrent reservations for one unit; cancellation-vs-return race; duplicate operation requests; stale fence epoch; duplicate webhook deliveries; provider unknown retains all holds; late processed after failure/release posts once; conflicting event freezes; full N-child reserve/process/release commits all or none under injected validation/write failure; over-cap operation writes nothing; legacy source remains unchanged and imported once. Use demo project IDs and isolated emulator logs.
3. **Isolated server integration tests:** exercise Admin SDK routes/broker with fake Razorpay transport for timeout before/after dispatch, response loss, webhook ordering, persisted inbox receipt, retry/reconciliation, sole-approver authorization, generic-admin denial, and denial of exceptional actions without separate scoped authorization. Assert no provider call occurs inside Firestore transaction callback and no real credentials are loaded.
4. **Nonproduction platform validation (separately approved):** verify needed indexes in a dedicated Firebase project; measure representative serialized transactions and contention against the selected server SDK/runtime. Do not use production data. The emulator does not validate index existence or every service limit.
5. **Provider sandbox validation (separate authorization):** only after account checklist approval, test idempotency/replay, partial refund and terminal status/event behavior in a Razorpay test environment; never use live refunds. Sandbox results do not by themselves prove live account settings.

## Implementation blockers vs production-only blockers

### Block provider-integrated implementation

- No current source or infrastructure fence stops a legacy version from submitting independently. The broker/credential boundary and negative old-version test are required before any new submission path can be connected or enabled.
- Provider idempotency, refund ID scope, and terminal failure semantics are unconfirmed. Keep retry/release branches disabled; fake-provider interface work is permissible.
- The owner has confirmed the sole-approver model for routine refunds and financial reconciliation, with no independent reviewer or maker-checker. A server-enforced capability/audit model is still absent; generic-admin authorization remains insufficient. Exceptional reconciliation, unfreezing, legacy migration, and production release need separate explicit action-scoped authorization and remain disabled.
- Actual transaction bound and maximum child set are unknown. Do not encode 60 or `12 + 6N` as the supported cap.

### Block production release and migration (also not approved here)

- No authorized, read-only legacy/provider census or per-payment reconciliation has occurred; no independent reviewer is designated, and the sole-approver decision does not authorize a census, migration, or production balance initialization.
- No account-specific Razorpay evidence, complete owner policy approvals, accountant decisions, separate authorization for exceptional actions or production release, or manual Dashboard refund control has been supplied. The sole-approver decision does not resolve these gates.
- No production credential isolation, old deployment retirement, migration approval, index/rules deployment, rollback exercise, or monitoring/runbook evidence exists.

Accordingly, a staged phase may build isolated schemas/domain logic and fake-provider tests only if refund submission, production access and migration are absent by construction. Integrating the new ledger into live cancellation/return routes remains blocked until the old-version fence, server-enforced sole-approver authorization/audit controls, and all applicable provider/accountant gates exist. Existing source continues to use the legacy cancellation implementation; this report has not changed it.

## Files inspected and validation

**Documents:** complete contents of the consolidated specification, `docs/customer-returns-refunds-phase-5.3.5.5.8-final-independent-review.md`, and `docs/customer-returns-refunds-phase-5.3.5.5.9-consolidated-blocker-resolution.md`; relevant Phase 5.3.5.1 decisions, Phase 5.3.5.2.1 legacy inventory, Phase 5.3.5.3 decision resolution, and Phase 5.3.5.4.4.11 webhook isolation audit.

**Source/configuration inspected:** `src/lib/orders/cancellation-refund.ts`; `src/lib/payment/refund-attempts.ts`; `src/app/api/orders/[orderId]/cancel/route.ts`; `src/app/api/admin/orders/[orderId]/cancel/route.ts`; `src/app/api/admin/payment-reconciliation/route.ts`; `src/app/api/admin/refund-webhook-review/route.ts`; `src/app/api/payment/webhook/route.ts`; `src/lib/payment/razorpay-webhook-inbox.ts`; `src/lib/payment/razorpay-webhook-processing.ts`; `src/types/order.ts`; `next.config.ts`; `firebase.json`; local `npm ls firebase-admin @google-cloud/firestore`.

**Changed file:** this document only. No source, tests, rules, indexes, environment files, or configuration were modified. No tests were run because this phase creates a decision/planning document and the ledger is not implemented. Firestore documentation was checked from official Firebase/Google Cloud pages; no emulator or production validation was performed. The worktree had pre-existing modifications and untracked files; they were preserved. `firestore-debug.log` was not modified; its SHA-256 was checked before and after and remained `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`.

## Subsequent finance-authority decision update

The owner decision recorded in `docs/customer-returns-refunds-phase-5.3.5.3-decision-resolution.md` supersedes this report's prior request to designate a finance lead, second reviewer, or maker-checker pair for routine approvals. The merchant/user is the sole designated approver for routine refunds and financial reconciliation decisions; no independent finance reviewer exists. This update does not create an authorization workflow or grant generic admins finance authority. Each exceptional reconciliation, unfreeze, legacy migration, and production release remains a separately gated action requiring its own explicit authorization and evidence; none is authorized here. Accountant approval for unresolved tax/accounting treatment remains required.
