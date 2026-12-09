# Casaio Phase 5.3.5.5.7 — Shared Refund Ledger Blocker Resolution

**Status: Documentation-only design clarification.** This resolves the two primary blockers from the Phase 5.3.5.5.6 independent review at the specification level. **It is not implementation approval.** The shared refund ledger, emulator behavior, production history, account settings, and policy/legal/accounting outcomes remain unverified.

## Documents reviewed

The current shared specification and all Phase 5.3.5.5.2–5.3.5.5.6 design/review documents were read, along with the relevant decision, legacy inventory, and webhook evidence documents:

- `docs/customer-returns-refunds-phase-5.3.5.5.1-shared-refund-ledger-readiness-specification.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.2-design-remediation-report.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.3-unit-claim-generation-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.4-operation-child-reservation-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.5-legacy-adapter-schema-clarification.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.6-independent-design-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.1-decisions.md`
- `docs/customer-returns-refunds-phase-5.3.5.2-ledger-design.md`
- `docs/customer-returns-refunds-phase-5.3.5.2.1-legacy-inventory.md`
- `docs/customer-returns-refunds-phase-5.3.5.3-decision-resolution.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.2-webhook-audit.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.3-webhook-remediation-design.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.7-financial-evidence-recovery-audit.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.11-final-independent-isolation-audit.md`

These documents establish design/code-history context only. No production order, customer, payment, refund, or provider record was inspected. Earlier webhook audits establish that webhook effect markers are mutable coordination records, not refund-ledger posting authority.

## Blocker A — one allocation bundle per physical unit

### Prior contradiction and alternatives

The prior §4.4 schema described one `refundAllocations` document per component, while the 5.5.3/5.5.4 generation and child reservation model required exactly one allocation, generation, and reservation for each physical unit. Its manifest ordering also referred to component allocation IDs. A unit with product value, coupon discount, tax breakdown, shipping share, and a return-shipping deduction could therefore produce multiple children for one stable unit guard—or one child with no defined relationship to those separate amounts.

Two alternatives were considered:

1. **One child per component:** rejected. It conflicts with the one-generation-per-unit guard and makes it possible for components of one return unit to race or be partially released.
2. **One unbounded component array per order manifest:** rejected. It has unclear component limits, large transaction payload risk, and makes child count no longer mean physical units.
3. **One immutable per-unit bundle with a closed, bounded component map:** selected. It preserves one guard/generation/reservation per physical unit and makes the bundle the immutable allocation identity. Components are included as bounded entries in that bundle and do not create extra child holds.

### Selected schema and amount rules

`refundAllocationManifests/{manifestId}` is the immutable operation-level snapshot. It has one bounded entry per selected physical unit, sorted by stable `(orderItemId, unitIndex)`. Each `refundAllocations/{allocationId}` entry is a physical-unit bundle bound to the exact payment/order/operation/item/unit identity. The bundle carries a fixed schema with these component keys:

- Original merchandise gross and its trusted order-time evidence.
- Allocated coupon discount, as a signed negative contribution, with algorithm version and source.
- Customer-paid outbound shipping share, with reason eligibility, policy version, and parcel/cost evidence.
- Reverse-shipping deduction, if disclosed, accepted, verified, and allocated under a confirmed rule.
- Tax breakdown, which is a decomposition of the product amount when the approved model is tax-inclusive; it contributes zero additional paise in that model.
- Other approved components, only with an approved bounded evidence source and policy version.

The bundle's `productPaidAfterDiscountPaise` is `merchandiseGrossPaise - allocatedCouponDiscountPaise`. Its `authorizedUnitRefundPaise` is the sum of its signed eligible component contributions. Tax included in product-paid amount is not added again. An alternate tax treatment requires an accountant-approved calculation/version; until that exists, the allocation is blocked. Negative or unsafe totals, unknown components, missing evidence, or mismatch between the component sum and bundle total fail closed.

