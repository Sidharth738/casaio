# Phase 5.3.5.4.3 — Razorpay Webhook Remediation Design

**Prepared:** 2026-12-07  
**Status:** Implementation-ready design proposal only. Not implemented.  
**Evidence boundary:** Source-code facts and earlier project decisions are distinguished from design proposals and unverified production/account facts below.

## 1. Executive summary

Casaio's current `/api/payment/webhook` route verifies an HMAC signature against the raw request body before parsing. It applies refund transitions for `refund.processed` and `refund.failed`, but does not persist `refund.created`, `refund.speed_changed`, or Razorpay's `x-razorpay-event-id`. Current business idempotency is split across a cancellation attempt, order payment fields, and deterministic review documents. It is not a payment-scoped cumulative refund ledger.

Implement a **durable, minimal webhook inbox** and a **single shared refund ledger** as separate authorities with one transaction boundary for each accepted financial event. The webhook first durably records a signature-verified normalized envelope keyed by provider event identity. A trusted worker claims inbox rows with a lease and fencing generation. It applies safe local transitions with Firestore transactions, atomically updating the inbox result, payment ledger, refund operation/allocation state, and append-only financial event. Provider API reads happen outside Firestore transactions; their results are revalidated and fenced when committed. No automatic refund submissions or retries are introduced.

The refund account is keyed by the verified Razorpay capture and serializes all cancellation and return reservations in integer INR paise. Pending, unknown, and conflicted operations continue to reserve capacity. A provider `processed` event commits its amount once. A failed event only releases reserved funds after current provider state and payment-level refund totals prove the refund failed without funds moving. Conflicts freeze further submissions and require audited reconciliation.

**Not ready for implementation until:** unresolved owner/accountant allocation rules are approved or those operation types remain blocked; Razorpay account/method capabilities and retry semantics are confirmed; deployment ownership of the Dashboard URL is checked; and the worker/runtime, indexes, security rules, and cutover are approved. No production URL or account fact is inferred here.

## 2. Current architecture: verified source facts

These findings are from the current repository and the Phase 5.3.5.4.2 audit, not production records:

