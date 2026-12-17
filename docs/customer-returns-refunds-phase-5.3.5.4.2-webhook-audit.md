# Casaio Phase 5.3.5.4.2 — Razorpay Webhook & Refund Reconciliation Audit

**Prepared:** 2026-12-07  
**Scope:** Read-only code and configuration inspection. No production requests, provider API calls, customer-record access, source changes, or settings changes were performed.

## 1. Executive summary

Casaio has a public App Router webhook endpoint at `/api/payment/webhook`. It selects the webhook secret through the server-side Razorpay configuration, verifies an HMAC-SHA256 signature over the unparsed request body using a timing-safe comparison, and only then parses the event. The endpoint also processes signed payment authorization/capture events.

The supplied Dashboard evidence says the enabled webhook points to `https://casaio-sepia.vercel.app/api/payment/webhook` and subscribes to four refund events. The current code applies financial state transitions only to `refund.processed` and `refund.failed`. `refund.created` and `refund.speed_changed` are acknowledged by the generic fall-through without durable recording. The handler does not persist Razorpay's `x-razorpay-event-id`; it relies on refund-attempt state transitions and a deterministic review-record key instead.

The implementation provides useful safeguards for the existing full-cancellation workflow: it matches payment/refund IDs, checks INR and exact attempt amount, uses transaction-protected attempt transitions, preserves ambiguous events for operator review, and avoids downgrading a processed legacy refund on a later failure event. It is not a shared refund ledger. In particular, active refund attempts are terminal once succeeded or failed, the durable success transition does not update `refundedAmountPaise`, and legacy refund handling has a separate aggregate path. These are material constraints for partial returns and cumulative accounting.

The configured Vercel URL cannot be verified from repository contents. `next.config.ts` redirects `www.casaio.in` to the apex domain, but contains no redirect for the supplied `casaio-sepia.vercel.app` host. No local Vercel project/deployment configuration establishing that the supplied host remains assigned to the production app was found in the inspected tracked configuration. No request was sent to either public host. The Dashboard setting and live reachability therefore remain external facts requiring dashboard verification.

**Assessment:** the route's signature verification and current cancellation reconciliation have meaningful protections, but the refund lifecycle is incomplete relative to the proposed shared ledger. Verify and, if appropriate, update the production webhook URL through a separately approved dashboard operation; then implement event inbox/idempotency and shared-ledger compatibility in a separately reviewed phase. This report does not establish production reachability or readiness.

## 2. Evidence boundaries

### Supplied Dashboard evidence

The user-provided Dashboard snapshot says the webhook is enabled at `https://casaio-sepia.vercel.app/api/payment/webhook` with `refund.created`, `refund.processed`, `refund.failed`, and `refund.speed_changed` enabled, among other events. This was not independently verified in Razorpay.

### Repository evidence

The route, secret-selection code, Next.js redirect, refund-attempt state model, cancellation refund service, and admin reconciliation routes were read locally. Secret values and `.env.local` contents were not read. The repository cannot prove which Vercel deployment currently owns a hostname or whether production environment variables match the dashboard webhook secret.

### Provider documentation consulted