Coupon allocation uses the owner-selected proportional-to-original-product-value basis. The proposed deterministic rounding is largest remainder: floor exact per-unit shares, distribute residual paise by descending fractional remainder, and break ties by bytewise stable order-item ID then unit index. The shares must exactly equal the order coupon amount and cannot exceed the relevant unit basis. Item-targeted or otherwise unreconstructable promotions remain blocked pending an immutable checkout snapshot and owner/accountant decision.

Shipping is not assumed to be a product attribute. Preserve the customer-paid shipping total as the source. First allocate that amount across supplier parcels in proportion to verified actual parcel shipping costs, with deterministic largest-remainder paise rounding. Then allocate each parcel share to its physical units using the separately approved within-parcel rule. Every source share must reconcile exactly once. Defective, damaged, and wrong-product returns may include an allocated outbound share under the owner-selected policy; change-of-mind returns do not; “other” and unresolved cancellation cases remain blocked for review. Pre-dispatch cancellation policy remains as recorded in the decision register. Do not substitute checkout estimates for actual carrier cost or pass Casaio's estimate/actual variance to the customer.

If actual parcel cost or the approved within-parcel allocation is unavailable, the shipping component is blocked. A missing amount is never replaced by zero when zero would falsely imply a settled allocation. Reverse-shipping deductions likewise remain blocked until the agreed verified charge and allocation rule are available. They are recorded as separate signed deduction evidence, not silently netted against the merchandise or shipping source.

### Reconciliation from unit to order

For every selected physical unit:

```text
bundle authorizedUnitRefundPaise
  = sum(eligible signed component contributions)
  = child reservation amountPaise
```

For every operation:

```text
operation authorizedAmountPaise
  = sum(all selected child reservation amountPaise)
  = frozen provider attempt amountPaise
```

The immutable operation manifest has one bundle per selected unit. Child count is physical-unit count. Its digest binds ordinal, bundle ID, source hash, component-set hash, guard/generation/reservation identity, amount, and currency. An order-level shipping source is distributed once into bundles and is not also added as an aggregate child. Full cancellation uses one bundle for each covered physical unit; a partial return uses only the selected eligible unit bundles. Both remain within the existing `child_set` mode. The `legacy_single_hold` adapter remains migration-only with zero children and no bundle, generation, or synthetic unit allocation.

### Worked integer-paise examples

These figures are arithmetic fixtures only, not Casaio prices, shipping rates, tax rates, or approved accounting rules. The tax split is a hypothetical test input demonstrating a breakdown inside the product-paid figure; it does not claim any applicable GST rate or treatment.

**Multi-unit order and coupon.** Unit gross amounts are 10,000, 5,000, and 5,000 paise, totaling 20,000. An order discount of 1,001 paise is proportional to those original values. Exact shares are 500.5, 250.25, and 250.25. Floors total 1,000, so the residual paise goes to unit 1, which has the largest fractional remainder. Final coupon shares: 501, 250, 250. Product-paid amounts after discount: 9,499, 4,750, 4,750; total 18,999, exactly `20,000 - 1,001`.

For an arithmetic-only hypothetical tax split, suppose an adviser-approved fixture marks 200, 100, and 100 paise inside those respective product-paid amounts. The corresponding non-tax portions are 9,299, 4,650, and 4,650; each non-tax portion plus its tax breakdown equals, rather than increases, the product-paid amount. Total product refund basis remains 18,999, not 19,399.

**Shipping allocation.** Suppose the customer paid 301 paise shipping and three single-unit parcels have verified actual costs used as weights of 200, 100, and 100 paise. Exact charge shares are 150.5, 75.25, and 75.25. Floors total 300; the remaining paise goes to parcel 1 (largest remainder), producing 151, 75, 75 and reconciling exactly to 301. This example has one unit per parcel. If a parcel contains several units, the order is blocked from shipping-based allocation until the owner-approved within-parcel allocation rule is recorded.

