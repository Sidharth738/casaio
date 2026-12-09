# Casaio Phase 5.3.5.5.5 — Legacy Adapter Schema Clarification

## Result

Updated the shared refund ledger specification with a strict `child_set` versus `legacy_single_hold` schema branch. The legacy operation's `allocationManifestId` now points to an immutable legacy evidence manifest, not a unit-allocation manifest. Legacy imports have zero unit children, one canonical imported hold, evidence-based amount validation, and exactly one ledger balance effect.

**Status:** documentation design only. This is not implementation approval.

## Schema decisions

- **New cancellation/return:** `reservationMode='child_set'`, `operationType` is cancellation or return, manifest kind `unit_allocation_v1`, and `allocationManifestId` points to `refundAllocationManifests/{id}`. Child count is positive and within the eventual tested cap. The set digest and exact child amount sum must match the operation and provider attempt. Legacy fields are forbidden.
- **Legacy migration adapter:** `reservationMode='legacy_single_hold'`, `operationType='legacy_import'`, manifest kind `legacy_import_evidence_v1`, and `allocationManifestId` points to `legacyRefundImportManifests/{id}`. The manifest records source attempt and evidence only; it contains no unit entries and creates no synthetic allocations.
- Legacy mode requires `childReservationCount=0`, the operation-specific canonical empty-set digest, exactly one `legacyReservationId`, and exactly one source attempt reference. It applies no child-sum comparison. Instead, its operation amount must match the one imported reservation and the appropriate trusted legacy/provider evidence.
- New provider attempts are `child_set` only, have no reservation ID, and snapshot operation ID, child count, set digest, payment ID and aggregate amount. The attempt is not an additional hold.
- Mixed or malformed modes fail closed. An invalid record is blocked for reconciliation rather than normalized.

## Legacy amount and balance treatment

Frozen schema-valid legacy request amount may establish the maximum exposure for a verified captured payment when the old outcome is submission-unknown; it does not prove a refund processed. Provider-identified pending requires exact payment/refund/amount/currency association. Processed requires authenticated provider status and complete paginated history reconciliation. Safe no-submission or terminal no-funds evidence yields a released hold and no balance deduction. Missing or contradictory evidence leaves the account blocked.

The imported reservation is the one ledger accounting representation. The historical nested attempt remains immutable provenance and is not separately added to the balance. A deterministic source-import identity and marker prevent repeated import from applying a second balance effect. Cutover must prevent old submission code from running alongside the new ledger.

## Consistency review

The specification was rechecked for operation and attempt reservation pointers, manifest kind/path, child enumeration, integer-paise equality, all-child atomic process/release, unknown outcome holds, cancellation-versus-return exclusivity, legacy source preservation, and the stable unit-guard/generation model. The new child reservation document remains its own deterministic child link; no second aggregate reservation or unbounded query/array was introduced.

The only current planning estimate is **60 physical units and `12 + 6N` writes** (372 at N=60). It is explicitly unverified; no transaction cap has been validated. Operations above the eventual tested cap must fail closed.

## Remaining questions

1. Exact transaction read/write and request-size limits, retry behavior and final cap require testing with the chosen Firebase Admin SDK and isolated emulator.
2. Trusted source evidence and complete provider-history criteria for every real legacy status require a separately approved reconciliation plan.
3. Owner policy, accountant/tax approval, Razorpay account/method confirmation, production history census, and safe cutover remain unresolved.

No application source, tests, Firestore Rules/indexes, configuration, dependencies, environment files, or production data were changed or accessed. No migration, Razorpay/Shiprocket call, deployment, commit, or push occurred. `.env.local` and `firestore-debug.log` were not modified.

## Validation

Whitespace validation was run on the updated specification and this report. No application or emulator tests were run because this phase is documentation-only. `firestore-debug.log` retained SHA-256 `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`.
