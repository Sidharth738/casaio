# Casaio Phase 5.3.5.5.13 — Critical Ledger Invariant Remediation

## Verdict

**CONDITIONAL PASS — the identified ledger invariants passed the isolated non-production tests.** The foundation remains fake-provider-only and is not connected to customer/admin routes. This is not approval for provider submission, production use, migration, or release. The `firestore-debug.log` hash preservation check had an unexplained change during validation and is not claimed as passed.

## Scope and files changed

- `src/lib/refunds/ledger-model.ts`
- `src/lib/refunds/ledger-store.ts`
- `src/lib/refunds/ledger-emulator-db.ts`
- `src/lib/refunds/ledger-foundation.test.mjs`
- `tests/refund-ledger-foundation.emulator.test.mjs`
- `tests/refund-ledger-rules.emulator.test.mjs`
- This report

No source was changed in `src/lib/payment/cancellation-refund.ts`, `processOnlineCancellation`, checkout/payment routes, production configuration, or legacy cancellation processing. No Firestore Rules source, dependencies, environment files, or production data were changed in this phase. Pre-existing repository changes remain unstaged and uncommitted.

## Phase 5.5.12 findings and disposition

| Finding | Disposition |
|---|---|
| Processed refund could be followed by failed evidence that released the unit | Fixed. `applyFakeProviderOutcome` detects persisted processed state, posting evidence, processed provider evidence, or consumed child state inside the transaction. A later contradictory event is recorded, the account/order is frozen for reconciliation, the operation remains `processed` when that is established, and children are not released. Duplicate processed evidence returns without another balance posting. See `ledger-store.ts:1251-1309`; tests at `tests/refund-ledger-foundation.emulator.test.mjs:483-536`. |
| Unit guard identity included payment scope | Fixed. `unitGuardId` hashes only the versioned `(orderId, orderItemId, unitIndex)` tuple (`ledger-model.ts:324-329`). Payment identity is checked separately in allocation, operation, reservation, generation, and the guard’s current claim association. A different payment cannot claim the same unit. Tests at `tests/refund-ledger-foundation.emulator.test.mjs:211-220, 577-599`. |
| Full cancellation could overlap a partial return on another unit | Fixed in the foundation. `refundOrderCancellationGuards/{orderHash}` is read and updated by every claim transaction. It tracks bounded active partial claims and whether a partial claim has processed; a full cancellation requires a complete order-unit snapshot and zero active/processed partial claims. Partial claims reject a current or completed full cancellation. Safe pre-submission terminal release updates the same guard atomically. See `ledger-model.ts:158-170`, `ledger-store.ts:457-458, 522-575, 884-900, 1430-1458, 1552-1572`; race and both sequential orderings are tested at `tests/refund-ledger-foundation.emulator.test.mjs:170-209`. |
| Allocation component amounts/deltas could disagree | Fixed for this synthetic foundation. Components are closed, canonically ordered, nonnegative integer paise; each supported delta is constrained to its component. Nonzero tax and unapproved “other” amounts fail closed. Coupon and outbound-shipping allocations reconcile exactly to the source manifest totals, and per-unit amounts reconcile to the operation/child set. Hashes are recomputed and persisted child documents are revalidated in the transaction. See `ledger-model.ts:366-425`, `ledger-store.ts:228-272, 500-507, 1008-1140`; tests at `ledger-foundation.test.mjs:60-110` and emulator tests at `:248-315`. |
| Caller-injected Firestore client was not bound to the demo emulator | Fixed for the local foundation. The server-only module requires all configured project IDs to be `demo-casaio-rules`, emulator host `127.0.0.1:18080`, emulator mode, and no supported external credential sources. It constructs a named Firestore client with a synthetic credential and accepts only that exact client object through a `WeakSet`; no default app/database fallback is used. See `ledger-emulator-db.ts:15-80`; negative tests at `tests/refund-ledger-foundation.emulator.test.mjs:352-372`. |
| Duplicate-operation response did not verify its complete child set | Fixed. `verifyExistingOperationChildSet` rechecks source manifest canonical content, child-set digest/amount, every allocation/reservation/generation/lifecycle/guard association, and the account hold before returning an idempotent duplicate result; inconsistencies fail closed. See `ledger-store.ts:275-411`; tampering test at `tests/refund-ledger-foundation.emulator.test.mjs:248-258`. |
| Reservation balances were insufficiently validated | Fixed. Capture/account paise, identity, version, over-refund, and `reserved + processed <= captured` checks precede new reservations. Provider processing also checks account/capture identity and safe balances. See `ledger-store.ts:600-624, 1180-1210`. |
| Tests missed ordering, races, tampering and rollback | Added coverage for processed→failed, failed→processed, concurrent processed/failed, duplicate/conflicting provider events, stale generations, cross-payment unit claims, cancellation/return interleavings, allocation tampering, account reconciliation, database rejection, and transaction rollback. See the tests listed in Validation. |

