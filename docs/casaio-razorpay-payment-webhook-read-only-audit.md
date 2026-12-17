# Casaio Razorpay Payment and Webhook Lifecycle Audit

**Audit type:** Read-only source review

**Date:** 9 December 2026

**Scope:** Current repository implementation; no provider or production access

## Executive summary

The primary prepaid checkout path has meaningful server-side safeguards: order totals and payment amounts are derived from persisted server data; Checkout launch authorization is order-scoped and transactional; browser payment callbacks are not trusted as proof; Razorpay signatures and provider payment state are checked before capture is persisted; webhook deliveries are authenticated over the raw body and stored in a durable, deduplicated inbox. Browser verification and webhooks converge through transactional order updates and idempotent state checks.

This is **not a production verification**. No production endpoint, deployed configuration, Razorpay account setting, secret, or live payment was inspected. No tests were run in this read-only audit.

**Verdict: HOLD for refund-ledger integration and refund lifecycle sign-off.** The existing cancellation route still submits refunds directly to Razorpay outside the proposed shared ledger. In addition, contradictory refund evidence can be preserved for review without making the order's financial state reflect the later verified processed event. There is also a customer-status projection edge case for cancelled orders with late authorization. These do not show that browser-supplied success can mark an order paid; they do require resolution before the refund system is treated as a single authoritative accounting path.

## Architecture map

```mermaid
flowchart TD
  C[Customer checkout] -->|authenticated POST| O[orders/create]
  O -->|transaction: trusted pricing, stock, quote, pending order and active pointer| FS[(Firestore)]
  C -->|orderId| L[payment/create-order]
  L -->|transactional preparing claim| FS
  L -->|existing or receipt-recovered Razorpay order| R[Razorpay Orders API]
  L -->|fenced launch authorization| FS
  L -->|Razorpay order ID, amount, currency| C
  C -->|Checkout response; not trusted as success| V[payment/verify POST]
  V -->|HMAC + provider fetch + transaction| R
  V --> FS
  R -->|signed raw-body webhook| W[payment/webhook]
  W -->|HMAC, event ID, normalized evidence| I[(Private webhook inbox)]
  I --> P[Webhook processor]
  P -->|transactional payment/refund reconciliation| FS
  C -->|refresh/status| A[payment/attempt or payment-status]
  A -->|provider snapshot for reconciliation; never browser assertion| R
  A --> FS
  X[Customer/admin cancellation] --> CF[processOnlineCancellation]
  CF -->|direct refund submission + attempt state| R
  CF --> FS
```

The inbox is durable evidence and processing coordination, not itself a refund ledger. The existing cancellation refund-attempt documents and order payment fields remain the active cancellation accounting path.

## Finding register