**Partial return.** For a qualifying wrong/defective return of unit 2, the hypothetical amount is 4,750 paise product-paid (already including the hypothetical 100-paise tax breakdown) plus 75 paise eligible outbound share = 4,825 paise. The child reservation and partial operation total are both 4,825. For change-of-mind, outbound share is zero, so the fixture amount is 4,750. Full pre-dispatch cancellation in the same fixture reconciles `9,499 + 4,750 + 4,750 + 151 + 75 + 75 = 19,300` paise, equal to 18,999 product paid after coupon plus 301 shipping. There are no deductions or other components in these fixtures.

### Transaction-cap effect

The component map is stored inline in the existing per-unit allocation bundle and has a closed maximum shape. It adds no per-component Firestore write, so the current planning estimate remains `12 + 6N` writes and the provisional 60-physical-unit ceiling is unchanged. Both remain unverified: the larger bundle increases document/request bytes, and operation adjustment evidence, new audit writes, and provider reconciliation can change the actual transaction. The implementation must count actual reads/writes, request/document size, retries, and all fixed/per-unit records with the pinned Firebase Admin SDK in an isolated emulator. No cap is validated; over-cap operations fail closed without partial writes.

## Blocker B — verified provider facts and failed/processed contradictions

### Prior contradiction

The original §5 `failed` row required a later verified processed result to “restore consumed capacity” through a compensating reconciliation event. Phase 5.3.5.5.2 §E/§H instead required preserving actual provider totals, recording a provider-over-refund breach when necessary, and never hiding the excess. This resolution removes the base-row conflict. The normative policy is: provider facts are immutable; workflow state and payment-cap exposure are separate projections.

### State and balance authority

An exact, authenticated/refetched provider refund entity is keyed once by provider refund ID and checked against the captured payment/order, currency, amount, provider status, and complete paginated refund history where the outcome is ambiguous. A unique processed provider refund is added to `processedAmountPaise` once. Active reservation contribution is held in mutable `remainingExposurePaise`, separate from immutable authorized `amountPaise`. The exact processed amount is removed from reserved exposure in the same transaction that adds it to processed, so no amount counts in both. If an earlier verified failure already released the reservation, do not recreate that reservation merely to offset the new fact.

The operation separates `providerOutcome` from workflow `state` and `reconciliationState`. Thus it can report provider outcome processed while the operation remains reconciliation-required/open because an earlier failure or an amount mismatch conflicts. Customer-facing state reflects the latest verified financial outcome and avoids leaving a stale failure as final; it may explain that Casaio is reviewing a discrepancy. Admins see both observations, exact amounts, the account block, and evidence links. A webhook receipt or mutable effect marker is never posting authority.

### Transition matrix

