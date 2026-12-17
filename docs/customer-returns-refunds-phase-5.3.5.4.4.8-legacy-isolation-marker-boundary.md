# Phase 5.3.5.4.4.8 — Legacy Receipt Isolation & Effect-Marker Boundary

**Status:** Implemented locally; not deployed.
**Scope:** Receipt-version isolation, a read-only admin inventory view, explicit coordination-only marker semantics, and a future ledger evidence contract. No ledger or provider operation was implemented.

## Files changed

- `src/lib/payment/razorpay-webhook-inbox.ts`
- `src/lib/payment/razorpay-webhook-processing.ts`
- `src/lib/payment/webhook-recovery-audit.ts`
- `src/app/api/admin/webhook-inbox/route.ts`
- `src/app/(admin)/admin/webhook-inbox/page.tsx`
- `src/lib/payment/razorpay-webhook-inbox.test.mjs`
- `src/lib/payment/refund-lifecycle.test.mjs`
- `firestore.indexes.json`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.8-legacy-isolation-marker-boundary.md`

No Firestore Rules changes were needed. Existing unrelated working-tree edits were preserved.

## Legacy version classification and isolation

`classifyRazorpayWebhookReceiptVersion` and `isV2RazorpayWebhookReceipt` in `src/lib/payment/razorpay-webhook-inbox.ts` recognize only the exact numeric value `2` as eligible for v2 processing:

| Persisted `schemaVersion` | Classification | Automatic v2 processing |
|---|---|---|
| numeric `2` | `v2` | eligible, subject to existing state/evidence checks |
| numeric `1` | `v1` | excluded |
| absent | `missing` | excluded |
| `null`, string, fraction, or other malformed value | `malformed` | excluded |
| another safe integer | `unsupported` | excluded |

Isolation is enforced at three points:

1. The Firestore recovery query filters `schemaVersion == 2` before due timestamps and applies the existing bounded limit. `recoverWebhookBatch` filters its loaded rows again, so an injected loader or future query regression cannot pass any non-v2 row to processing.
2. `claimRazorpayWebhookInboxEvent` checks the persisted parent version before status, lease, attempt, evidence, history, or marker writes. It returns `legacy_excluded` and writes nothing for v1, missing, malformed, and unsupported records. A due timestamp or expired legacy lease does not change that behavior. `processInboxEvent` returns a skipped/manual-review-needed outcome on this path without claiming or rewriting source data.
3. Reuse of a legacy event ID with a different payload may create an entry in the separate conflict collection, but `persistRazorpayWebhookInboxEvent` does not alter the legacy source receipt. Same-payload duplicate delivery also leaves it untouched.

The recovery query uses numeric v2 filtering and has local composite index definitions for each recovery timestamp (`testRecoveryAt` and `liveRecoveryAt`) in `firestore.indexes.json`. Production index creation/build was not attempted or verified.

## Read-only legacy operator view

Active admins can open the **Legacy / unversioned receipts** section on `/admin/webhook-inbox`. Its API is `GET /api/admin/webhook-inbox?view=legacy&limit=…&cursor=…`.

- It scans collection documents ordered by document ID, because Firestore cannot query a single predicate that reliably includes both missing and malformed version fields.
- Each request scans at most 500 documents and returns at most 50 minimal projections. `nextCursor` allows an operator to continue through the collection. Version 1, missing, malformed, and unsupported receipts are classified separately.
- The projection includes receipt key, event ID/type when present, version classification, state, and receipt time. It omits raw payloads, entity IDs, payment/refund references, effect contents, and customer data.
- This view has no recovery, migration, or source-update controls. It does not infer whether a payment or refund succeeded. Existing review-note APIs remain disposition-only and do not change the receipt.

The regular active-recovery queue now shows only v2 receipts; legacy/unversioned records are discoverable through the separate read-only view.

## Effect-marker lifecycle and boundary

New markers carry:

- `recordPurpose: "webhook_processing_coordination_only"`
- `ledgerPostingAuthority: "none"`
- event/provider identity, deterministic key, expected IDs, status, and fencing generation

The marker lifecycle remains mutable by design:

1. A transaction creates or updates a `prepared` marker for a claimed event and generation.
2. A fenced handler validates the signed receipt and performs its existing domain transaction.
3. A second fenced transaction marks the coordination record `finalized` with a reconciliation outcome. Reclaims update the same marker with the next generation.
4. Identity or authority mismatch quarantines the event and preserves the mismatched effect marker unchanged.

The transient financial-evidence object is still checked at finalization against the authenticated receipt and handler result, but new effect markers no longer persist its amount/ID payload. New parent reconciliation projections clear their old embedded evidence. New outcome labels are `domain_effect_applied`, `duplicate_domain_effect_verified`, `non_financial`, and `unresolved`; they describe handler reconciliation, not a ledger posting. Historical outcome labels are still readable in existing invocation reports and are not rewritten.

These records do **not** prove a captured payment, processed refund, inventory restoration, or accounting entry. They coordinate processing and describe what the current handler reconciled. Older finalized markers may still contain fields written by earlier local code, including a `financialEvidence` payload; they were not migrated or rewritten. The future ledger must reject marker status, marker outcome, marker evidence, recovery counters, and operator notes as sufficient posting authority. Existing marker validation accepts absent purpose/authority fields only to allow safe completion of in-flight pre-change v2 work; a conflicting explicit purpose or authority value is quarantined.

## Future shared refund-ledger evidence contract

The ledger must establish its own source evidence and idempotency transaction. It must never post from a webhook receipt or coordination marker alone.

### Captured payment

Before creating the canonical captured-payment record, independently verify:

- A server-authenticated Razorpay capture event or equivalent independently authenticated provider evidence.
- Exact mapping of Casaio order ID, Razorpay order ID, and Razorpay payment ID to one persisted Casaio order using the server-side payment record.
- The order uses Razorpay and the persisted payment/order identifiers match the provider evidence.
- Provider status is captured; amount is a positive safe integer in INR paise; it matches the trusted order amount and currency.
- Existing canonical capture record, if present, matches all identities, amount and currency. A match is idempotent duplicate evidence; a mismatch is a reconciliation conflict.

### Refund provider evidence

Before committing a refund effect or releasing a reservation, independently verify:

- Authenticated `refund.processed` evidence (or separately approved provider reconciliation evidence); `refund.created`, `refund.speed_changed`, browser responses, and `refund.failed` do not prove completion.
- Exact refund ID, payment ID, Casaio order ID, and (where applicable) durable refund-attempt ID associations against server-owned order and refund-attempt records.
- Provider status is `processed`; amount is a positive safe integer in INR paise; currency is INR; the amount is within the verified captured-payment balance and reservation invariants.
- Existing provider-refund linkage and existing ledger posting/allocation records are checked. Existing posting identity plus matching amount/currency means already applied; any mismatch remains unresolved.
- Unknown provider outcomes retain their reservation. Browser timeout or webhook absence does not release reserved funds.

### Idempotency and existing financial application

- Use deterministic provider/mode/entity identities, e.g. capture keyed by Razorpay payment ID and refund keyed by Razorpay refund ID, with Casaio order association included in the immutable ledger source record.
- For per-unit return allocations, use an additional deterministic return-request/unit identity and enforce one allocation per physical unit.
- Ledger insertion, cumulative balance/reservation checks, and idempotency-key uniqueness must be serialized transactionally.
- A `duplicate_domain_effect_verified` inbox result is not a ledger duplicate. The ledger must query its own immutable posting/allocation record and compare its full source identity and paise amount before it reports an already-posted effect.

### Distinguish the four records

1. **Webhook receipt:** authenticated raw-body evidence and normalized entity identifiers; not an accounting entry.
2. **Processing coordination:** mutable claim/effect marker with generation fencing and `ledgerPostingAuthority: none`; not provider truth or a journal.
3. **Reconciliation outcome:** handler result such as domain effect applied, existing domain effect verified, non-financial, or unresolved; not a posting.
4. **Financial ledger posting:** future append-only server-created financial record, written only after independent source validation and transactional balance/idempotency checks.

### Legacy blockers

- V1, missing, malformed, and unsupported receipts cannot be promoted automatically. Preserve originals and require independent order/provider evidence plus manual reconciliation.
- Legacy cancellation orders without durable refund attempts or a known captured amount/balance cannot establish a safe remaining refundable balance by receipt status alone.
- Historical `processed` state, prior marker `finalized`/`reconciled` status, old outcome classes, and stored marker evidence are not enough to migrate or post. Ambiguous historical amounts or provider associations remain blocked for manual review.

## Tests and validation

Focused command covered `razorpay-webhook-inbox.test.mjs`, `webhook-inbox-operator.test.mjs`, and `refund-lifecycle.test.mjs`.

- **95 passed, 0 failed, 0 skipped** (Node reports 84 top-level subtests and 95 total including nested tests).
- Coverage added for due v1 receipts, expired v1 claims, absent/malformed/unsupported versions, v1 payload-conflict preservation, strict v2 recovery selection with mixed versions, direct processing exclusion, bounded legacy-view pagination, concurrent recovery claims, and coordination-only marker semantics/quarantine.
- TypeScript (`tsc --noEmit`): passed.
- Targeted ESLint for changed TypeScript/TSX/test files: passed.
- Scoped `git diff --check` and report whitespace checks: passed (only Git line-ending normalization notices for the existing index JSON and new Markdown file).
- Firestore Rules emulator was not rerun because Firestore Rules were unchanged. Prior Phase 5.3.5.4.4.7 emulator results do not verify production Rules or indexes.

The ordinary `tsx` command initially failed because this local Node environment returned `uv_os_get_passwd`/`ENOMEM` from `os.userInfo()`. The focused suite was then run successfully with a temporary, process-only Node preload correcting that local runner prerequisite. No repository or environment configuration was changed for the preload.

## Remaining risks and rollout limits

- The new Firestore composite index definitions are local only. The query's deployed index availability/build status is unverified; recovery must not be enabled against a deployment missing the indexes.
- Legacy inventory is paged with a 500-document scan cap per request. Continue using the returned cursor until `hasMore` is false to inspect the whole collection.
- No production receipts were queried. Existence, concrete shapes, and counts of v1 or malformed records remain unknown.
- Existing old marker documents are deliberately not migrated. Ledger code must implement the evidence contract above and must not use markers as posting authority.
- This phase does not implement refund reservations, captured-payment balances, allocations, a ledger, or any automatic provider operation.

## Safety confirmation

No shared refund ledger, payment/refund call, Razorpay or Shiprocket API call, production data/settings access, migration, deployment, staging, commit, push, reset, stash, clean, or discard occurred. `.env.local` and `firestore-debug.log` were not edited.
