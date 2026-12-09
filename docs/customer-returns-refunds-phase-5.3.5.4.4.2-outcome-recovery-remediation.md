# Razorpay webhook outcomes and recovery

Phase 5.3.5.4.4.2 · Local implementation · 7 December 2026

The previous handler interpreted HTTP responses as financial outcomes. Several successful acknowledgements represented missing associations or contradictory evidence. Recovery also depended on receiving the original signed payload again. In this phase both ingress and independent recovery execute the same reconciliation function against a version 2 immutable receipt. The Firestore inbox parent and completion history record its explicit decision.

## Outcomes and transitions

| State | Meaning and permitted next action |
| --- | --- |
| `pending` | Valid signed receipt persisted. A transaction can claim it. |
| `processing` | One worker owns the generation for ten minutes. Only a current claim can finish. After expiry another worker can reclaim it. |
| `applied` | The existing local domain handler applied the verified event. For a failed refund this means the failure was recorded. It does not denote a payout or refund submission. |
| `duplicate` | The existing business record already reflects equivalent evidence. A second delivery identity can reach this state. A transport duplicate of a completed receipt preserves the original outcome and history. |
| `waiting_for_mapping` | An order, refund ID or attempt mapping is missing. The receipt becomes eligible again after backoff. |
| `conflicting` | Evidence, business state or identity disagrees, or financial application left reconciliation open. Automatic claims stop. An administrator must investigate the payment/refund association and independent evidence. |
| `ignored` | Informational refund or unsupported event. No financial transition. |
| `retryable_failure` | A transient processing failure occurred. The same receipt can be claimed again after backoff. |
| `manual_review` | Invalid payload, insufficient legacy evidence or exhausted retries. No automatic transition to success. |

The normal path is receipt → claim → domain outcome. Only pending, due waiting/retryable, and expired processing rows can be claimed. A signed event-ID collision with a different digest places the original under a conflict hold, invalidates its worker and preserves separate collision evidence including the previous state and generation. A collision after financial application requires review without undoing the posting. The HTTP response describes delivery to the endpoint. For example, missing mapping can yield a 503 on the first attempt and a 200 with `waiting_for_mapping` on a duplicate during backoff.

For a durable refund, matching terminal evidence can be a business duplicate. A signed failure followed by processed evidence, or processed followed by failure, puts the later receipt into conflict and preserves the recorded attempt. A legacy full refund likewise requires matching identity, currency, amount and terminal status before being classified as a duplicate. Duplicate order mappings are treated as conflicts. Existing cancellation, capture and inventory handlers continue to own business transitions.

## Recovery and evidence

A same-origin authenticated admin can invoke `POST /api/admin/refund-webhook-review/recover`. It accepts no event selector, money amount, mode or batch size from the caller. The server selects the configured webhook mode and queries the oldest due rows by its single indexed timestamp field, `testRecoveryAt` or `liveRecoveryAt`. Each invocation selects at most 20 and returns aggregate counts. A mapping commit does not trigger a job. Once backoff elapses, invoking the endpoint processes the stored evidence even if Razorpay sends nothing further.

Receipt, claim, business transition and finish are separate transactions. A fresh receipt is due immediately. Claiming increments the generation and moves its due time to lease expiry. Waiting or transient failure schedules another check after 30 seconds, doubling to a maximum of one hour. After 12 claims, the next eligible claim attempt moves the receipt to manual review, including when all prior workers crashed. Duplicate deliveries during backoff consume no retry budget. Terminal records leave the due queue. The same-mode index must be available in the target Firestore database.

Claims verify the immutable evidence version, event ID, event type, body digest and mode-scoped key. Payment, refund, review and completion transactions check the current worker, generation and lease. If an earlier worker commits the financial transition but loses its response or fails to finish the inbox, the next worker rechecks the business state. The payment account, journal and inbox do not yet share an atomic ledger commit.

The receipt retains the signed-body hash, delivery ID, type, receipt time, normalized provider IDs, amount in minor units, currency, status and applicable speed fields. For an optional refund receipt or order note, it stores only a SHA-256 digest of the exact reference string. Reconciliation compares that digest with the locally stored attempt receipt or order ID. Malformed association values are quarantined. Free-form notes, customer details, raw payloads, signatures, credentials and provider error descriptions are excluded from replay. Access remains server-only, including for browser sessions with an admin role.

## Files changed

- `src/app/api/payment/webhook/route.ts` authenticates and normalizes ingress and returns receipt and processing outcomes.
- `src/lib/payment/razorpay-webhook-inbox.ts` owns versioned evidence, claims, collision holds, due times and bounded retries.
- `src/lib/payment/razorpay-webhook-processing.ts` contains the extracted payment/refund handlers, fenced review writes, typed decisions and recovery batch.
- `src/app/api/admin/refund-webhook-review/recover/route.ts` is the bounded admin entry point.
- `src/lib/payment/refund-attempts.ts` exposes the order's persisted reconciliation flag from the already-applied transaction.
- `src/lib/payment/razorpay-webhook-inbox.test.mjs` and `src/lib/payment/refund-lifecycle.test.mjs` cover retry, conflict, claims, late mapping, authorized recovery, unknown events, malformed associations and repeated business events.
- `tests/prepaid-refund-lifecycle.emulator.test.mjs` exercises two independent workers after late mapping and seeds the current policy acceptance for synthetic test accounts.
- `tests/firestore.rules.test.mjs` extends denial checks to anonymous sessions and additional operations. The Firestore rules required no change.
- This report.

## Validation and limits

| Local check | Result |
| --- | --- |
| Focused inbox, capture routes, refund lifecycle and refund-attempt suites | 116 passed, 0 failed, 0 skipped |
| Prepaid cancellation/refund suite against isolated demo Firestore | 19 passed, 0 failed, 0 skipped. Competing batch invocations resulted in one new claim generation, one applied refund and one stock restoration. |
| Full Firestore Rules suite against isolated demo Firestore | 38 passed, 0 failed, 0 skipped. Anonymous, customer, seller and admin browsers were denied protected inbox operations including reads, queries, writes and deletes. |
| TypeScript, targeted ESLint and scoped whitespace checks | Passed |

Both emulator runs used the cached Firestore emulator, loopback listeners, the demo project and separate temporary configuration/log working directories. The repository's `firestore-debug.log` had SHA-256 `ff85821c95978ea6a0ffcdb877335b08fc22500bfff4f4bf4d46ec0c1e1cee05` before and after testing. The mocked suites needed ordinary Windows account lookup for tsx. The first prepaid emulator run failed authentication because its synthetic users lacked current policy records. The corrected fixture uses the existing authorization checks.

Recovery requires an operator invocation. No scheduler was installed. An operator must separately investigate conflicts and mappings still absent after the retry budget. There is no forced-success or budget-reset endpoint. Version 1 receipts lack the new evidence contract and due fields. Historical terminal receipts are not reinterpreted or backfilled, and old unresolved rows require separate inventory and review. No verified production delivery, previous-secret rotation support, or payment-wide cumulative ledger guarantee is established by these tests.

No provider API calls, real refunds or payments, production changes, deployments, staging or commits occurred. No environment file was edited. The shared refund ledger remains outside this phase.