| ID | Severity / status | Evidence and trigger | Impact | Remediation / test coverage |
|---|---|---|---|---|
| F-01 | **High — confirmed source behavior; provider event semantics unverified** | Durable refund-attempt path in `src/lib/payment/razorpay-webhook-processing.ts:203-228` rejects an opposite terminal transition (`succeeded` versus `failed`) as conflicting. Legacy order path at `:302-305` returns mismatch when a later refund event contradicts terminal `refunded` / `refund_failed`; caller stores review evidence at `:449-455`. | If `refund.failed` is processed first and a valid `refund.processed` event for that refund arrives later, the contradiction is retained for review but the current order/attempt remains failed and its refunded total may not reflect the provider's processed money movement. A customer-facing state can therefore understate a real refund. | Define an evidence-backed reconciliation path that freezes further refund submissions and exposes verified contradictory money movement without silently changing terminal history. Add direct failed→processed, processed→failed, duplicate and concurrent tests that assert order, attempt, review evidence and refunded totals. Existing tests cover processed→failed, not the reverse. |
| F-02 | **High — confirmed source boundary; integration intentionally absent** | Both `src/app/api/orders/[orderId]/cancel/route.ts:7-12` and `src/app/api/admin/orders/[orderId]/cancel/route.ts:5-7,46-86` call `processOnlineCancellation` in `src/lib/orders/cancellation-refund.ts:51-199`. That function can issue the provider refund request directly at `:169-180`. The non-production ledger foundation is not wired into this path. | There is no single shared refund accounting authority while this direct submitter remains active. The foundation cannot constrain the current cancellation refund route or all already-deployed application instances. | Keep customer/admin refund submission disabled or retain this path as the sole authority until a separately reviewed integration removes/fences every alternative submitter. For integration, use a deployment-level rollout fence and prove old versions cannot submit. Do not infer an infrastructure fence from the new code alone. |
| F-03 | **Medium — confirmed projection behavior** | `src/lib/payment/confirmation-state.ts:19-27` returns `cancelled` for a cancelled/completed order before checking `reconciliationRequired` and other unresolved statuses. Webhook authorization processing can record late authorization/reconciliation in `src/lib/payment/razorpay-webhook-processing.ts:507-579`; checkout status handling maps `cancelled` to a cancellation message at `src/app/(shop)/checkout/page.tsx:687-691`. | A cancelled order with a late authorization can be projected as simply cancelled instead of payment under review. It is not marked captured by this projection, but the user-facing state may hide an unresolved authorization. | Evaluate reconciliation and authorized states before the generic cancelled projection; add a cancelled+authorized/reconciliation test and verify checkout wording does not invite a duplicate payment. |
| F-04 | **Medium — potential; provider lookup/receipt behavior unverified** | `src/app/api/payment/create-order/route.ts:153-188` creates a Razorpay order after listing by stable receipt. If provider creation has an ambiguous outcome and subsequent receipt lookup errors or returns no item, the preparing claim may be released. The provider call is outside Firestore. | A retry could submit another Orders API create request for the same Casaio order if the first created provider order is not yet visible to the lookup. The claim fencing prevents two launch authorizations, but does not prove provider-side order creation is unique. The likely immediate consequence is an orphan provider order; duplicate charging requires an order to be exposed/used and is not established by this source path. | Confirm provider receipt lookup consistency/uniqueness semantics or introduce an evidence-backed way to preserve an ambiguous creation state without permitting a second create. Add a test where create succeeds remotely but receipt lookup is temporarily empty/unavailable. |
| F-05 | **Low — confirmed implementation limitation; account subscription unverified** | Webhook processing handles `payment.captured`, `payment.authorized`, `payment.failed`, `refund.processed`, and `refund.failed` in `src/lib/payment/razorpay-webhook-processing.ts:145-148`. Other syntactically accepted events are recorded as ignored; `refund.created` and `refund.speed_changed` do not post a financial effect. | If the merchant account depends on an ignored event as its only notification for a relevant state, the application relies on later status reconciliation or manual review. The configured dashboard subscriptions were not checked. | Compare subscribed events with the implemented event matrix in the Razorpay Dashboard. Keep `refund.created`/`refund.speed_changed` informational only; do not treat them as completed refunds. |

## End-to-end lifecycle and source references

| Stage | Source and behavior |
|---|---|
| Checkout order creation | `src/app/api/orders/create/route.ts:49-80` authenticates and accepts only Razorpay orders; `:194-285` validates address, product, shipping quote and request; `src/lib/orders/checkout-validation.ts:234-393` resolves trusted product/variant pricing and stock rather than trusting browser prices. The order, stock/coupon effects, quote consumption, checkout idempotency records and active payment pointer are committed in the Firestore transaction (`orders/create/route.ts:363-825`). The created order starts pending (`:324-343`). |
| Razorpay order and launch claim | `src/app/api/payment/create-order/route.ts:31-95` checks owner, pending state and active pointer, then obtains an order-scoped claim. Persisted total is converted to paise and INR (`:97-104`). Existing provider order IDs are fetched and checked (`:130-152`); otherwise a stable receipt is used to look for an existing order before create (`:153-205`). A transaction verifies claim ID/state/lease and provider order ID before persisting the ID and authorizing launch (`:242-279`). The short lease applies to preparing; failure cleanup releases only a still-preparing claim (`:223-232,281-305`). |
| Browser Checkout | `src/app/(shop)/checkout/page.tsx:472-612` creates/reuses the Casaio order and requests launch authorization. Razorpay receives the server-returned amount, INR currency and order ID (`:666-675`). Client callback data is submitted to verification, not treated as final success (`:755-786`). Dismissal acknowledges and refreshes status but does not release an authorized claim (`:799-826`). Errors after authorization place the UI in review (`:837-849`); primary launch controls are disabled during review (`:897`, `:1328-1344`). |
| Browser verification | `src/app/api/payment/verify/route.ts:48-113` verifies owner, stored order association and HMAC signature; then fetches the provider payment and requires exact payment ID, order ID, captured status, expected integer-paise amount and INR (`:105-113`; helper `src/lib/payment/attempt-state.ts:41-48`). Its transaction handles duplicate or additional capture IDs without overwriting the first and stores reconciliation when needed (`verify/route.ts:115-191`). GET at `:15-46` is only a persisted status projection, not a provider query. |
| Status recovery | `src/app/api/payment/attempt/route.ts:49-107` authenticates and can heal a missing active pointer from the owner's own unresolved order. It reads order/claim state (`:126-146`), fetches provider order/payments outside the transaction (`:194-200`), validates provider data, then transactionally reconciles late capture/authorization (`:220-352`). Failed snapshots remain pending (`:354-359`); retry eligibility requires untouched provider state and no blocking launch claim (`:360-363`). A provider snapshot is observational and does not itself release an authorized claim. |
| Webhook ingress | `src/app/api/payment/webhook/route.ts:10-32` reads bounded raw bytes; `:34-103` normalizes only selected evidence; `:106-143` selects server configuration and verifies raw-body HMAC; `:145-168` validates/parses, persists inbox evidence and processes it. Event ID is required (`:116-119`). Invalid signature returns 400; persistence/processing errors return retryable 503; conflict/manual review is acknowledged without pretending a financial transition succeeded (`:170-192`). |
| Webhook inbox | `src/lib/payment/razorpay-webhook-inbox.ts:118-120` derives a deterministic key from provider/mode/event ID. Duplicate same-ID/same-payload delivery is idempotent; same ID with different payload is conflict evidence (`:294-374`). Claims and finalization use transaction and fencing logic. Inbox states/outcomes describe event processing, not a refund ledger posting. |
| Refund/cancellation | `src/lib/orders/cancellation-refund.ts:51-199` checks current order/attempt and provider payment/refund evidence, records `submission_unknown` before external submission (`:148-167`), sends a refund request (`:169-180`), and records unknown/reconciliation outcomes on ambiguity (`:182-193`). Customer and admin routes invoke this same function. It is safer than trusting a browser response but remains separate from the proposed shared ledger. |

