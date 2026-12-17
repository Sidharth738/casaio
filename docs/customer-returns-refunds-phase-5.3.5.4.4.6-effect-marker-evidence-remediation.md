# Phase 5.3.5.4.4.6 — Effect-Marker Identity and Financial Evidence Remediation

**Status:** Implemented locally; production and deployed behavior are not verified.
**Boundary:** No shared refund ledger, provider operation, production data access, migration, or deployment was performed.

## Summary

Claim and finish now validate the deterministic effect marker against both the signed normalized receipt evidence and the parent inbox record. Markers must have complete provider/event/expected-entity identity and the current fencing generation. Mismatches move the inbox event to `conflicting`/`unresolved`; the mismatched effect marker is preserved unchanged for review.

The effect marker no longer uses `reconciled` as a financial-sounding terminal status. It uses `prepared` and `finalized`, with an explicit `outcomeClass` and optional validated `financialEvidence`. A finalized marker is processing/reconciliation evidence only; no ledger is implemented and a marker alone is not a financial journal entry.

Recovery now distinguishes completed, skipped, busy, waiting, conflicting and failed receipt outcomes. A busy lease is not counted as a failure. Per-receipt results are preserved, interrupted completion counts are recomputed from persisted results when possible, and active admins can page through bounded result projections in the admin inbox.

## Effect identity validation

`claimRazorpayWebhookInboxEvent` and `finishRazorpayWebhookInboxEvent` in `src/lib/payment/razorpay-webhook-inbox.ts` apply these checks transactionally:

- The inbox parent and immutable receipt have schema version 2, Razorpay provider identity, valid event ID/type, matching payload digest, matching mode where present, matching entity IDs, and matching normalized payload. The event document key is recomputed from mode and event ID.
- The expected effect key is deterministically derived from the persisted receipt event key. The effect kind is derived from the persisted event type.
- The marker must match schema version, provider, event key, event ID, mode, event type, effect kind, deterministic idempotency key, and nullable payment, Razorpay order, and refund IDs.
- The marker's `generation` must match the parent generation before a reclaim and the current claim generation at finish. The parent’s embedded effect identity and generation must match as well.
- A marker must be `prepared` to be claimed or finalized. Missing, incomplete, malformed, stale-generation, or mismatched markers are rejected.
- For new receipts, the immutable evidence also records mode. Older v2 receipts whose evidence has no mode remain compatible only when the parent mode and deterministic event key agree.

Conflict handling clears the active lease, marks the parent `conflicting` and `reviewRequired`, appends a reason-coded history item, and does not rewrite the mismatched effect marker. Admin review notes remain append-only and cannot force an event to financial success.

## Explicit outcome and financial evidence model

Effect records now use `status: prepared | finalized` plus these classifications:

| `outcomeClass` | Definition and evidence required |
|---|---|
| `financial_effect_applied` | Only `payment.captured` or `refund.processed` handler transitions. Requires a successful fenced handler transaction and evidence tied to the signed receipt: Casaio order ID, provider payment/order/refund identifiers as applicable, integer paise amount, INR currency, event status, and `handler_transaction_applied` verification. Finalization cross-checks the evidence identifiers, amount, currency and status against the immutable normalized event. |
| `duplicate_verified` | Only a captured payment or processed refund whose existing persisted domain record independently matched the provider event, amount, currency and identifiers in the handler's transaction. Stores the same evidence shape with `handler_verified_duplicate`. This means an existing effect was verified; it is not a new posting. |
| `non_financial` | Informational `ignored` events and accepted non-monetary domain outcomes, including payment authorization/failure and refund failure. No financial evidence is attached. This class cannot establish a captured payment or completed refund. |
| `unresolved` | Waiting for mapping, retryable/failed processing, conflicting evidence, or manual review. No financial evidence is accepted as a completed posting. |

If a captured-payment or processed-refund outcome is `applied`/`duplicate` without matching financial evidence, or if any outcome supplies inappropriate evidence, finish fails closed and puts the event into conflict. An ignored event is finalized as `non_financial` with `financialEvidence: null`.

This classification does not implement refund reservations, a captured-payment balance, cumulative refunded amount, refund allocation, or an append-only financial journal. The future ledger must independently enforce those controls and must not post from `status: finalized`, `state: applied`, or a duplicate outcome alone.

## Recovery audit and operator results

`recoverWebhookBatch` in `src/lib/payment/razorpay-webhook-processing.ts` now records separate counts for `completed`, `skipped`, `busy`, `waiting`, `conflicting`, and `failed`. Completed includes an applied, verified duplicate, or non-financial terminal outcome; the per-receipt `outcomeClass` preserves that distinction. Busy is separate from failure; a competing worker does not imply reconciliation failed.

Each result includes event key/ID, prior state, resulting outcome, outcome class, category, safe error code and completion time. If processing has finished for some receipts but audit writing interrupts the batch, prior result records remain intact. The admin recovery route recomputes counts and `actualBatchCount` from the persisted result subcollection before completing or interrupting the invocation. If that read is unavailable, the route falls back to the last confirmed in-memory counts and leaves the invocation visibly interrupted/incomplete as appropriate. Repeating recovery remains protected by the receipt claim and existing domain idempotency.