| Evidence sequence | Provider fact and operation | Reservation/account action | Immutable events | Compensation and visibility |
|---|---|---|---|---|
| Failure observation followed by independently verified processed for the same refund ID | The refund is processed for the verified amount. Preserve failure/release as history; set provider outcome processed and workflow reconciliation-required/open. | Post by refund ID once. If a reservation remains active, reduce its remaining exposure by the processed amount, capped at that operation's exposure. For a partial amount, distribute the capacity reduction across child exposure fields in ordinal order only for account arithmetic; do not claim those units received the money. Keep all unit claims locked. If the old reservation was already released, add processed amount without recreating it. Freeze and flag any excess over capture. | Keep original failed/release events; append processed observation, processed event, late-processed contradiction, and block/reconciliation event. | No internal compensation. Customer sees verified processed status and review guidance if needed; admin sees chronology and balance impact.
| Failure arrives after processed | Processed remains the financial fact. Failure is a conflict, not a reversal. | Do not decrement processed, re-reserve, or release. Freeze account and reconcile provider current state and complete history. | Append failed observation and status-conflict event. | No compensation. Customer remains at verified processed status; admin sees conflict.
| Processed arrives after timeout/unknown | The matching authenticated provider refund confirms its actual amount. | Atomically reduce matching exposure and add actual amount once. Exact amount/identity match can resolve the operation; mismatch keeps operation reconciliation-required and account blocked. Unknown is never released before verified processing. | Append provider observation and processed event; exact duplicates have no balance delta. | No retry with a new key. Customer sees processed only from verified evidence.
| Duplicate or concurrent identical events | Same provider refund ID and same status/amount/currency/associations are one provider fact. | Serialize on the account and provider-refund identity; exact duplicate is a no-op. | Persist event observation/idempotency evidence without another financial posting. | No compensation or second posting.
| Concurrent or later conflicting status/amount | Conflicting observations do not create two refund IDs or overwrite one another. A verified processed event is never downgraded by failure. | Transactionally freeze; fetch provider current state and full pages outside transaction; apply only evidence-backed result. No failure-only release. | Append both observations and conflict/reconciliation history. | No compensation unless an independently verified provider reversal exists and a separate reversal model is approved.
| Verified processed amount exceeds authorized attempt | Provider's actual amount is recorded, not capped to the request. | Add actual amount once and clear that exact provider entity's resolved reservation exposure. Keep all unit claims blocked; flag `amount_mismatch`. Any aggregate excess over capture additionally sets `provider_over_refund`, records exact excess, and blocks all submissions. | Append actual processed event, amount-mismatch event, and account block. | No internal compensating entry or invented unit allocation. Customer sees only safe verified status/amount; admin sees variance.
| Unique processed refunds plus remaining exposures exceed captured | Every independently verified refund and unresolved exposure is preserved, even if it violates the healthy cap. | Keep `processedAmountPaise` as sum of unique processed refund IDs; keep only unresolved exposure reserved. Set `overRefundPaise=max(0, processed+reserved-captured)`, invariant breach, block, and effective available capacity zero. Never release another genuine exposure to make arithmetic look healthy. | Append each unique posting and a breach/reconciliation event. | No compensation. Only a separately verified provider financial reversal could be represented as a new fact; no such provider capability is assumed.
| Processed amount below frozen attempt or incomplete history | The actual amount is a provider fact; unexplained remainder is not proof that nothing else is pending. | Post actual once; reduce exposure only by that amount in deterministic ordinal order for cap accounting. Retain residual exposure and keep all unit claims blocked until complete history proves no residual/pending outcome. Release residual in a separate audited transaction only after proof. | Append actual amount, mismatch/incomplete-history evidence, and later resolution event. | No compensation. Customer sees actual status and a neutral review message; admin sees retained residual.

### Numeric provider-outcome examples

- **Late processed, no overage:** captured `10,000` paise; refund A `4,000` was failed/released; operation B has `6,000` still reserved. A is later verified processed. Record processed `4,000` and reserved `6,000`, preserving both A's old failure/release and new processed facts. The total is `10,000`; freeze due to contradiction and make no capacity available while review is open.
- **Late processed, overage exposure:** captured `10,000`; A `4,000` was failed/released; B has `7,000` reserved. A later processes. Record processed `4,000` + reserved `7,000` = `11,000`, `overRefundPaise=1,000`, block, and do not release B to make the arithmetic appear valid.
- **Actual exceeds request:** captured `10,000`; intended refund `4,000`; provider confirms `4,500` processed. Remove the matching `4,000` remaining exposure, add actual processed `4,500` once, mark amount mismatch, keep all unit claims blocked, and set effective available to zero. Never assign the extra `500` to a unit without evidence.
- **Actual below request:** intended `4,000`, verified processed `3,500`. Add `3,500` once, retain `500` exposure, and keep unit claims blocked. Complete provider history must establish no remaining/pending outcome before that `500` may be released in an audited transaction.
- **Processed total above capture:** capture `10,000`; two unique verified refund IDs total `7,000` and `4,000`. Preserve processed total `11,000`, set exact excess `1,000`, block all submissions, and show zero effective availability. Do not cap the total or invent an internal offset.

“Compensation” is not a mechanism to undo a provider-confirmed refund. A local correction may fix a demonstrably erroneous internal projection only with original events preserved, separate reason/evidence/reviewer, and the account blocked during correction. It cannot lower verified provider gross processed totals or claim money was returned. A provider-confirmed refund reversal would require distinct authenticated provider evidence, documented event/API semantics and accountant-approved accounting; public/account-specific support is not confirmed, so no reversal offset is authorized by this design.