## Payment state transition table

| Input/evidence | Persisted effect | Safe interpretation / limit |
|---|---|---|
| New validated checkout order | `pending`, persisted amount/currency and active pointer | No payment has been confirmed. |
| Razorpay Order created/resumed | Provider order ID is saved only with a valid launch claim | Order creation is not payment capture. |
| Browser callback | Server verifies signature and fetches payment | Browser callback alone never sets captured. |
| Verified `authorized` | Stores authorized payment identity; can require reconciliation if late/conflicting | Authorization is not captured payment. |
| Verified `captured` or signed `payment.captured` | Persists captured status, payment ID, capture time and consumes coupon reservation transactionally | Exact order/payment/amount/currency association required. Additional or late IDs go to reconciliation rather than replacing captured identity. |
| `payment.failed` | Records failure metadata after association/status checks | Does not downgrade a captured order; a failed attempt snapshot alone does not prove the Razorpay order is terminal. |
| `refund.created` / `refund.speed_changed` | Inbox evidence only / ignored as financial completion | Not proof that money has returned. |
| Verified `refund.processed` | Updates durable attempt or legacy order path when allowed; requires association, amount/currency and state checks | Contradictory terminal status goes to conflict/review; finding F-01 describes incomplete financial projection for failed→processed. |
| Verified `refund.failed` | Marks eligible refund attempt/order failed | Must not be interpreted as successful refund. Opposite later event needs explicit reconciliation. |
| Provider unavailable / malformed / mismatch | 503, pending, conflict or reconciliation/manual review | Does not authorize a new payment/refund based on client assertion. |

The confirmation state helper is `src/lib/payment/confirmation-state.ts:19-45`. It distinguishes captured, pending, reconciliation-required, failed and cancelled, with the precedence issue noted in F-03.

## Race and idempotency analysis

### Browser callback versus webhook

Both channels can observe the same capture. Browser POST verification performs provider fetch and then transacts against the order; the webhook processor also validates authenticated provider evidence and updates the order transactionally. Same payment ID is treated as already captured/duplicate. A different captured payment ID is not allowed to replace the original and triggers reconciliation. Active attempt pointer consumption is in the capture transaction. This is the principal idempotency boundary; no test was executed during this audit.

### Dismissal, refresh and lost browser response

Dismissal is acknowledgment only. The endpoint `src/app/api/payment/launch-claim/dismiss/route.ts` validates owner/order/claim association and does not release an authorized claim. Client refresh checks persisted/provider status. An authorized claim remains blocking when provider state is unknown or merely reports created/zero attempts/no payments. This favors safety but can require support/operator reconciliation if the response is lost and no later event resolves it.

### Duplicate/out-of-order webhooks

Signed body plus `x-razorpay-event-id` is stored durably. Exact duplicate deliveries share a deterministic receipt; different payload under the same event ID is recorded as conflict. Processing claims are fenced. Domain writes are transactionally idempotent, so a crash after domain update but before receipt finalization can retry without repeating the state transition. Refund opposite-terminal ordering remains the material gap in F-01.

## Firestore, trust and security