`GET /api/admin/webhook-inbox?invocationId=…&limit=…&cursor=…` requires active-admin authorization. It validates parameters, returns at most 50 result rows ordered by event key, and provides a cursor. The admin page now displays per-receipt outcomes and can load additional pages. The projection does not return raw webhook payloads, signatures, customer data, or financial evidence payloads.

## Historical version 1 inventory — source/schema only

No production Firestore data was queried. This inventory describes only current code, synthetic fixtures and preceding reports.

| Source-visible v1 shape/category | Identity evidence visible in source | Financial verification and handling |
|---|---|---|
| Explicit v1 review fixture in `src/lib/payment/webhook-inbox-operator.test.mjs`: `schemaVersion: 1`, `eventId`, `eventType`, `state: processed`. | Event document key and the three fixture fields. The fixture intentionally does not establish a complete production schema. | No amount, currency, payment/refund association, signature evidence, or verified effect is established by this fixture. Review-note-only; no rewrite. |
| Rows with absent/invalid `schemaVersion`; admin projection defaults them to version 1 in `src/app/api/admin/webhook-inbox/route.ts`. | Current projection can expose document key, event ID if present, event type if present, and current state. Other fields may be absent or untrusted. | Cannot be verified from the version marker. Included in review queue; no automatic migration. |
| Legacy terminal `processed` state represented by `RazorpayWebhookInboxState` and previous audit reports. | Historical reports state that v1 lacks the v2 immutable evidence contract and mode-specific recovery due fields. Exact field-by-field production shape is not available in source. | It cannot be safely mapped to a processed payment/refund. Keep read-only and reconcile against separately trusted order/payment evidence under an approved process. |
| V1 rows encountered by v2 claim path. | Parent fields may include event identity, but the processor requires v2 evidence and the deterministic mode/event identity checks. | Claim path stops non-v2 eligible rows in `manual_review` with `legacy_evidence`; terminal v1 rows are not rewritten or fed into v2 reconciliation. |

The repository cannot state how many v1 records exist, whether a particular record contains additional usable fields, whether `eventId` and mode are both present, whether an older receipt had child evidence, or whether a historical `processed` state matches provider reality. A document key is a hash and is not reversible. No provider evidence or live record inventory was accessed.

**Safe future migration requirements:** separately authorize a read-only inventory; preserve original documents; classify each concrete schema variant; establish event ID/mode and payment/refund/order associations from trusted stored evidence; independently verify captured/refunded status, amount and currency; retain ambiguous records for manual reconciliation; and write any approved migration as an append-only, auditable linkage. Never infer success from `processed` alone or upgrade stale records automatically.

## Tests and validation

Focused local command:

```text
npm.cmd exec -- tsx --test src/lib/payment/razorpay-webhook-inbox.test.mjs src/lib/payment/webhook-inbox-operator.test.mjs src/lib/payment/refund-lifecycle.test.mjs
```

Result: **84 passed, 0 failed, 0 skipped.** Coverage includes independent event type/payment/order/refund/effect identity mismatches, fencing generation mismatch, preservation of mismatched marker data, verified and unsupported duplicate evidence, ignored non-financial outcomes, busy workers, accurate outcome counts, partial/interrupted batches, bounded cursor pagination, duplicate refund reconciliation, and cancellation/inventory regressions.

- TypeScript (`npm.cmd exec -- tsc --noEmit`): passed.
- Targeted ESLint across changed payment, recovery API/UI and test files: passed with no warnings.
- Firestore Rules emulator: not run. The focused suites used local fakes and did not require an emulator; no claim is made that deployed rules or production Firestore behavior were verified.
- Production build: not run; it was not required for this scoped task.
- `firestore-debug.log` SHA-256 before and after testing: `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`.

## Exact files changed

- `src/lib/payment/razorpay-webhook-inbox.ts`
- `src/lib/payment/razorpay-webhook-processing.ts`
- `src/lib/payment/webhook-recovery-audit.ts`
- `src/app/api/admin/refund-webhook-review/recover/route.ts`
- `src/app/api/admin/webhook-inbox/route.ts`
- `src/app/(admin)/admin/webhook-inbox/page.tsx`
- `src/lib/payment/razorpay-webhook-inbox.test.mjs`
- `src/lib/payment/refund-lifecycle.test.mjs`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.6-effect-marker-evidence-remediation.md`

No Firestore Rules changes were needed; existing rules keep inbox, effect, recovery-audit and operator-review collections server-only.

## Limitations and safety confirmation

- Existing old effect markers with status `reconciled` and no new outcome/evidence contract are not rewritten. Terminal historical receipts remain unchanged. If an older in-flight receipt cannot satisfy the new generation/identity checks, it fails closed into conflict for review.
- The current local tests do not exercise real Firestore transaction contention, production IAM, indexes, or deployed rules. Rules emulator and production verification remain separate work.
- This phase does not implement a shared refund ledger or permit ledger integration until its own captured-payment, reservation, amount-cap, and migration invariants are implemented and reviewed.
- No Razorpay or Shiprocket APIs, payments, refunds, production records/settings, or deployments were accessed or changed. `.env.local` and `firestore-debug.log` were not edited. Existing working-tree changes were preserved; no staging, commit, push, reset, stash, clean, or discard was performed.
