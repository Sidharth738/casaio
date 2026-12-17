# Phase 5.3.5.4.3 — Production Razorpay Webhook Verification

**Date:** 2026-12-07  
**Scope:** Read-only source/config review plus attempted safe public GET checks. No webhook POST, provider API request, Dashboard/Vercel login, production record access, or configuration change was performed.

## Executive result

**Overall: NOT VERIFIED for production delivery.** The local implementation has a POST route and source-level raw-body HMAC verification. The owner reports that the Razorpay Dashboard URL was changed to `https://casaio.in/api/payment/webhook`, the webhook is enabled, retains its existing secret, and has 19 active events. This report did not independently access the Dashboard or Vercel.

Safe GET checks for `https://casaio.in/` and the webhook path were attempted without following redirects or printing response bodies. The environment could not connect to `casaio.in:443`; the HTTP result was `000`. This is an execution-environment network limitation, **not evidence that production is unreachable**. No webhook POST was sent, so endpoint POST acceptance, signature compatibility, live HTTP status, and successful delivery remain unverified.

**Refund-ledger readiness:** not ready for production cutover or enabling refund-ledger operations. Non-production implementation can proceed behind disabled provider operations, but production integration should wait for manual URL/deployment/secret verification and the ledger/account-policy blockers recorded below.

## 1. Dashboard evidence supplied by owner

The owner reports:

- Configured endpoint: `https://casaio.in/api/payment/webhook`
- Webhook enabled.
- Existing secret retained.
- 19 active subscribed events.

The actual event names among the 19, webhook mode, Dashboard delivery logs, and secret-to-deployment match were not independently checked. The prior supplied list included payment/dispute events and the four refund events; that list is not treated here as confirmation of the current 19-event selection.

## 2. Endpoint and deployment verification

| Check | Result | Evidence / limitation |
|---|---|---|
| App Router endpoint exists | **PASS — source** | `src/app/api/payment/webhook/route.ts` exports `POST` at line 79. No GET handler is exported. |
| Route accepts POST in application code | **PASS — source only** | A Next.js `POST(request: NextRequest)` handler is present. No production POST was sent, so runtime acceptance is not verified. |
| Public reachability of canonical domain | **NOT VERIFIED** | Safe GET attempts to the home page and webhook path failed to connect from this environment (`curl` status `000`, connection failure to port 443). Cannot conclude whether the production host itself is available. |
| Deployment/domain mapping | **NOT VERIFIED** | No Vercel Dashboard, deployment logs, project configuration, or domain assignment was accessible. No `vercel.json` mapping was found in the repository. |
| Local redirect configuration | **PASS — source** | `next.config.ts` redirects requests whose host is `www.casaio.in` to `https://casaio.in/:path*`. The webhook URL uses the apex domain and therefore does not require that host redirect. Vercel’s effective deployed routing remains unverified. |
| Runtime/build logs | **NOT VERIFIED** | No Vercel logs or production runtime logs were accessed. |

The source shows a route; it does not establish that the current production deployment serves it, that deployment protection permits Razorpay server-to-server requests, or that the canonical domain points to the expected deployment.

## 3. Signature and secret configuration

### Source findings

- `POST` obtains webhook configuration via `getRazorpayWebhookConfiguration()` (`src/app/api/payment/webhook/route.ts:79-88`). Missing or invalid configuration returns HTTP 503.
- It reads the request using `request.text()` (`route.ts:90`), reads `x-razorpay-signature` (`route.ts:91`), computes HMAC-SHA256 over the raw body, and compares the expected and supplied bytes using `timingSafeEqual` (`route.ts:92-97`). JSON parsing happens after that check (`route.ts:102` onward).
- Configuration code reads the server-side variable names `RAZORPAY_WEBHOOK_SECRET` and `RAZORPAY_WEBHOOK_SECRET_MODE` (`src/lib/payment/razorpay-config.ts:19-20`). The configuration core requires a non-placeholder secret and requires its mode to match the Razorpay configuration mode (`src/lib/payment/razorpay-config-core.ts:90-104`). No secret values were read or printed.

**Signature verification: PASS — source.**

**Production secret match: NOT VERIFIED.** The owner reports that the Dashboard retained its secret, but no authorized Vercel environment inspection or signed test delivery was available. The repository and local `.env.example` cannot prove the production environment has the matching secret and mode. `.env.local` was not inspected or changed.

## 4. Event handling matrix

The classifications below describe source behavior. They do not establish successful production delivery.

| Event | Source behavior | Classification |
|---|---|---|
| `payment.captured` | Explicit branch at `route.ts:513`. Requires payload payment status `captured`; maps by Razorpay order ID; transaction validates order/payment association, integer amount in INR against order total, and updates captured state idempotently. Additional capture IDs or mismatches are marked for reconciliation or return conflict. | **PASS — source-level financial checks.** Runtime and production secret match unverified. |
| `payment.failed` | Explicit branch at `route.ts:432-440`. Requires status `failed`, maps to Casaio order, and records last failure details. Does not by itself mark the whole order permanently failed, allowing later authorization/capture reconciliation. Amount/currency are not used in this failure-only update. | **PASS WITH LIMITATION — source.** Only failure observation is persisted; not proof the whole payment lifecycle is terminal. |
| `refund.created` | No explicit handler. It reaches the generic payment parser; absent payment entity leads to HTTP 200 acknowledgement at `route.ts:418-419`. It is not saved to `refundWebhookReview`. | **FAIL — not durably handled.** No refund completion is inferred. |
| `refund.processed` | Explicit branch at `route.ts:109-190`. Requires exact event/status, payment and refund IDs; matches order; durable attempt path validates the saved refund ID, integer amount, INR, and transaction state. Legacy path only automatically finalizes a valid full-order INR refund; partial or ambiguous records go to review/reconciliation. | **PASS WITH LIMITATIONS — source.** Not a shared ledger; durable attempt success does not update `refundedAmountPaise`. Production delivery unverified. |
| `refund.failed` | Explicit branch alongside processed at `route.ts:109-190`. Validates event/status and maps to an attempt or legacy order. A terminal failure is recorded for matching evidence; legacy processed state is not downgraded by a late failure. Conflicting terminal durable-attempt events are acknowledged without changing the terminal state. | **PASS WITH LIMITATIONS — source.** Account-specific correction semantics and provider current state are unverified; conflict reconciliation is incomplete. |
| `refund.speed_changed` | No explicit handler. It reaches the generic acknowledgement path and returns HTTP 200 without persistence or financial state change. | **FAIL — not durably handled.** Correctly does not imply a refund is processed, but speed evidence is lost locally. |