## Cross-document consistency and data-model effects

- **`refundOperations`:** new cancellation/return remains `child_set`; aggregate amount equals all selected unit bundles. `providerOutcome` and reconciliation status are separate from workflow `state`. Legacy import remains strict `legacy_single_hold`.
- **`refundAllocations`:** schema is now one immutable bundle per physical unit with a fixed component map and hash. Component rows no longer create child reservations. Legacy import creates no bundle.
- **`refundReservations`:** each child remains one physical unit's hold; immutable `amountPaise` records the original authorized child amount; mutable `remainingExposurePaise` reconciles account reserved capacity through partial/mismatched provider facts. Legacy hold rules stay separate.
- **`refundAttempts`:** exact frozen aggregate request and child-set hash remain unchanged. Provider's actual amount is never rewritten to the intended amount; mismatches block operation/account.
- **`refundAccounts`:** healthy invariant is `processed + reserved <= captured`. Provider-proven breach preserves actual processed total, exact overage and a frozen account; effective available is zero while blocked.
- **`refundFinancialEvents`:** failure observations, processed facts, contradictions, mismatches, breaches, and later resolutions are append-only. No event or source evidence is overwritten/deleted.
- **Provider evidence:** provider refund ID is the idempotency authority for financial posting; webhook event ID deduplicates delivery. Both identities and exact payment/order/refund/amount/currency bindings are validated. Effect markers remain coordination only.
- **Legacy hold:** 5.5.5 strict mode is unchanged: zero child count, operation-specific empty digest, exactly one evidence-backed legacy hold, no synthetic unit allocation, and one balance effect. Historical source attempt remains unchanged.

The base specification's §5 failed row, §6 invariant, §4.2 available formula, §4.4 allocation schema, §7.2 transaction summary, and 5.5.3/5.5.4 child ordering/bundle language were updated so no normative older rule contradicts this section. Historical phase reports remain historical records; in particular, the 5.5.2 report's 200-unit estimate is superseded by the current spec's 60-unit unverified planning estimate.

## Decisions and evidence still required

### Casaio owner / operations

- Confirm exact coupon rounding algorithm and treatment of item-targeted coupons.
- Confirm distribution of a supplier-parcel share among multiple physical units in one parcel, exception handling when actual parcel costs are unavailable, and post-dispatch cancellation/“other” reason outcomes.
- Confirm how a verified reverse-shipping deduction is allocated across several returned units and document disclosure/acceptance evidence.
- Confirm inspection/dispute outcomes, operational authorization, and freeze/unfreeze/manual-reconciliation procedure.
- Approve prohibition, monitoring, and escalation for Dashboard/manual refunds outside the Firestore transaction authority.

### Qualified accountant / tax adviser

- Approve tax-inclusive/exclusive characterization, tax component allocation, discount effect on taxable base, credit notes, and treatment of shipping/reverse shipping.
- Approve refund accounting and the handling of provider-proven over-refunds, late processed refunds, and any possible provider reversal.
- Approve commission reversal accounting before supplier values are introduced; supplier settlement can remain outside this ledger phase.

### Razorpay Dashboard / Support / account evidence

- Confirm actual Casaio account and enabled-method support for partial and multiple refunds, limits, age, account funding, and treatment by payment method.
- Confirm idempotency scope/retention, same-body retry, conflict responses, and authoritative terminal-failure/no-funds evidence.
- Confirm event status correction/order semantics, refund-list completeness and Dashboard-refund visibility, and whether any true refund reversal exists and how it is represented.

The 5.5.6 review's other findings remain unresolved and continue to block implementation: provider-submitted terminal-failure retry/attempt cardinality, a durable old/new submission cutover and rollback fence, precise legacy amount semantics, merchant/environment namespace for provider IDs, and a finalized least-privilege finance/admin and any dual-control model. This phase does not expand scope to resolve them.