## State behavior

| Current condition / evidence | Transaction result | Reservation and order-fence behavior |
|---|---|---|
| New partial return | `reserved` | Creates the complete child set and increments `activePartialClaimCount` atomically. |
| New full cancellation | `reserved` only with a complete order-unit manifest and no partial claim/history | Sets the deterministic order fence to `cancellation_active`; competing partial claims fail. |
| Pending, unknown, or nonterminal failure | `submission_unknown` | Holds remain; unit and order claims remain active. |
| Authenticated-test terminal failure with complete no-funds/no-submission evidence | `released` | Releases all children, account reservation, and the matching active order claim in one transaction. A previously processed or stale generation cannot be released. |
| Processed evidence, exact amount | `processed` | Adds one deterministic posting, consumes children, updates the account, and marks the partial/full order guard processed. |
| Processed after a safe release, amount conflict, identity conflict, or contradictory late status | `reconciliation_required` or preserved `processed` projection with reconciliation open | Preserves event evidence, freezes submissions, and does not reactivate/release a newer unit generation. |
| Duplicate matching processed evidence | Duplicate/no new posting | Does not increment processed balance again. |

Unknown evidence after a safe release changes the operation/order/account to reconciliation-required without touching a new generation. A later processed event remains reconcilable because the release event is retained. Any additional claim is blocked by the frozen account/order fence.

## Transaction and allocation guarantees

- All test-store mutations validate the exact authorized demo emulator client before use.
- Reserve transactions read capture/account/operation/manifests/order fence/unit guards/prior generations/destination documents before the first write. Provider-outcome transactions read the operation, provider/event/posting records, manifests, all child records and the order fence before writing.
- Full cancellation and partial returns serialize on the same order guard; physical-unit claims serialize on stable unit guards; payment capacity serializes on the account document.
- Firestore transaction retries rerun identity and digest checks. The test-only injected write failure proves queued child/account/guard writes roll back atomically.
- All amounts are safe integer INR paise. Tax and unapproved “other” components are rejected; no supplier commission is calculated. Shipping/coupon source allocations are exact integer totals, but this phase does not implement their business allocation algorithm.
- The order allocation source manifest in this foundation is generated from synthetic test input. It is not authoritative real order data. Real capture evidence, order snapshots, reason eligibility, approved tax treatment, and merchant finance authorization remain absent.

## Emulator measurements

Measurements are from the local Firestore emulator, with minimal synthetic data and one transaction attempt per operation. `writePayloadBytesEstimate` is JSON-serialized write-value size, not Firestore RPC/wire size, index mutation count, or production request size.

| Physical units | Reserve reads/writes | Reserve JSON estimate | Process reads/writes | Process JSON estimate |
|---:|---:|---:|---:|---:|
| 2 | 16 / 18 | 14,055 bytes | Not measured at N=2 | — |
| 10 | 56 / 66 | 56,354 bytes | 60 / 26 | 5,281 bytes |
| 30 | 156 / 186 | 161,918 bytes | 160 / 66 | 9,527 bytes |
| 60 | 306 / 366 | 320,258 bytes | 310 / 126 | 15,887 bytes |