### HTTP response behavior in source

- `503`: webhook configuration unavailable/invalid; selected refund registration or attempt states requiring retry; other explicit retryable conditions.
- `400`: invalid HMAC or event/status/evidence shape errors.
- `409`: specific amount, currency, provider mapping, or state conflicts.
- `500`: processing exceptions or certain post-refund inventory/reconciliation failures.
- `200` (default success): handled events, unknown payment events, unmatched events after durable review, and unhandled refund event types including `refund.created` and `refund.speed_changed`.

The actual deployed response codes and Razorpay delivery outcomes were not observed.

## 5. Duplicate and out-of-order event handling

- **Provider event ID: FAIL — not persisted.** Search of `src/app/api/payment/webhook/route.ts` found no use of `x-razorpay-event-id`.
- **Business-level duplicate protection: PASS WITH LIMITATIONS.** Durable cancellation-attempt transitions use Firestore transactions and same-state events are idempotent. Legacy review records use a deterministic hash of event type, payment/refund IDs, amount, currency, and status. This does not provide a durable inbox keyed by the provider event ID.
- **Out-of-order handling: PASS WITH LIMITATIONS.** Legacy path avoids downgrading a refunded order when a failure event arrives later. Durable attempts make `succeeded` and `failed` terminal; a contradictory opposite terminal event is acknowledged without applying it, but is not consistently converted into a reconciliation case. The result may preserve existing state while failing to retain the conflicting event.
- **`refund.created`/`refund.speed_changed` duplicates:** no event record exists, so no application-level event ID dedupe or audit trail exists for them.
- Existing route/lifecycle test files include duplicate, contradictory, mismatched, invalid-signature, and legacy refund scenarios (`src/lib/payment/refund-lifecycle.test.mjs`; `tests/prepaid-refund-lifecycle.emulator.test.mjs`). Tests were inspected as repository evidence only; they were not run in this verification.

## 6. Remaining production and financial risks

1. **Endpoint/deployment still unverified.** The owner-reported Dashboard URL was not independently tied to the active production Vercel deployment. Safe GET checks could not connect from this environment.
2. **Production secret/mode alignment unverified.** Source validates mode consistency, but production environment values were not accessible. A secret mismatch yields 400 signature failures; missing/incorrect mode configuration can yield 503.
3. **No successful delivery evidence.** No Razorpay delivery log, Vercel runtime log, or acknowledged signed event was inspected. Do not treat the Dashboard “Enabled” status as proof of successful delivery.
4. **Refund event coverage incomplete.** `refund.created` and `refund.speed_changed` are acknowledged but not persisted, despite owner-reported subscription.
5. **No durable provider event inbox.** Business-level state idempotency exists for some refund paths, but there is no provider-event-ID receipt, processing state, or worker recovery mechanism.
6. **No shared cumulative refund ledger.** Legacy and durable cancellation records differ; `refundedAmountPaise` is optional and not updated on durable cancellation success. Partial returns, multiple refunds, and legacy migration remain unsafe to enable without the shared ledger and evidence-backed reconciliation.
7. **Conflicting terminal events are not uniformly surfaced for review.** A durable attempt may retain terminal state and acknowledge the contradictory event without creating a durable conflict record.

## 7. Classifications and readiness

- Endpoint route and POST handler in repository: **PASS — source only**.
- Raw-body HMAC implementation: **PASS — source**.
- Payment capture and failure branches: **PASS WITH LIMITATIONS — source**.
- `refund.processed`/`refund.failed` cancellation reconciliation: **PASS WITH LIMITATIONS — source**.
- `refund.created`/`refund.speed_changed` durable handling: **FAIL — source gap**.
- Razorpay event-ID persistence: **FAIL — source gap**.
- Canonical production domain and active deployment assignment: **NOT VERIFIED**.
- Public reachability: **NOT VERIFIED** (the verification environment could not connect; this is not a production outage finding).
- Production webhook-secret equality and mode: **NOT VERIFIED**.
- Successful production webhook delivery: **NOT VERIFIED**.
- Production refund-ledger readiness: **NOT READY**.

**Recommendation:** do not enable refund-ledger financial operations or cut over cancellation/return refund processing in production based on this evidence. A non-production implementation can proceed with refund submission disabled. Before production rollout, manually confirm Vercel domain/deployment and protection, verify the production secret/mode without disclosing values, inspect Razorpay delivery logs, and implement/test durable event inbox plus shared-ledger reconciliation. Keep provider operations disabled until these checks and the existing accountant/provider policy blockers are resolved.

## 8. Actions not performed

No webhook POST or fabricated event was sent. No payment/refund was initiated. No Razorpay or Vercel settings, production Firebase records, environment files, or logs were accessed. No code, tests, rules, dependencies, or deployment configuration were changed. `firestore-debug.log` was preserved. The only file created is this verification report.