- [`src/app/api/payment/webhook/route.ts`](../src/app/api/payment/webhook/route.ts#L79) exports `POST`. It loads webhook configuration, reads `request.text()`, verifies HMAC-SHA256 using `x-razorpay-signature` and a timing-safe comparison, then parses JSON. Its refund branch handles only `refund.processed` and `refund.failed`.
- [`src/lib/payment/razorpay-config.ts`](../src/lib/payment/razorpay-config.ts#L28) selects `RAZORPAY_WEBHOOK_SECRET` and `RAZORPAY_WEBHOOK_SECRET_MODE`; secret values were not inspected. The configuration core rejects missing/placeholder secrets and a secret mode inconsistent with Razorpay mode.
- [`src/lib/payment/refund-attempts.ts`](../src/lib/payment/refund-attempts.ts#L39) has one cancellation-specific attempt pointer, `payment.activeRefundAttemptId`. Its succeeded and failed attempt states are terminal. Reservation and transitions use Firestore transactions.
- [`src/lib/orders/cancellation-refund.ts`](../src/lib/orders/cancellation-refund.ts#L51) checks current provider payment/refund state before cancellation submission, persists an uncertain state before outbound submission, freezes body/key, and preserves ambiguity. It is not a shared cancellation/return balance authority.
- Legacy refund events are stored in `refundWebhookReview`. Legacy partial processing may increment `payment.refundedAmountPaise`; durable attempt success does not update that field. `OrderPayment.refundedAmountPaise` is optional in [`src/types/order.ts`](../src/types/order.ts#L150).
- The route does not persist the `x-razorpay-event-id` header. `refund.created` and `refund.speed_changed` reach a generic acknowledgement path without event persistence.
- Admin reconciliation is in `src/app/api/admin/payment-reconciliation/route.ts`; review notes are in `src/app/api/admin/refund-webhook-review/route.ts`. These use server-side admin authorization. A review note is not provider evidence.
- Firestore rules deny client access by default at the catch-all rule in [`firestore.rules`](../firestore.rules#L349). Admin SDK server code bypasses rules, so every server endpoint/worker must enforce its own authentication or trusted workload identity.
- The user supplied Dashboard evidence of an enabled webhook at `https://casaio-sepia.vercel.app/api/payment/webhook`. That evidence was not independently checked. [`next.config.ts`](../next.config.ts#L32) redirects `www.casaio.in` to `https://casaio.in`; no local source establishes the supplied Vercel host's current deployment assignment.

Existing architecture references: [shared refund ledger design](customer-returns-refunds-phase-5.3.5.2-ledger-design.md), [legacy refund inventory](customer-returns-refunds-phase-5.3.5.2.1-legacy-inventory.md), [decision register](customer-returns-refunds-phase-5.3.5.3-decision-resolution.md), [Razorpay capability verification](customer-returns-refunds-phase-5.3.5.4.1-razorpay-verification.md), and [webhook audit](customer-returns-refunds-phase-5.3.5.4.2-webhook-audit.md).

## 3. Proposed architecture

```mermaid
flowchart LR
  R[Razorpay] -->|HTTPS POST, raw body + signature + event ID| W[Next.js webhook ingress]
  W --> V{Verify mode, size, HMAC}
  V -->|invalid| X[Reject; redacted security metric]
  V -->|valid| I[(Webhook inbox: durable receipt)]
  I -->|2xx after durable receipt| R
  I --> Q[Trusted worker / retry scheduler]
  Q --> C[Transactional claim: lease + generation]
  C --> P[Normalize and validate event]
  P -->|ordinary event| T[Firestore transaction]
  P -->|conflict/ambiguous| F[Provider fetch outside transaction]
  F --> T
  T --> L[(Captured payment refund account)]
  T --> O[(Refund operation + unit allocations)]
  T --> J[(Append-only ledger/event journal)]
  T --> I
  T -->|conflict| A[Admin reconciliation queue]
```

**Proposed deployment:** ingress remains a small Next.js route. A durable trusted worker drains inbox events, recovers expired leases, and schedules reconciliations. Select Cloud Tasks with authenticated callbacks, a Firebase-triggered worker, or another durable job mechanism after confirming available project infrastructure. Do not rely on a detached Vercel promise or in-memory queue. A worker endpoint must use workload identity or a strong server-to-server mechanism and must never be publicly callable without authorization.

The inbox is a delivery/work queue and evidence index; the refund account and immutable operations are the financial authority. They must never disagree silently: a committed event transition updates the inbox state and ledger in the same Firestore transaction. External API reads and webhook ingress are outside that transaction.

## 4. Proposed Firestore schemas

Collection names are proposals to align with the existing order-scoped ledger design. New names must be checked against actual document sizes, Firestore limits, indexes, and the approved rules before implementation.

### 4.1 Durable inbox: `razorpayWebhookEvents/{eventKey}`

```ts
type RazorpayWebhookInbox = {
  schemaVersion: 1;
  provider: 'razorpay';
  mode: 'test' | 'live';                 // from validated server configuration
  eventId?: string;                      // x-razorpay-event-id, if present
  identityQuality: 'provider_event_id' | 'payload_fingerprint';
  eventKey: string;                      // deterministic hash; no raw ID in path
  payloadSha256: string;                 // raw body digest; never store raw body
  eventType: string;
  providerCreatedAt?: number;            // informational only; not arrival ordering
  entity: {
    paymentId?: string;
    razorpayOrderId?: string;
    refundId?: string;
    amountPaise?: number;
    currency?: string;
    status?: string;
    speed?: string;
    speedRequested?: string;
    speedProcessed?: string;
  };
  state: 'received' | 'processing' | 'processed' | 'ignored' |
         'retryable_failure' | 'reconciliation_required' | 'security_conflict';
  attempts: number;
  nextAttemptAt?: FirebaseFirestore.Timestamp;
  leaseUntil?: FirebaseFirestore.Timestamp;
  leaseOwner?: string;                   // opaque worker instance identifier
  generation: number;                    // monotonically increasing fencing token
  lastFailureClass?: string;             // allowlisted code; never exception text
  resultCode?: string;                   // allowlisted outcome
  receivedAt: FirebaseFirestore.Timestamp;
  processingStartedAt?: FirebaseFirestore.Timestamp;
  processedAt?: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;
  reviewRequired: boolean;
};
```

**Identity:** when present, `eventKey = SHA-256(mode + NUL + 'razorpay' + NUL + eventId)`. Transactionally create-only. A duplicate ID with the same payload digest returns the prior receipt and does not enqueue duplicate work. The same ID with a different digest creates a separate security-conflict record keyed by both ID and digest, alerts operators, and is never applied as a financial event.

Razorpay documents `x-razorpay-event-id` as a unique event identity. If absent, use a deterministic hash over mode, event type, entity IDs, normalized status/amount/currency, and provider-created time when available; mark `payload_fingerprint` and retain business-level dedupe by refund ID/state. Do not claim this fallback is equivalent to the provider event ID. Missing-ID events should alert operations and may be quarantined by policy if reliable idempotency cannot be established.

Store only allowlisted identifiers and fields needed to process/reconcile. Do not store raw webhook bodies, signatures, customer name/email/phone/address, card/bank/UPI data, or free-form provider notes. The raw body may be hashed in memory and discarded. Add a verified byte-size limit before parsing; reject over-limit payloads without reading arbitrary unbounded content.

### 4.2 Verified capture and refund account

Use the prior ledger proposal's order-scoped authority: `orders/{orderId}/refundLedger/account`.

```ts
type RefundLedgerAccount = {
  schemaVersion: 1;
  orderId: string;
  provider: 'razorpay';
  paymentId: string;
  currency: 'INR';
  capture: {
    capturedAmountPaise: number;          // immutable; verified evidence only
    verifiedAt: FirebaseFirestore.Timestamp;
    evidenceSource: 'verified_payment_fetch' | 'signed_payment_captured_webhook' |
                    'reconciled_provider_fetch';
    evidenceRef: string;
  };
  processedRefundedPaise: number;
  reservedRefundPaise: number;
  availableRefundPaise: number;           // derived cache, revalidated transactionally
  revision: number;
  state: 'clear' | 'reconciliation_required' | 'blocked';
  blockReasons: string[];                 // allowlisted reason codes
  createdAt: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;
};
```

Invariant on every mutation:

```text
available = capturedAmountPaise - processedRefundedPaise - reservedRefundPaise
processedRefundedPaise >= 0
reservedRefundPaise >= 0
processedRefundedPaise + reservedRefundPaise <= capturedAmountPaise
currency == 'INR'
```

The verified capture comes only from current server-side Razorpay payment verification/fetch, signature-verified `payment.captured`, or separately verified reconciliation. A refund webhook cannot create or upgrade capture evidence. If multiple capture payment IDs exist, an account is missing, or capture amount/currency conflicts, block automated reservations.

### 4.3 Refund operation and provider mapping

Extend the legacy collection only by versioned records; never reinterpret v1 attempts:

- `orders/{orderId}/refundOperations/{operationId}` — canonical case/operation state and immutable requested amount.
- `orders/{orderId}/refundAttempts/{attemptId}` — provider request attempt, with a new schema version and a reference to `operationId`; keep current cancellation-only documents intact.
- `razorpayRefundIndex/{providerRefundKey}` — optional exact lookup where `providerRefundKey = SHA-256(mode + NUL + paymentId + NUL + refundId)`, mapping to order, account, and operation. Create atomically when a provider refund ID is verified. Only server code reads/writes it.
- `orders/{orderId}/refundAllocations/{unitKey}` — immutable per-unit allocation from the Phase 5.3.5.2 design. Full cancellation has an explicit full-order basis; return allocations bind to claimed order item/unit and return case.

Operation retains: operation/order/payment IDs, type (`cancellation_full` or `return_partial`), case/return reference, amount in safe integer INR paise, currency, fixed unit allocation IDs, state/version, provider ID/status, request hash/body/key, creator/authorization references, and timestamps. No browser-supplied payment/refund status or financial amount is accepted.

### 4.4 Append-only journals

- `orders/{orderId}/refundLedger/events/{eventKey}` records immutable financial transitions and evidence references: capture verified, reserve, submission started/unknown, provider refund identified, processed, failure verified, release, reconciliation open/resolved, and legacy import.
- `refundWebhookReview` remains the compatibility/review surface for legacy/unmapped events during rollout. New records should reference the inbox event and use a safe reason code. Admin review actions remain append-only; a comment alone cannot alter a balance.
- `orders/{orderId}/refundReconciliationAudit/{actionKey}` records authenticated operator identity, role, action/reason code, evidence refs, prior/resulting revisions, and server timestamp. Do not put sensitive provider payloads or credentials in audit text.

Every financial event key is create-only/deterministic. A ledger event and corresponding account/operation/allocation/inbox updates are committed atomically. Corrections append a new event and update current projections through a versioned transaction; history is not rewritten.

## 5. Inbox state and worker lifecycle

| Inbox state | Meaning | Allowed next action |
|---|---|---|
| `received` | Signature verified and minimal normalized event durably stored. | Worker may claim transactionally. |
| `processing` | Worker owns a short lease and generation token. | Complete with matching fence; extend lease; or allow recovery after lease expiry. |
| `processed` | Event effect or safe no-op was committed with the inbox result. | Duplicate delivery returns existing receipt; no financial replay. |
| `ignored` | Valid subscribed event is intentionally nonfinancial/unsupported and stored for audit. | No financial mutation; add monitoring/policy if event set changes. |
| `retryable_failure` | Transient internal failure before successful completion. | Backoff and reclaim; same event identity. |
| `reconciliation_required` | Valid evidence cannot be safely mapped/applied or conflicts with current facts. | Queue operator/provider reconciliation; do not retry refunds automatically. |
| `security_conflict` | Event ID reused with different signed payload digest, or invariant violation. | Alert, preserve both digests/metadata, no financial update. |

Claim transaction reads inbox, verifies state and lease, sets `processing`, increments `attempts` and `generation`, and stores a new lease owner/expiry. A worker crash is recovered after lease expiry by a new claim with a larger generation. The final processing transaction verifies state, owner, generation, and lease fence before any write. An expired worker cannot commit after a replacement worker claims the event.

Lease duration must exceed the bounded local Firestore transaction time but must not be treated as the provider payment/refund lock. Provider calls occur outside transactions. A provider fetch that outlives the lease cannot commit without a renewed/current fence. Set bounded attempt/backoff and dead-letter/review thresholds; do not discard a verified financial event at retry exhaustion.

## 6. Refund operation states and reservation semantics

Keep inbox delivery state separate from financial operation state.

| Refund operation state | Reserves funds? | Meaning and release rule |
|---|---:|---|
| `draft` | No | No provider request possible; incomplete/policy-blocked proposal only. |
| `reserved` | Yes | Amount and unit allocation fixed transactionally. |
| `submission_pending` | Yes | Submission-start marker exists; provider may have accepted it. |
| `submission_unknown` | Yes | Timeout or ambiguous outcome; retain reservation. Retry only same operation/key/body when provider contract and operator policy permit. |
| `provider_accepted` | Yes | Exact refund ID known, provider says pending. |
| `processed` | Counted as committed | Authoritative processed evidence applied exactly once; move amount from reserved to committed atomically. |
| `failed` | No, after verified release | Release only after current provider refund is confirmed failed and payment-level balance/refund enumeration is consistent. Otherwise remain `reconciliation_required`. |
| `reconciliation_required` | Yes | Missing, contradictory, unknown, or mismatched facts; account blocked from new refund submission until resolution. |

Allowed financial path:

```text
draft -> reserved -> submission_pending
                    |-> submission_unknown
                    |-> provider_accepted -> processed
                    |-> processed
                    |-> reconciliation_required
submission_unknown -> provider_accepted | processed | verified failed | reconciliation_required
provider_accepted -> processed | verified failed | reconciliation_required
reconciliation_required -> provider_accepted | processed | failed | reserved
                         only through audited evidence-backed reconciliation
```

`processed` is never downgraded by a later `created`, `speed_changed`, or `failed` webhook. Conflicting evidence is preserved and opens reconciliation; it does not change committed money or release funds. A failed operation that later conflicts is similarly not silently changed. A verified reconciliation may append a correction transition with operator audit and provider evidence while preserving prior events.

No automatic provider refund retry is part of this design. Provider retry for an existing operation, if eventually approved, must use the exact frozen body and idempotency key. A distinct refund requires new authorization, operation ID, request, and unused capacity after the previous operation is definitively resolved.

## 7. Event lifecycle and transition policy

Provider event timestamps and arrival order are evidence metadata, not an unconditional ordering guarantee. Razorpay documents duplicate delivery and out-of-order webhooks. Never use “last webhook received” to decide financial truth. Match provider IDs and state, preserve each event ID, and reconcile conflicts against the current provider resource.

| Event | Validation and local action | Financial effect |
|---|---|---|
| `refund.created` | Require refund ID, payment ID, positive integer amount, INR, and provider status consistent with the event schema; correlate exact provider refund ID to an operation. Store the event. If it matches a reserved/submitted operation and current status is not terminal, set `provider_accepted` with provider pending status. If not mapped, quarantine and block the account if payment identity is known. | Reservation remains; never mark processed. |
| `refund.processed` | Validate signature, event/status, exact refund ID/payment ID/amount/currency and operation mapping. Confirm it cannot regress a previously processed state. If current operation is failed, ID conflict exists, or amount/balance differs, preserve event and fetch current provider state outside the transaction. | Move exact amount reserved -> committed once; mark allocation(s) processed only if policy-ready. Unknown allocation keeps account under reconciliation and blocks future reservations. |
| `refund.failed` | Validate envelope and exact IDs. If no conflict, do not release solely from an old event snapshot: fetch current refund and payment/refund-list state, then verify the exact refund is failed and aggregate balance excludes it. Commit failed/release transaction only with matching evidence. If processed already, preserve prior processed status and open a conflict case. | Reservation remains until verified no-funds-moved outcome. Then release it once. |
| `refund.speed_changed` | Validate and store speed fields, correlate if possible. Append informational operation event. Unknown mapping goes to review; do not synthesize a refund operation based on receipt/notes. | No change to reserved or committed amounts. |
| `payment.authorized` | Existing capture logic remains authoritative for order status. Store event receipt; do not create capture/refund capacity from authorization. Reconcile if conflicting with existing capture. | No refund-account capture amount. |
| `payment.captured` | Validate exact Razorpay order/payment IDs, captured amount, currency, payment method, and current Casaio order using existing server-side checks. Transactionally persist verified capture evidence and bootstrap the immutable account exactly once. Additional payment IDs or amount mismatch block the account/order and open reconciliation. | Establish the maximum refund cap; no refund is implied. |
| Other subscribed payment/dispute events | Persist minimal verified envelope. Implement only an explicitly reviewed event mapping. Unknown event types are `ignored` or `reconciliation_required` with reason and monitoring; never change order/refund balances by generic fallback. | None unless a separately approved state transition defines it. |

For payment events, coordinate with both browser verification and webhook processing through one idempotent capture repository. If browser verification records the trusted capture first, a duplicate capture webhook finds the same payment ID/amount and is a no-op. If webhook arrives first, browser verification reads the same record. Different IDs or amounts require review, not replacement.

### Unknown refund IDs

Do not correlate from caller-controlled receipt, notes, order ID, or customer data alone. Exact known refund ID + payment ID is preferred. If a valid signed provider refund event references an existing captured payment but no local provider-refund index exists, store it as unmatched and block new reservations for that payment account. A reconciliation worker may fetch that exact refund ID and payment's refund list outside a transaction. Only exact provider evidence can map it. If it is a legitimate out-of-band refund, record an explicitly unallocated external refund operation/event and count it against the captured cap; keep unit/return allocation unresolved and further automated refunds blocked until an authorized accounting decision.

## 8. Transaction boundaries and cumulative balance

### 8.1 Ingress receipt transaction

1. Read raw bytes under a strict size limit; resolve server mode/secret; validate signature before parsing or database writes.
2. Parse a narrow schema; extract allowlisted identifiers and normalized fields; compute raw payload hash; discard raw body.
3. In one Firestore transaction, read event key and create `received` if absent. If key exists with same digest, return duplicate success. If same provider ID/different digest, write conflict evidence and alert, with no financial mutation.
4. Return 2xx only after the receipt/conflict is durably recorded. If Firestore is unavailable before that commit, return 5xx so Razorpay may redeliver.

Ingress should not wait on an external provider API or perform long refund reconciliation. A receipt is not a financial success indication; monitoring and customer/order state remain based on the ledger.

### 8.2 Reservation transaction

All cancellation and partial-return reservations share `orders/{orderId}/refundLedger/account` as the transaction contention point:

1. Read order, verified capture account, return claims/allocation records when relevant, operation/idempotency record, current cancellation/return state, and reconciliation flags before writes.
2. Enforce active order/payment identity, current server-authorized business decision, INR integer paise, policy-ready allocation, unique unit claims, and `candidate <= captured - committed - reserved`.
3. Reject if account is blocked or any unknown/reconciliation-required external refund exists.
4. Create immutable operation/reservation and allocations; increment `reservedRefundPaise`, revision, and journal `reservation_created` atomically.

### 8.3 Submission and reconciliation boundary

Commit `submission_pending` and immutable request/body hash/key before calling Razorpay. Make one outbound operation outside the transaction. Persist the exact response via a transaction. On network timeout, malformed response, or process loss, set/retain `submission_unknown` and reservation. No replacement operation or automatic new key.

Provider fetches for `refund.failed`, terminal conflicts, or unknown mapping run outside Firestore transactions. Final transaction rereads account/operation/inbox and validates revision, provider IDs, current claim generation, evidence amount/currency/status, cumulative `amount_refunded`, and operation identity. If any facts changed, retry reconciliation, not the refund request.

### 8.4 Apply event transaction

In one transaction, read inbox + fence, payment capture/account, operation/provider index, affected allocation/return claim, and deterministic journal IDs. Validate all reads before writing. Then write the normalized transition, aggregate counters, allocation/return state, order compatibility projections, immutable event journal, and inbox final outcome. Same event/refund transition already applied returns an idempotent result without incrementing money again.

Firestore transaction callbacks may be retried; they must contain no provider calls, random externally visible effects, or non-idempotent logging. Generate stable IDs before the transaction or derive them deterministically.

## 9. Shared ledger and compatibility with current records

### Cancellation and return flows

- Adapt `reserveCancellationRefundAttempt()` to reserve a full cancellation amount from the same captured-payment account used by return refunds. Do not retain an alternate path that can submit a refund outside the common cap.
- Return refund operation is linked to approved return case and exact `orderItemId`/`unitIndex` allocations. Unit allocation must be unique and consumed atomically when provider refund is processed.
- Current owner-confirmed decisions remain distinct from accounting approval: defect/damage/wrong-product outbound shipping refund rule; reverse shipping payer choices; individual unit returns; proportional order discounts with deterministic paise rounding; net paid product amount; inventory disposition decided by admin; reverse cost disclosed and verified; receipt before refund by default with audited exception. Do not invent missing amount allocations.
- **Accountant approval remains required** for GST/credit notes, tax treatment for partial refunds, supplier commission adjustments, and accounting treatment. Shipping-cost allocation/reconciliation details and unresolved policy cases remain blocked until approved.

### Compatibility fields

- `activeRefundAttemptId` remains a temporary compatibility pointer to the one legacy cancellation attempt during migration. It is not the ledger authority and cannot gate partial refund concurrency.
- `razorpayRefundId` remains a legacy single-refund projection. New multi-refund operations use provider refund index and per-operation IDs; do not overwrite the legacy field with arbitrary “latest refund.”
- `refundedAmountPaise` becomes a derived compatibility projection equal to ledger `processedRefundedPaise`, written in the same ledger transaction. During transition, compare old value and ledger sum; any mismatch blocks automation. Never initialize a ledger balance by trusting this field alone.
- `refundWebhookReview` and `refundWebhookReviewActions` remain intact. Reconcile each review record to a provider refund/event and operation. Admin notes are not evidence and do not change balances.
- Preserve v1 `refundAttempts`, order snapshots, COD records, and all historical values. Do not convert legacy states in place or apply defaults to missing captured amounts.

## 10. Failure and recovery matrix

| Failure/scenario | Required behavior | Recovery |
|---|---|---|
| Invalid signature or secret/mode mismatch | No inbox event or financial write. Return 4xx for invalid signature; 5xx for missing server configuration. Redacted security metric only. | Check mode/secret deployment configuration via authorized operator. Do not log secret/signature/body. Razorpay delivery retry depends on its response/retry policy. |
| Duplicate event, same ID and payload hash | Return 2xx after confirming durable receipt; no second work item or balance mutation. | Existing inbox result is authoritative. |
| Same event ID, different signed payload | Quarantine conflict, no financial mutation, mark account blocked only if safe payment mapping exists, alert. | Compare delivery/provider logs and fetch current provider entities; audited resolution. |
| Firestore fails before receipt commit | Return 5xx; no success acknowledgement. | Provider redelivery; if beyond provider retry window, use dashboard event replay/support and internal monitoring. |
| Worker crashes after claim | Lease expires; next worker claims with incremented generation. | Reprocess normalized event; final transaction enforces event/refund idempotency. |
| Firestore fails while applying financial effect | Inbox remains processing/retryable; ledger/event transaction is all-or-nothing. | Worker retry with same event key/fence; never submit a new refund. |
| Unknown refund ID, known payment | Persist event, mark account reconciliation-required/blocked; no unit attribution guessed. | Fetch exact refund and full payment refund list; map only using verified IDs and approved evidence. |
| Unknown payment ID or order | Persist unmatched event; no capture/account creation and no refund balance mutation. | Provider reconciliation/manual investigation; keep out of customer account. |
| Provider timeout with unknown submission | Preserve operation reservation and immutable request/key. | Fetch payment/refund list and match exact request; only retry same key/body if official contract and account confirmation permit. No automatic retry. |
| Refund remains pending | Keep reserved; no new refund against same funds. | Scheduled provider fetch/review using bounded backoff; customer messaging remains processing, not refunded. |
| Conflicting/out-of-order event | Persist both event identities; do not downgrade processed state or release funds; block account if financial uncertainty exists. | Fetch current refund and payment totals; admin reconciliation records evidence and resolution. |
| Verified failed refund | Release reservation only after exact current failed state and no movement in payment-level cumulative refund balance are verified. | Transaction writes failed state, release event, and balance decrement exactly once. Later conflicting evidence reopens review; never erase history. |
| Processed provider refund but local transaction fails | Inbox/operation remains recoverable and funds reserved or unknown locally. | Redelivery/worker retry or admin provider reconciliation applies once; do not issue another refund. |
| Legacy balance or provider total discrepancy | Block account; do not calculate available amount from order total alone. | Evidence-backed legacy reconciliation and explicit migration approval. |

Razorpay's official docs describe retries after delivery failures, but actual Dashboard retry history and replay availability for Casaio must be verified manually. Do not depend on a provider retry window as the sole event archive.

## 11. Security and operational controls

### Webhook ingress

- Use only server-side `RAZORPAY_WEBHOOK_SECRET` and mode-specific configuration. Do not reuse Razorpay API key secret. Maintain documented secret rotation overlap for old deliveries; never expose secrets in logs, tests, client bundles, or documents.
- Verify the exact raw request bytes with HMAC-SHA256 and constant-time comparison before parsing or accepting event data. Validate content type, maximum body size, JSON shape, event ID format/length, enum values, IDs, positive safe integer paise, and currency.
- Keep route public to Razorpay but authenticate every mutation by valid signature. Apply edge abuse controls carefully: do not rate-limit valid Razorpay traffic below expected burst; invalid unauthenticated traffic can be filtered with high thresholds/WAF. IP allowlisting is defense-in-depth only if current official IP ranges and Vercel support are verified.
- Never log raw bodies, HMAC signatures, secrets, notes, PII, or full payment identifiers. Use a correlation ID and masked/hash references plus allowlisted failure classes.

### Firestore and admin controls

- Explicitly deny all browser read/write access to inbox, capture accounts, refund operations, indexes, allocations, journals, and reconciliation documents. Emulator tests must prove denial, in addition to the existing catch-all denial.
- Admin SDK bypasses rules. Customer/admin routes must use existing `requireServerRole` or customer ownership checks; workers must require workload identity, never browser cookies alone.
- Separate roles: webhook worker can process provider events; finance/admin can authorize/reconcile; ordinary admins may view only permitted projections. Supplier/customer roles cannot read internal financial records.
- Append-only operator audit stores actor UID/role, reason code, evidence references, action ID, before/after revision, and server timestamp. Reconciliation resolution requires optimistic version checks and independent review for high-value/ambiguous cases.
- Reconciliation screens return masked identifiers and safe diagnostics only. No action endpoint may accept client-selected provider status, balance, event payload, or timestamp.

### Rate, retention, and monitoring

- Enforce ingress body-size and request-concurrency limits. Preserve enough capacity for Razorpay retries; monitor signature failures, 5xx, inbox backlog age, expired leases, event ID collisions, unknown IDs, account blocks, and reconciliation age.
- Alert on endpoint non-2xx/delivery retries, disabled webhook, stale backlog, repeated generation/lease recovery, unmatched refunds, and provider/local aggregate mismatch.
- Define retention with accountant/privacy counsel. Do not TTL financial ledger evidence or unresolved inbox items. Raw bodies should not be stored. If resolved nonfinancial inbox metadata is later compacted, keep the provider event ID/hash, outcome, ledger evidence link, and audit record for the approved retention period.
- Add Firestore composite indexes only for actual worker queries (for example state + nextAttemptAt and state + leaseUntil). Deploy indexes/rules before worker rollout; no index/rule changes are part of this design-only phase.

## 12. Production URL decision procedure

No production request or dashboard access was made. The supplied endpoint may remain valid if Vercel still assigns that host to the production project/deployment; the code alone cannot establish this.

1. In Vercel Dashboard, confirm the Casaio project, production branch/environment, current production deployment, and whether `casaio-sepia.vercel.app` is an active project alias or a deployment-specific preview URL.
2. Confirm the app's deployment protection, domain routing, redirects, and middleware for `POST /api/payment/webhook`. Confirm whether the old host receives the request directly or redirects and whether method/body/signature headers are preserved.
3. Confirm `https://casaio.in/api/payment/webhook` is assigned to the same production application and that its production server environment has the matching Razorpay webhook secret/mode. Do not disclose secret values during verification.
4. Review Razorpay Dashboard webhook delivery logs for recent 2xx/failed deliveries and event subscriptions. Do not send a synthetic or live webhook as part of this design phase.
5. Decide with the owner/operator whether to retain the Vercel host or move to the canonical domain. If moving, change the Razorpay URL only in a separately approved operational task, verify endpoint deployment and secret availability first, and monitor deliveries. Consider a bounded transition period only if both endpoints safely dedupe the same provider event IDs.
6. Document who owns endpoint/secret rotation and alert response. The intended canonical site URL does not by itself prove the webhook must use the apex domain.

## 13. Migration and rollout phases

### Phase A — decisions and operational evidence

Resolve owner/accountant and Razorpay Dashboard/Support questions. Verify Vercel host assignment and endpoint logs. Approve worker topology, event schema, indexes/rules, retention, secret rotation, alert ownership, and manual runbook. No financial code rollout yet.

### Phase B — inbox foundation (financial processing disabled)

Add schema validation, raw-body size bound, HMAC tests, create-only inbox, provider event ID dedupe, duplicate-payload conflict detection, server-only rules/indexes, worker identity, lease/fencing, redacted monitoring, and dead-letter/review operations. Initially store and safely classify events without changing payment/refund financial state. Compare observed event patterns against Dashboard subscriptions in test mode.

### Phase C — event processing shadow mode

Normalize refund/payment events, correlate against local v1 records, and write proposed mapping/reconciliation results without changing financial status/balances. Measure unknown IDs, event ordering, missing event IDs, duplicate behavior, account/mode handling, and Firestore transaction load. No refund submissions.

### Phase D — capture account and shared ledger disabled

Implement verified capture record, payment-level refund account, immutable allocations/operations, paise invariants, transaction tests, explicit reconciliation blocks, admin audit, and client-deny rules. Add no production writes until test/emulator validation and deployment review.

### Phase E — evidence-backed legacy census/backfill

Perform a separately authorized read-only inventory and dry run. Reconcile each capture and every refund ID/provider status/payment aggregate. Import only exact verified facts. Do not infer historical captures or refunds from `pricing.totalAmount`, `refundedAmountPaise`, cancellation state, customer messages, or review notes alone. Preserve all v1 documents and mark ambiguous records blocked/manual-only. Require signed-off per-record counts/checksums before writes.

### Phase F — cancellation adapter cutover

Pause or gate refund submissions during cutover. Route full cancellation reserve/submit/reconcile through the shared account. Verify legacy active attempts and all unmatched events before enabling. Keep compatibility fields as projections written atomically. Do not retain the old path as a second authority.

### Phase G — partial returns and controlled rollout

Only after tax/allocation decisions and account capability are confirmed, permit unit-linked return allocations. Start with non-production tests and a small monitored rollout. No automatic retries, supplier settlements, bank transfers, or reverse logistics are introduced by this design.

## 14. Required test strategy

### Ingress and inbox

- Valid raw-body signature accepted; parsed/re-serialized body rejected; malformed, missing, wrong-mode, placeholder secret and invalid signature rejected without inbox write.
- Event ID unique key is deterministic and mode-scoped; same ID/same digest is idempotent; same ID/different digest quarantines without financial effects; missing ID fallback is marked lower-confidence.
- Payload-size and schema validation; no PII/raw body persisted; unrecognized events safely recorded/ignored.
- Firestore unavailable before receipt returns retryable 5xx; durable receipt followed by worker failure returns an accepted receipt and is recovered by worker.

### Concurrency/fencing

- Concurrent duplicate event delivery creates one inbox identity and one ledger transition.
- Two workers race to claim; one current generation can finalize; stale generation cannot write after reclaim.
- Crash after claim, after provider fetch, before final transaction, and Firestore transaction retry all recover without duplicate financial changes.
- Event receipt, operation transition, account aggregate, allocation, journal, and inbox completion are atomic.

### Event matrix

- Each of the four refund events validates event/status/IDs/amount/currency. `created` and `speed_changed` never commit funds; `processed` commits once; `failed` remains reserved until confirmed no-funds-moved state.
- Duplicate, delayed, out-of-order, same-ID-different-body, processed-then-failed, failed-then-processed, and provider-corrected terminal evidence cases preserve monotonicity and open reconciliation when uncertain.
- Unknown refund, unknown payment, duplicate refund ID, payment-to-order ambiguity, wrong amount/currency, stale event after final state, and provider list pagination failure.
- Payment captured webhook concurrent with browser verification; duplicate same capture; second payment ID; amount/currency mismatch; refund webhook before capture account exists.

### Ledger/legacy/security

- Concurrent cancellation versus return reservations serialize; committed plus reserved never exceeds verified capture; same unit cannot be allocated twice; no amount floats.
- Provider processed event plus Firestore failure is applied once after retry; unknown provider outcomes retain reservation; only audited verified failure releases.
- Legacy v1 records are preserved; missing/corrupt evidence blocks backfill; migration dry-run has no writes and repeated approved import is idempotent.
- Firestore emulator tests deny browser access; route tests enforce customer/admin ownership and worker identity; no supplier/customer can modify financial state.
- Integration tests use mocked Razorpay responses and deterministic Firestore emulator fixtures; no live payments/refunds. Provider response shapes should be fixtures from official docs/account-approved test artifacts with secrets and PII removed.

## 15. Open decisions and external evidence

### Owner/accountant decisions (preserve current decision register)

- Confirmed owner choices in the register remain confirmed: outbound shipping refund treatment for specified reasons; reverse-shipping payer by reason; physical inspection for specified return classes; individual-unit return; proportional discount allocation with deterministic paise rounding; product refund based on net amount paid after coupon allocation; admin-controlled inventory disposition; disclosure/verification before customer-paid reverse charge; return receipt before refund by default with evidence-based admin exception.
- These choices do not authorize implementation of amounts where source snapshots, actual parcel cost, or policy version is missing.
- **Requires qualified accountant approval:** GST and credit-note treatment, tax allocation on partial refunds, supplier commission reversal/accounting, and reconciliation/accounting treatment. Do not claim original tax-inclusive treatment is an approved rule.
- **Still unresolved per the decision register:** exact discount rounding edge rules/adjustments, shipping estimate-versus-actual allocation fallback and variance, post-dispatch cancellations, detailed inspection outcomes/appeals, evidence rules for exceptions, and any reasons not expressly decided. Keep affected calculations blocked.

### Razorpay account/support verification

Public docs describe refund statuses/events, partial refund APIs, fetch/list operations and an idempotent normal-refund request contract. They do not prove Casaio's merchant account, enabled sub-methods, limits, or the behavior of every payment method.

Obtain account-specific written confirmation for: partial and multiple refunds by each enabled payment sub-method; cumulative/parallel refund limits; `X-Refund-Idempotency` scope/retention, same-key/same-body retry and 409 behavior; whether a `failed` status is final and whether corrections can occur; event header/payload guarantees and delivery retries/replay; provider refund-list completeness and `amount_refunded` semantics; and any account, balance, age, dispute, or webhook restrictions. Do not enable partial-return refunds while these are unknown.

### Production operations

Verify Vercel alias/project/deployment, webhook URL/mode/event subscriptions, production secret configuration, recent delivery status, HTTP timeout/retry history, and who handles alerts. These facts require authorized manual dashboard/log access and were not checked in this design task.

## 16. Critical implementation risks and recommended next phase

1. **Do not cut over only the webhook route.** Refund operations must move under the shared account/cap first or webhook event processing could produce ledger projections that disagree with existing cancellation writes.
2. **Do not treat receipt as processing.** Return 2xx only after inbox persistence; track the event until transactionally processed or surfaced for reconciliation.
3. **Do not release on event arrival order, timeout, or a `failed` snapshot alone.** Keep amount reserved until authoritative current provider evidence verifies no funds moved.
4. **Do not let a provider event create financial authorization.** A signed event proves source authenticity; it does not prove local operation allocation/policy approval.
5. **Do not backfill from order totals or optional aggregate fields.** Legacy records require complete provider reconciliation and preserve ambiguous cases as blocked.
6. **Do not rely on one legacy `activeRefundAttemptId` or `razorpayRefundId` for multiple operations.** Maintain backward-compatible projections only.
7. **Do not assume Vercel alias or canonical URL behavior.** Verify dashboard routing without production requests before changing the Razorpay webhook URL.

**Recommended next phase:** approve the event inbox schema, worker topology, and operational URL-verification checklist, then implement Phase B (inbox foundation only, financial processing disabled) with route-level, Firestore transaction, security-rule emulator, and worker-fencing tests. Keep refund ledger/cancellation cutover disabled until external and accounting blockers are resolved.

## 17. Scope statement

This document is a design proposal based on repository source and prior project documents. It does not assert production endpoint availability, Razorpay account capabilities, current provider event payloads for Casaio, customer refund history, or tax/accounting correctness. No application code, tests, dependencies, Firestore rules/indexes, environment files, production data/settings, Razorpay configuration, or `firestore-debug.log` was changed. No provider APIs were called, no refunds were issued/retried, and no deployment, staging, migration, or commit occurred. The only created file is this design document.