The 60-unit cases completed in this emulator run, but **60 is not a validated supported cap**. A separate one-child processed fixture reported 15 reads, 8 writes and a 3,347-byte JSON estimate. These measurements do not establish Firestore production transaction/write/request limits, realistic maximum document sizes, index overhead, contention behavior at scale, or retry/read amplification. No live or production measurement occurred.

## Validation

- `tests/refund-ledger-foundation.emulator.test.mjs` and `tests/refund-ledger-rules.emulator.test.mjs`: **36 passed, 0 failed, 0 skipped** against Firestore emulator project `demo-casaio-rules` at `127.0.0.1:18080`. This includes client read/write denial for anonymous, customer, seller and admin contexts across the ledger collections.
- Pure model tests `src/lib/refunds/ledger-foundation.test.mjs`: **5 passed, 0 failed**.
- Legacy cancellation/refund regression tests `src/lib/payment/refund-attempts.test.mjs` and `src/lib/payment/refund-lifecycle.test.mjs`: **91 passed, 0 failed, 0 skipped**. These used test doubles; no Razorpay calls were made.
- TypeScript `tsc --noEmit --pretty false`: passed.
- Targeted ESLint on the changed ledger source/tests: passed.
- `git diff --check` on the changed ledger source/test paths: passed.
- No production build was run.

### `firestore-debug.log` preservation anomaly

The root `firestore-debug.log` hash was `D4C06A40162998BA61ABD4EC3BE625EDDB35B3B79B60258D6CFAAC89E271813B` during the initial isolated run and matched immediately after it. Before the final run it was `6BF026C375BCC68473C7374B17AB91EA238AA7372EBEE7AE8E71A1F536B1A552` (401,370 bytes; last-write time 2026-12-08 12:01:30 UTC). The final emulator was launched with the scratch directory as its working directory and reported a relative `firestore-debug.log`; the scratch log was present. After shutdown, the root file hash was again `D4C06A40162998BA61ABD4EC3BE625EDDB35B3B79B60258D6CFAAC89E271813B` (186,597 bytes; last-write time 2026-12-08 11:13:11 UTC).

This hash sequence is inconsistent with a stable preserved file. No content was read, and no manual restore, overwrite, or delete was performed. The cause is unverified; therefore this file-preservation check is **not passed**, and the prior contents cannot be inferred or restored from a hash.

## Remaining limitations and release blockers

1. The store remains restricted to a fake test provider; `authorizeLedgerAction` denies production actions. No Razorpay provider submission, customer/admin refund route, webhook ledger integration, or legacy cancellation connection was implemented.
2. Production capture/order evidence and real allocation manifests are not supplied by this foundation. An authoritative server-side source and verified capture adapter must be designed and tested before any ledger route integration.
3. Refund policy/accounting decisions (tax, discount allocation, shipping policy, supplier commission) are not implemented or approved here. Nonzero tax and generic “other” allocations fail closed.
4. Razorpay account-specific refund ID/status/idempotency semantics, the old-version refund-submission fence, finance authorization/dual control, and historical refund census remain external or later-phase gates.
5. Transaction counts and 60-child execution are local emulator evidence only, not production capacity approval.
6. The root debug-log hash anomaly needs owner review from their own backup/version history if they need byte-for-byte provenance. Do not reconstruct it from the earlier hash.

No production Firebase, Razorpay, or Shiprocket access occurred. No payment/refund, migration, deployment, staging, commit, push, or production authorization was performed.


## Subsequent finance-authority decision update

The owner has since confirmed the merchant/user as the sole approver for routine refunds and financial reconciliation decisions. No independent finance approver or maker-checker arrangement exists. The earlier reference to a finance authorization/dual-control gate is historical: routine maker-checker designation is no longer an open decision, but server-enforced sole-approver authorization and audit controls are not implemented. Exceptional reconciliation, unfreezing, legacy migration, and production release remain separately gated and unauthorized; accountant approval remains required for unresolved tax/accounting treatment. This documentation note does not change the non-production scope or authorize integration or provider operations.