## Required isolated validation before implementation

No tests were run in this documentation-only phase. Before implementation, the chosen pinned Firebase Admin SDK must be validated with an isolated Firebase Emulator and fake provider responses for:

1. Bundle schema/hash, one unit/one generation/one reservation despite multiple components, exact child/operation/attempt sum, and rejection of duplicate/unknown/malformed component data.
2. Coupon rounding with residual paise, tie ordering, item-targeted coupon blocks, shipping weighted rounding, and exact sum reconciliation; verify the 3-unit examples above as fixtures.
3. Tax breakdown not double-counted; blocked/approved/not-applicable policy states; no unapproved tax formula can authorize a refund.
4. Shipping eligibility by reason, missing actual parcel costs, multi-unit parcel without approved suballocation, customer fee vs actual cost, and no duplicate source shipping share.
5. Partial return subset and full cancellation bundle sums; reverse-shipping disclosure/charge verification; operation-level aggregate exactness.
6. Atomic child creation, processing, release, unknown and reconciliation with injected failures; no partial child updates and no amount simultaneously reserved and processed.
7. Failed->processed before/after release; processed->failed; timeout->processed; identical and conflicting concurrent webhook events; provider amount below/equal/above attempt; aggregate refund exposure over capture; incomplete refund pages; truthful totals and zero effective availability during breach.
8. Unique provider refund ID posts once across distinct webhook event IDs; original failure/release/provider evidence remains unchanged; effect marker cannot authorize posting.
9. Legacy mode creates exactly one hold or processed effect, no bundle/generation/children, and repeated/import-race execution changes balance once while preserving source attempt fields.
10. Firestore Rules browser denials and server route authorization tests; emulator transaction concurrency/retry behavior, actual read/write counts, document/request size, bundle maxima, and over-cap fail-closed behavior.

The `12 + 6N` write estimate and 60-unit ceiling remain unverified. Inline component maps avoid a per-component write multiplier, but document/request bytes and all reconciliation/audit writes must be measured. No emulator, application suite, provider call, migration, production data access, or deployment occurred.

## Independent self-review

- A component is stored once in one unit bundle; the bundle is bound to one generation and one child reservation. Component count cannot create a second unit claim.
- Coupon and shipping allocations reconcile to original source totals in integer paise; tax is a non-additive breakdown in the tax-inclusive model; deductions are separate signed evidence.
- Every child amount equals its bundle's signed sum. Child sum equals operation and provider attempt amount. Order-level shipping is either distributed exactly once or blocks the operation.
- Legacy single holds cannot be parsed as child bundles and are counted once.
- A provider processed amount is never deleted, capped, or reversed by local bookkeeping. A late processed event after release increments the unique provider refund total; unresolved amounts remain held; over-capture exposure freezes the account.
- A reservation is not simultaneously counted as processed for the same amount. Mismatched provider amounts are reconciled against mutable remaining exposure, while all unit workflows stay locked.
- Transaction cardinality is bounded by physical units plus a fixed component map; no unbounded query/array is introduced. The stated cap is explicitly not validated.

## Verdict and validation

**Self-review verdict: CONDITIONAL PASS for resolving the two Phase 5.3.5.5.6 primary design blockers only.** The allocation cardinality and failed/processed accounting rules are now explicit and internally consistent in the normative specification. This is not approval to implement. Remaining owner/accountant/Razorpay evidence, prior review findings, historical inventory, cutover design, authorization, and isolated emulator validation still block implementation.

Files changed:

- Updated `docs/customer-returns-refunds-phase-5.3.5.5.1-shared-refund-ledger-readiness-specification.md`.
- Created `docs/customer-returns-refunds-phase-5.3.5.5.7-blocker-resolution.md`.

Validation performed: re-read the updated design sections and cross-checked the two identified contradictions, child cardinality, sum equations, failure/processed transitions, legacy isolation, and transaction estimate. A documentation-only trailing-whitespace check was run on the two changed files. No application tests or emulator checks are claimed.