- Server routes use `requireServerUser`/`requireServerRole` (see `src/lib/firebase/server-auth.ts:7-37`); orders are read by owner/admin and cannot be client-created or client-updated (`firestore.rules:230-243`).
- Webhook inbox, conflict, effect, recovery and review documents are server-only (`firestore.rules:345-369`). This review did not run Rules emulator tests.
- Provider secrets/configuration are read only by server-side Razorpay configuration modules (`src/lib/payment/razorpay-config.ts`, `src/lib/payment/razorpay-config-core.ts:40-105`). No values were read. Source checks can validate configuration shape/mode logic but cannot establish deployed secret correctness or merchant account identity.
- Webhook HMAC is checked over raw body before event persistence. Normalization limits stored entity fields and hashes refund receipt/order-note metadata (`src/app/api/payment/webhook/route.ts:34-103,137-164`). No raw body/signature is intended as a customer-facing response.
- Firestore transactions protect state changes; outbound provider calls are outside transactions. The refund API call therefore relies on durable attempt state, provider evidence and idempotency/reconciliation rather than transaction rollback.

## Test coverage reviewed (not executed)

The following assertions were inspected in source; these are **coverage references, not test-pass claims**:

| Test file / assertions | What it covers | Gap relevant to this audit |
|---|---|---|
| `src/lib/payment/create-order-route.test.mjs:150-212,214-308` | Persisted amount to paise; concurrent launch authorization; same-receipt retry; dismissal no-release, lost response lock, stale preparing fencing | Does not reproduce provider order successfully created but temporarily absent from receipt lookup. |
| `src/lib/payment/capture-routes.test.mjs:504-608,705-793` | Refresh/dismissal, duplicate and concurrent browser/webhook capture, signature/amount/currency/order/payment mismatch, late failed event does not downgrade capture | Concurrency uses Promise coordination/mocks, not necessarily a deterministic barrier at the Firestore read boundary. |
| `tests/coupon-order-lifecycle.emulator.test.mjs:397-454` | Duplicate checkout and browser-verification/webhook capture race with one resulting capture/reservation consumption | Test was not run; actual environment/emulator availability not verified. |
| `src/lib/payment/refund-lifecycle.test.mjs:333-413` | Processed refund, processed then failed, duplicate processed, concurrent processed/failed, mapping/retry | Does not directly cover failed then processed correction. |
| `tests/prepaid-refund-lifecycle.emulator.test.mjs:376-504` | Cancellation refund, concurrent cancellation attempt, uncertain/idempotent outcome, processed then failed and duplicate/mismatch cases | Does not establish deployed/provider event ordering guarantees; no reverse terminal ordering assertion identified. |
| `src/lib/payment/refund-attempts.test.mjs:235-365` | Valid/invalid refund transitions, terminal conflict, concurrent conflicting terminal transition and transaction rollback | Does not prove customer-facing order state and all financial totals reconcile after failed→processed. |
| `src/lib/payment/razorpay-webhook-inbox.test.mjs:112-174` | Inbox persistence, event ID/payload dedupe and claim lifecycle | Route-level signature and live Razorpay delivery are not proven by inbox-unit tests. |

No test, TypeScript, lint, build, emulator or HTTP check was executed because the requested phase is a source-only audit and forbids test/emulator commands and production calls.

## Findings and remediation priority

1. **Before shared refund-ledger integration:** resolve F-01 and F-02. There must be one authoritative path for all refund submissions and a way to reconcile a verified processed event that contradicts earlier failed evidence without losing provider money movement or rewriting history.
2. **Before customer-facing payment-state sign-off:** fix/decide F-03 and add late-authorization-after-cancellation assertions.
3. **Before relying on provider order recovery:** obtain authoritative Razorpay evidence for order receipt lookup consistency/uniqueness and test the ambiguous-create scenario (F-04).
4. **Before production webhook sign-off:** compare Dashboard event subscriptions and the deployed endpoint/secret/mode with the implementation (F-05). This audit did not access those systems.

## Explicitly unverified

- Whether `https://casaio.in/api/payment/webhook` is reachable in the current production deployment, accepts Razorpay delivery without redirect, or returns successful delivery responses.
- Whether the old Vercel hostname remains active or redirects.
- Production Vercel commit, build/runtime logs, environment variable presence or secret correctness.
- Razorpay merchant/account identity, live/test mode, event subscriptions, webhook delivery history, refund/order idempotency semantics, event ordering or settlement behavior.
- Production Firestore rules/indexes, data shape, customer records, payment records, or actual refund discrepancies.
- Whether all concurrency properties hold under production Firestore contention; source transactions and tests were reviewed, not executed here.

## Read-only boundary and validation

Only source and test files listed in this report were inspected. No tests or emulator commands were run. No provider calls, production reads, deployments, or account-setting changes occurred. `.env.local`, credentials, and `firestore-debug.log` were not accessed. The only intended filesystem change for this task is this report.