- Razorpay refund event definitions: [`refund.created`, `refund.processed`, `refund.failed`, and `refund.speed_changed`](https://github.com/razorpay/markdown-docs/blob/master/webhooks/refunds.md) and [Subscribe to Refund Webhooks](https://github.com/razorpay/markdown-docs/blob/master/payments/refunds/subscribe-to-webhooks.md). The docs describe `refund.created` as creation, `refund.processed` as successfully processed, `refund.failed` as unable to process, and speed-changed as a processing-speed change (instant to normal for applicable optimum-speed instant refunds).
- Razorpay webhook signature, raw-body, duplicate-delivery, and ordering guidance: [Validate and Test Webhooks](https://hdfcbank-collectnow-docs.razorpay.com/webhooks/validate-test/). It specifies HMAC-SHA256 with the webhook secret and raw body, identifies `x-razorpay-event-id` as a unique event ID for duplicate detection, says repeated deliveries are expected, and warns events may not arrive in event order.
- Razorpay refund entity status semantics: [Refunds Entity](https://hdfcbank-collectnow-docs.razorpay.com/api/refunds/entity/). The doc describes pending, processed, and failed statuses and processed as final.
- Razorpay webhook delivery/retry behavior and public-URL requirements: [About Webhooks](https://hdfcbank-collectnow-docs.razorpay.com/webhooks/) and [Webhook configuration](https://hdfcbank-collectnow-docs.razorpay.com/payments/dashboard/account-settings/webhooks/). These describe asynchronous server-to-server delivery and Dashboard configuration; they do not verify Casaio's particular Vercel hostname.

Provider docs can change. Account-specific event behavior, retry history, and actual endpoint delivery were not tested.

## 3. Source files and functions inspected

| File | Relevant function or data | Finding |
|---|---|---|
| [`src/app/api/payment/webhook/route.ts`](../src/app/api/payment/webhook/route.ts#L79) | `POST`; `getRefundReviewRef`; `preserveRefundForReview`; `markOrderRefundReview` | Public signed webhook handler, signature verification, refund branches, payment reconciliation, catch/error responses. Refund-specific branch starts at line 109. |
| [`src/lib/payment/razorpay-config.ts`](../src/lib/payment/razorpay-config.ts#L28) and [`razorpay-config-core.ts`](../src/lib/payment/razorpay-config-core.ts#L90) | `getRazorpayWebhookConfiguration` | Reads `RAZORPAY_WEBHOOK_SECRET` and mode selector; enforces matching configured mode and rejects missing/placeholder values. Values were not displayed. |
| [`src/lib/payment/refund-attempts.ts`](../src/lib/payment/refund-attempts.ts#L39) | `ALLOWED_NEXT_STATES`, `reserveCancellationRefundAttempt`, `transitionRefundAttempt` | Transactional cancellation-only reservation and provider-evidence state transition. `succeeded` and `failed` are terminal. |
| [`src/lib/orders/cancellation-refund.ts`](../src/lib/orders/cancellation-refund.ts#L31) | `fetchAllRefunds`, `processOnlineCancellation` | Fetches payment/refund state before cancellation refund submission, retains an uncertain attempt, freezes one request body/key, and reconciles provider evidence. No provider operation was invoked during this audit. |
| [`src/app/api/admin/payment-reconciliation/route.ts`](../src/app/api/admin/payment-reconciliation/route.ts) | Admin `GET`/`POST` | Admin-only reconciliation interface. Its POST performs provider reads and may transition an existing attempt; it is not a refund submission route. It was not invoked. |
| [`src/app/api/admin/refund-webhook-review/route.ts`](../src/app/api/admin/refund-webhook-review/route.ts) and [`src/lib/payment/refund-webhook-review.ts`](../src/lib/payment/refund-webhook-review.ts) | Admin review queue/actions | Shows preserved unmatched/ambiguous events and appends a review note; a note is not provider evidence and does not itself resolve the financial state. |
| [`src/types/order.ts`](../src/types/order.ts#L150) | `OrderPayment` | Stores `razorpayRefundId`, optional `refundedAmountPaise`, and a single `activeRefundAttemptId`; no captured amount/currency snapshot or shared refund-account model is present in this type. |
| [`next.config.ts`](../next.config.ts#L32) | `redirects()` | Permanent host-based redirect from `www.casaio.in` to `https://casaio.in/:path*`; no redirect for the supplied Vercel hostname is present here. |
| [`docs/customer-returns-refunds-phase-5.3.5.2-ledger-design.md`](customer-returns-refunds-phase-5.3.5.2-ledger-design.md) | Shared refund ledger proposal | Proposed architecture only; not evidence that the ledger is implemented. |
| [`src/lib/payment/refund-lifecycle.test.mjs`](../src/lib/payment/refund-lifecycle.test.mjs) | Route-level refund lifecycle tests using the imported `POST` handler | Covers duplicate/out-of-order events, payment/refund/amount/currency matching, invalid signature, early delivery retry, missing pointer behavior, legacy refund/review cases, and COD isolation. Tests were inspected, not run. |
| [`tests/prepaid-refund-lifecycle.emulator.test.mjs`](../tests/prepaid-refund-lifecycle.emulator.test.mjs) | Emulator-backed cancellation/webhook flow | Covers persisted cancellation attempt, concurrency, ambiguous submission retry, early/duplicate/contradictory/mismatched events, COD, and admin reconciliation. Tests were inspected, not run. |
| [`src/lib/payment/capture-routes.test.mjs`](../src/lib/payment/capture-routes.test.mjs) | Browser verification and capture-webhook paths | Covers capture webhook and verification coordination, not refund-event inbox semantics. Tests were inspected, not run. |
| [`src/lib/payment/refund-attempts.test.mjs`](../src/lib/payment/refund-attempts.test.mjs), [`src/lib/payment/refund-webhook-review.test.mjs`](../src/lib/payment/refund-webhook-review.test.mjs) | Attempt transition and review helper tests | Cover state/helper constraints, not production URL or provider delivery. Tests were inspected, not run. |

## 4. Event-by-event findings

### `refund.created`

- **Provider meaning:** a refund was created; it is not evidence that the refund completed. (Razorpay refund webhook docs linked above.)
- **Code behavior:** the refund-specific branch matches only `refund.processed` and `refund.failed` (`route.ts:109`). `refund.created` falls through to the payment parser, where there is no payment entity, and returns `{ received: true }` (`route.ts:418-419`). It is therefore neither correlated to an order nor stored in `refundWebhookReview`.
- **Impact:** acceptable as a non-final informational event only if the application has another durable source for pending status. Current active cancellation state is usually created by the initiating server flow, but a lost request response or externally initiated refund-created event does not produce a durable webhook record here. It cannot safely establish a refund balance.

### `refund.processed`

- **Authentication and association:** signature is checked first. The handler requires refund ID/payment ID/status, finds the Casaio order by `payment.razorpayPaymentId`, then validates Razorpay method, saved refund ID, exact integer amount, and INR for durable attempts (`route.ts:109-190`).
- **Mapping assumption:** the lookup uses `.limit(1)`; it assumes a Razorpay payment ID maps to exactly one Casaio order. Duplicate/corrupt order mappings are not explicitly detected by this query and should be surfaced by reconciliation if encountered.
- **Durable attempt:** `transitionRefundAttempt(..., 'succeeded', evidence)` runs transactionally and validates active pointer, attempt ID, order/payment association, amount/currency/refund ID, and allowed transition (`refund-attempts.ts:293-356`). It proceeds with cancellation completion and inventory restoration. A repeated same-state event is idempotently acknowledged.
- **Legacy attemptless order:** accepts only the order-total full refund for automatic finalization. Partial refunds, absent/invalid `refundedAmountPaise`, excess balance, and ambiguous cases are flagged for review. Partial processed event can increment the legacy `refundedAmountPaise` in its transaction but also opens reconciliation (`route.ts:214-299`).
- **Caveat:** success of the durable attempt marks order payment status `refunded` and stores `razorpayRefundId`, but the durable transition does not write `refundedAmountPaise` (`refund-attempts.ts:381-460`). Thus the aggregate is not a consistent shared financial authority across both paths.

### `refund.failed`

- **Provider meaning:** Razorpay could not process the refund; local source treats it as a terminal failure for the current attempt.
- **Durable attempt:** exact evidence is checked and the transaction marks attempt failed, cancellation failed, and payment `refund_failed` (`route.ts:109-190`; `refund-attempts.ts:424-435`). No refund amount is added to `refundedAmountPaise`.
- **Legacy attemptless order:** only eligible states are updated; a later failure after legacy `refunded` is ignored, so it cannot downgrade that state (`route.ts:234-240`, `route.ts:372-386`).
- **Ordering limitation:** Razorpay documents webhook delivery may be out of order. Casaio's durable attempt state machine makes both `succeeded` and `failed` terminal (`refund-attempts.ts:39-45`). A later opposite terminal event is acknowledged without changing the already-final attempt (`route.ts:184-190`). Provider docs identify `processed` as final, but this audit did not verify whether Casaio's account/method can produce a later authoritative correction after a failed event. If it can, the durable path would require reconciliation logic that records the conflict instead of silently treating it as resolved.

### `refund.speed_changed`

- **Provider meaning:** processing speed changed; official docs describe the event as applicable to certain instant refunds whose requested optimum speed changes to normal.
- **Code behavior:** no explicit branch exists. It follows the same no-payment-entity generic acknowledgement path as `refund.created` (`route.ts:418-419`) and is not persisted.
- **Impact:** no amount or completion is inferred, which is safe for financial finalization. However, there is no local audit trail or customer/admin-visible speed update from the webhook.

## 5. Signature, deduplication, and retry safety

### Confirmed protections

- Secret configuration is loaded before processing. `getRazorpayWebhookConfiguration()` checks configured payment mode against webhook-secret mode (`razorpay-config-core.ts:90-104`). Only the variable names were inspected; values were not read.
- `POST` reads `request.text()` and computes HMAC-SHA256 over that raw text, compares the supplied `x-razorpay-signature` using `timingSafeEqual`, and parses JSON only after signature verification (`route.ts:79-107`). This follows Razorpay's documented raw-body signature method.
- Invalid/missing config returns 503; invalid signature returns 400; processing exceptions return 500 (`route.ts:80-107`, `route.ts:607-610`). Transactional state transitions and deterministic review documents provide business-level idempotency for implemented refund events.
- Unmapped signed refund events are persisted to `refundWebhookReview` before returning success. When a cancellation is currently processing but the exact refund ID has not yet been stored, the handler returns 503 so Razorpay can retry (`route.ts:122-149`, `route.ts:224-233`). Other ambiguous events are generally preserved for admin review and acknowledged.

### Gaps and implications

- The route does not read or persist the `x-razorpay-event-id` header. Razorpay documents that this ID is unique per event and repeated deliveries are expected. Existing durable transition idempotency mitigates repeat financial transitions, but there is no general verified-event inbox or exact provider-event deduplication.
- `refundWebhookReview` key is a SHA-256 of event name, payment ID, refund ID, amount, currency, and status (`route.ts:20-29`). Repeated equivalent review events converge on one document; distinct statuses/event names produce separate documents. This is evidence dedupe, not event-ID dedupe.
- A refund with unknown payment/order mapping is saved and acknowledged. This avoids data loss locally but requires operator reconciliation; Razorpay will not be asked to retry after the durable review write succeeds.
- Provider docs state non-2xx responses are retried and repeated delivery is expected. Casaio's route returns 500 for transaction/inventory exceptions, 409/503 for some mismatches/transient registration states, and 2xx after durable review. Ensure the chosen 2xx cases always leave sufficient durable evidence for operators.
- No event-level receipt stores payload hash, provider event ID, processing state, retry count, or completion result. Current state is distributed across the order, refund-attempt subcollection, and review collection.

## 6. Production URL compatibility

| Question | Evidence-based answer |
|---|---|
| Is `/api/payment/webhook` present? | Yes: `src/app/api/payment/webhook/route.ts` exports `POST`. It does not require customer authentication; the Razorpay signature is the endpoint's request authentication mechanism. |
| Is the supplied `casaio-sepia.vercel.app` host referenced in local routing config? | No reference was found in inspected source/config. `next.config.ts` redirects only the `www.casaio.in` host to the bare domain. No `vercel.json` or local middleware rewrite/redirect establishing the supplied host was found in the inspected project root. |
| Would the canonical-domain redirect affect a request to `www.casaio.in/api/payment/webhook`? | The host redirect is configured for every path, including API paths, and sends the request to the apex host preserving the path. This is separate from the supplied `casaio-sepia.vercel.app` URL. The redirect's actual Vercel behavior was not tested. |
| Does the canonical-domain change itself redirect the supplied Vercel host? | No such behavior is expressed in the inspected `next.config.ts`. Whether Vercel attaches a project/deployment alias, or configures redirects elsewhere, is not established by this repository. |
| Is the configured endpoint reachable and delivering? | **Unverified.** No production GET/POST was sent, no Dashboard access was performed, and no Vercel deployment logs/settings were inspected. Dashboard status/URL evidence was supplied by the user only. |
| Do webhook redirects or HTTP method handling interfere? | Source contains a redirect for `www.casaio.in`, not the supplied host. Whether the old Vercel hostname responds directly, redirects, is retired, or points at a deployment cannot be safely inferred. Confirm with Vercel deployment/domain configuration and Razorpay delivery logs. |

**Operational conclusion:** the Dashboard hostname is not proven compatible merely because the endpoint source exists. Before relying on it, verify the production deployment alias, `POST` delivery behavior, environment mode and webhook-secret synchronization in the relevant dashboards/logs. If moving to `https://casaio.in/api/payment/webhook`, update the Razorpay Dashboard only in an approved operational change and retain old-secret handling for retries if rotating secrets; Razorpay documents old secret use for retried events after a secret change.

## 7. Compatibility with the proposed shared refund ledger

The ledger in `docs/customer-returns-refunds-phase-5.3.5.2-ledger-design.md` remains a proposal. Current behavior is cancellation-oriented:

1. **One active attempt:** `payment.activeRefundAttemptId` points to one attempt per order. `reserveCancellationRefundAttempt()` checks the active pointer and existing attempt history before creating a cancellation attempt. It cannot represent multiple partial refunds/returns concurrently against a payment.
2. **Refund amount basis:** attempt amount is derived from order `pricing.totalAmount` and stored in integer INR paise. There is no canonical captured amount/currency snapshot. Payment verification uses order total as the expected amount, but refund accounting cannot rely on an immutable captured-payment record for legacy cases.
3. **Aggregate mismatch:** `refundedAmountPaise` is optional. Legacy partial webhook handling may update it; durable cancellation transitions do not. A status of `refunded` can therefore coexist with missing aggregate balance data.
4. **Legacy review records:** `refundWebhookReview` stores signed event evidence and a reason, while admin review actions store notes/version. These are useful reconciliation inputs but do not allocate refunds to units or by themselves prove a provider balance.
5. **Provider ID/status:** durable attempts store one provider refund ID/status and exact request evidence. The order stores one `razorpayRefundId`. This is insufficient as the authoritative representation of multiple refunds against one captured payment.
6. **Duplicate/concurrent events:** Firestore transactions protect same-attempt transitions, but no global provider event inbox exists. A future ledger needs transactionally unique event ID handling plus business idempotency by refund ID/state. Different concurrent refund IDs currently have no shared cumulative reserved/processed balance transaction.
7. **Out-of-order state:** current attempt terminal states ignore opposite terminal events. Reconciliation must be able to preserve both event evidence and fetch current provider state rather than overwrite or discard a conflict.
8. **Cancellation versus returns:** cancellation and future per-unit return refunds would not share a transaction serialization point or remaining-balance cap. This permits architectural conflicts if separate refund mechanisms are introduced without migration.

**Required later changes (not implemented):** establish a verified captured-payment record; create shared integer-paise refund account; reserve cumulative balance transactionally for all cancellation/return operations; persist immutable allocations and provider submission attempts; add a verified event inbox keyed by provider event ID and normalized refund identity; use one transition/reconciliation service for webhook, admin provider reconciliation, and cancellation/return flows; keep unknown outcomes reserved; import legacy data only after provider-backed reconciliation; and make `refundedAmountPaise` a derived/compatibility projection rather than an independent authority.

## 8. Findings by severity

### Critical

- **None confirmed from inspected source alone.** Production endpoint reachability and secret alignment are unverified, so an operational outage cannot be ruled out.

### High

1. **No proof that the Dashboard URL targets the production deployment.** Supplied host differs from canonical Casaio domain; local code does not establish the Vercel alias. A stale/deleted alias or wrong deployment could cause webhook delivery failures and delayed payment/refund reconciliation. Requires Vercel/Razorpay dashboard evidence; no live check performed.
2. **Refund accounting is not a shared cumulative ledger.** Durable cancellation success does not update `refundedAmountPaise`, while the legacy partial path does. Concurrent/multiple refund flows cannot safely rely on one cap or one aggregate. This blocks partial-return refund implementation and automatic historical balance migration.
3. **No exact Razorpay event-ID inbox.** A valid duplicate is generally handled at business-state level, but no durable `x-razorpay-event-id` dedupe is committed with each processing transition. This weakens observability and replay handling and complicates future event processing.

### Medium

1. **`refund.created` and `refund.speed_changed` are acknowledged but not recorded.** The app does not maintain their event history or use them to expose pending/speed changes. They must not be treated as processed; current code does not do so.
2. **Opposite terminal refund events are acknowledged without reconciliation.** If a provider correction or late authoritative status differs from a stored terminal state, current durable attempt processing leaves the original state and does not necessarily open a reconciliation case. Account-specific correction behavior is unverified.
3. **Legacy events can be acknowledged into review without provider retry.** This is safe only if the review record is monitored and resolved through provider-backed reconciliation. Admin review notes alone do not resolve financial balances.
4. **Route tests do not cover the entire subscribed refund-event set or provider event-ID inbox behavior.** Existing route-level lifecycle tests cover `refund.processed`/`refund.failed`, signature rejection, duplicate/out-of-order business state, and legacy reconciliation; they do not prove `refund.created`/`refund.speed_changed` persistence, exact `x-razorpay-event-id` dedupe, or deployed routing.
5. **Payment-ID-to-order mapping uniqueness is assumed.** The webhook query returns at most one order; it does not explicitly detect multiple matching orders before applying a refund event.

### Low

1. **No local request tracing/correlation keyed to provider event ID.** This makes delivery diagnosis less direct when using Razorpay logs.
2. **Tests were not run as part of this audit.** Existing test source was inspected only; code coverage should not be mistaken for a fresh validation result.

## 9. Recommended remediation sequence

1. **Operational verification (no code):** with authorized Dashboard access, confirm whether `casaio-sepia.vercel.app` is attached to the production Vercel project/deployment, whether the path accepts POST directly, and inspect recent Razorpay delivery logs for successful 2xx. Decide the canonical webhook URL and update Dashboard only through an approved change.
2. **Route-focused tests:** add deterministic tests for valid/invalid raw HMAC, missing secret mode, all four refund events, unknown IDs, duplicate `x-razorpay-event-id`, duplicate refund/status, out-of-order event delivery, transaction failure/retry response, and active-attempt versus legacy behavior.
3. **Verified event inbox:** store signature-verified event ID, payload digest, event type, refund/payment IDs, receive/process status, and durable outcome transactionally. Keep business idempotency by refund ID/state in addition to provider event ID.
4. **Shared refund ledger implementation:** do not add return refunds or concurrent cancellation refunds until the captured-payment authority, aggregate reserved/processed balance, immutable allocation, and migration blockers from Phase 5.3.5.2 are resolved.
5. **Reconciliation path:** normalize all provider reads/webhooks through one state transition service. Conflicting or out-of-order terminal evidence should open an explicit reconciliation case and retain the reservation until evidence is resolved.
6. **Legacy reconciliation:** export and reconcile local attempts, order fields, review events, and provider refunds in a separately authorized data operation. Never infer missing captured amount or clear unresolved balances from an admin note alone.

## 10. Explicitly unverified production facts

- Dashboard enabled status, URL, and subscribed event list are user-supplied evidence, not independently confirmed.
- Whether `casaio-sepia.vercel.app` is currently assigned to Casaio's production project and what deployment it serves.
- Whether Vercel has project-level redirects, domains, middleware, protection, or routing not represented in the inspected repository.
- Whether POST requests to the configured endpoint receive a 2xx response and complete before Razorpay's timeout.
- Whether production environment values use the correct Razorpay mode and webhook secret; no secret values were read.
- Whether production delivery logs show retries, disabled webhook, signature mismatch, or successful refund events.
- Any live customer payment, refund attempt, refund balance, or order-level financial discrepancy.
- Whether Casaio's Razorpay account/payment methods can produce a provider correction after a refund failure, and exact semantics for that account.
- Whether every production refund event payload has fields matching the current integration assumptions.

No live APIs, webhook requests, production records, Vercel settings, or Razorpay settings were accessed. No tests were run. No source, environment, rules, dependency, or production files were changed; the only file created is this audit document.
