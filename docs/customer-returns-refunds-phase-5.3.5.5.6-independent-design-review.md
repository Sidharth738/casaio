# Casaio Phase 5.3.5.5.6 — Independent Shared Refund Ledger Design Review

**Verdict: FAIL — not ready for implementation.** The design has strong safety direction and the 5.5.3–5.5.5 clarifications resolve several earlier ambiguities, including deterministic unit guards, child reservations, strict legacy import mode, and the unverified transaction estimate. However, the current specification still does not define an implementable mapping from component-level refund allocations to one generation/reservation per physical unit. Its base failed-refund state transition also conflicts with the later over-refund reconciliation rule. Either ambiguity can produce a wrong amount or conceal real provider money movement. Resolve these before code or migration work.

This is a review of documents only. “FAIL” applies to design readiness, not to deployed code: the reviewed documents describe a proposal, and no shared ledger implementation or production ledger was verified.

## Scope and evidence boundaries

The current specification and the reports listed below were read in full. Earlier decision, ledger, inventory, and webhook documents were used to distinguish confirmed code facts, approved owner selections, proposals, and external evidence still required. This review did not inspect production records, call Razorpay or Shiprocket, or validate the proposal against a live or emulator database.

Documents inspected:

- `docs/customer-returns-refunds-phase-5.3.5.5.1-shared-refund-ledger-readiness-specification.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.2-design-remediation-report.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.3-unit-claim-generation-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.4-operation-child-reservation-review.md`
- `docs/customer-returns-refunds-phase-5.3.5.5.5-legacy-adapter-schema-clarification.md`
- `docs/customer-returns-refunds-phase-5.3.5.1-decisions.md`
- `docs/customer-returns-refunds-phase-5.3.5.2-ledger-design.md`
- `docs/customer-returns-refunds-phase-5.3.5.2.1-legacy-inventory.md`
- `docs/customer-returns-refunds-phase-5.3.5.3-decision-resolution.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.2-webhook-audit.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.3-webhook-remediation-design.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.7-financial-evidence-recovery-audit.md`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.11-final-independent-isolation-audit.md`

The earlier decision/inventory and webhook reports establish repository architecture and prior audit findings only. They do not establish the contents of production customer, payment, refund, or webhook records. The 5.3.5.3 decision register itself records owner selections and external approval requirements; it is not accountant approval or Razorpay account evidence.

## Findings

### Critical — One unit claim cannot unambiguously reserve the component-level amount

**Conflicting sections:** Specification §4.4 defines each `refundAllocations/{allocationId}` as one unit/**component** allocation (`product_net`, `tax`, `outbound_shipping`, or `other_approved`). Specification §6 “Unit and order component allocation” requires separate product, discount, tax, shipping, and other source components. The 5.5.3 clarification under “Immutable generation” binds each physical-unit generation to **exactly one** `allocationId` and one reservation. The 5.5.4 section “One aggregate operation, bounded child reservation set” likewise binds each child reservation to exactly one allocation and generation, while its manifest ordering key includes `component allocation ID`.

**Why this fails adversarially:** A returned unit can have several separately evidenced components. If the manifest has one entry per component, one unit appears in multiple child ordinals but can only have one active generation under the deterministic order/item/unit guard. If the manifest instead has one entry per unit, one allocation ID does not identify which component amounts comprise the reserved total. Either interpretation can omit or duplicate tax/shipping/discount value, fail the child-set sum, or cause duplicate unit claims.

**Required remediation:** Define a canonical per-unit allocation bundle as the one object bound by the generation and child reservation. The bundle must reference a bounded deterministic set of immutable component entries, state how each entry is included/excluded under the approved policy, and have a verified aggregate integer-paise amount. The child set and its hash should enumerate one child per physical unit; the manifest digest must bind both the bundle identity and all component-entry identities/content hashes. Alternatively, redesign the generation/guard cardinality to support multiple component reservations without allowing more than one claim for the same unit. Update the schemas, IDs, examples, amount equality rules, release/processing transactions, and test vectors together. Do not implement until a single mapping is selected.

### High — Failed-then-processed state transition still has contradictory accounting instructions

**Conflicting sections:** Specification §5 state table, row `failed`, says that later verified `processed` evidence must “restore consumed capacity only through an explicit compensating reconciliation event.” The later “Design Review Remediation - Phase 5.3.5.5.2,” §E and §H, instead says to preserve both observations, record actual verified processed totals, expose an explicit over-refund/invariant breach where necessary, and never use a compensating event to hide the excess. Section §4.2 and original §6.1 also state the available-balance subtraction and `reserved + processed <= captured` as unconditional, whereas 5.5.2 §H qualifies the cap for a provider-proven over-refund and says newly available capacity is clamped to zero.

**Why this matters:** An implementer could follow the base state table and decrement/compensate a real processed refund, or enforce the unconditional cap by suppressing verified provider money movement. That would make the ledger untruthful and could make capacity appear available after an external over-refund.

**Required remediation:** Amend the base state table and account schema language so one normative rule applies everywhere: provider facts are recorded once by verified refund identity; an authenticated late `processed` fact never decreases processed totals or erases prior failure/release evidence; any exposure above capture sets a durable breach state and blocks submission; available capacity is `max(0, captured - processed - reserved)` only for a blocked breach and is never spendable while blocked. Define whether the old reservation is restored to reserved or converted to processed based on the actual refund identity and current exposure, without a compensating event that falsifies the provider total. Add explicit state-transition examples for both no-overage and overage cases.

### High — The refund attempt cardinality and post-terminal retry contract is incomplete

**Conflicting/underspecified sections:** Specification §4.6 says “one provider submission attempt per distinct, owner-authorized refund operation,” has a singular `activeAttemptId` in the operation schema (§4.3), and freezes one request/idempotency identity. §5 allows a verified terminal failure to release a reservation, and 5.5.3 permits a new operation after safe pre-submission release. The documents do not fully define whether a provider-submitted but verified terminal failure can be retried as a new attempt under the same operation, only as a new operation, or is permanently non-retryable; nor how a new provider idempotency key/body relates to the existing operation and unit generation.

**Why this matters:** Reusing a key/body where Razorpay treats it as the same operation may return the failed refund instead of creating a new one; creating a new key without a new, auditable authorization could create a second refund. The unit-generation rule explicitly prohibits reclaim after submission unless another evidence-backed terminal-resolution protocol is designed.

**Required remediation:** State the supported retry policy for provider-submitted terminal failure as a normative rule. Prefer a new operation, new authorization, new immutable allocation version if needed, and a new generation only after a separately specified evidence-backed release proves no funds moved and atomically releases the old reservation. If the Razorpay contract does not provide sufficient terminal/no-funds evidence, prohibit retry and keep the unit/account blocked for manual resolution. Define attempt cardinality and `activeAttemptId` semantics for that path.

### High — Migration/cutover has no executable rollback boundary

**Conflicting/underspecified sections:** Specification §8 says to close the old path before enabling shared submissions and says rollback must not re-enable dual submission. Phase C/D of §14 and 5.5.5 §B/D require a cutover/import marker and say old attempts are provenance only. No section defines the atomic cutover fence, how the old cancellation route is disabled across app versions/instances, or what rollback means after ledger writes or provider submission begin.

**Concrete failure scenario:** A deployment rollback restores a legacy cancellation handler while ledger-era operation/account records remain active. A customer/admin request could pass the old attempt checks and issue a provider refund outside the ledger, while the new path still counts the same capture. A migration marker alone does not prevent an old binary from writing unless every legacy submit path checks a durable, server-enforced cutover mode.

**Required remediation:** Design a monotonic per-environment cutover epoch/state checked by every old and new submit path server-side. Specify deployment ordering, drain/in-flight behavior, migration idempotency, and rollback as code rollback with refund submission disabled until compatibility is re-established—not rollback of financial records or reactivation of the old submitter. Test mixed-version instances and interrupted cutover. Do not run migration until the fence is deployed and verified.

### Medium — Legacy import is strict, but the exact captured-account bootstrap and external refund cases need a single canonical mapping

**Resolved:** 5.5.5 clearly distinguishes `child_set` from `legacy_single_hold`, requires numeric zero children and the operation-specific empty hash, exactly one imported hold, source attempt reference, no synthetic unit allocation, and one balance effect. It also correctly says new cancellations/returns use `child_set` only. I found no remaining direct contradiction in those branch rules.

**Remaining ambiguity:** The legacy manifest has `sourceRequestAmountPaise`, `validatedLedgerAmountPaise`, and optional provider amount, while the operation’s shared `authorizedAmountPaise` is also required to equal the hold. For `processed`, `reserved_unknown`, `reserved_pending`, and `released_no_refund`, clarify whether this field means original authorized exposure, imported balance effect, or provider-processed amount. This distinction matters when an imported reservation is `released` or a provider refund amount conflicts with the old request. The earlier 5.3.5.2.1 inventory specifically warns that legacy records may have missing capture amounts, stale `refundedAmountPaise`, multiple attempts, and unmatched partial refund evidence.

**Required remediation:** Define a state-by-state mapping table for source request, validated hold, operation amount, provider amount, account reserved delta, and processed delta. Do not import a partial/external refund as a legacy cancellation hold unless evidence binds it to the exact source attempt; route external refunds through the separate provider-refund path. Preserve and block mismatches.

### Medium — Provider refund identity should be namespaced to the merchant environment/account

**Conflicting sections:** Specification §4.1 gives the canonical capture an environment; remediation §D derives `providerRefunds/{providerRefundKey}` from `hash(["razorpay-refund-v1", refundId])`, while the stored record also binds environment and provider. The deterministic ID does not include environment or merchant-account identity.

**Risk and remediation:** Test/live environments or multiple merchant accounts should not contend on a globally assumed provider ID namespace. Include a stable provider account/environment namespace in the canonical key tuple and compare it on reads, or explicitly establish and enforce a single globally unique namespace. This is not evidence that Razorpay IDs currently collide; it is an identity-scope gap.

### Medium — Server authorization requirements are principles, not a finalized permission model

**Relevant sections:** Specification §9 requires server-side active authorized finance/admin authorization, server-only Firestore collections, strict input schemas and auditable manual resolution. It says a separate finance capability “should be considered and explicitly approved.” Phase A/§14 lists roles and rules as implementation gates.

**Gap/remediation:** The document does not define which existing role may authorize an amount, reconcile provider facts, release a legacy hold, or resolve an invariant breach; whether high-risk actions require a second reviewer; or how service identities are scoped. Before implementation, approve a least-privilege role/action matrix, server route matrix, audit actor requirements, and whether dual control applies. Firestore Rules denial alone is insufficient because Admin SDK services bypass rules; every route/service must enforce this matrix.

### Low — Historical 5.5.2 report contains superseded architecture and cap language

`docs/customer-returns-refunds-phase-5.3.5.5.2-design-remediation-report.md`, “Findings and resolutions,” still describes a mutable `refundUnitClaims` design and a provisional 200-unit cap. The 5.5.3/5.5.4 reports and the current specification explicitly supersede this with stable guards/generations and a 60-unit planning estimate. This is best treated as an accurate historical report of the earlier proposal, not as current normative schema. Future readers should see an explicit “superseded by 5.5.3–5.5.5” notice or a consolidated current-schema reference to prevent copying stale details.

## Cross-document consistency assessment

| Topic | Review result |
|---|---|
| `child_set` vs `legacy_single_hold` | The 5.5.5 strict union is materially clear and mutually exclusive on paper. `child_set` requires positive bounded children and forbids legacy fields; legacy mode requires zero children, canonical empty digest, exactly one imported hold/source ref, and forbids unit-generation/allocation/new-attempt fields. Runtime strict unknown-field rejection and schema tests remain prerequisites. |
| Legacy evidence manifest | It is explicitly evidence-only and cannot create synthetic allocations or unit claims. The 5.5.5 rule that it does not write `refundAllocations` is clear. The amount-semantics table described above is still needed. |
| Counting provider refunds once | Deterministic provider refund records, verified source evidence, complete pagination, and exact duplicate checks are sound design controls. They do not establish actual historical completeness or protect against uncoordinated Dashboard refunds before the system observes them. |
| Capture/account/operation/allocation/reservation/attempt/event identities | Versioned canonical IDs, exact document reads, identity revalidation, and aggregate set hashes are specified. The unit-vs-component allocation identity remains unresolved. Provider refund namespace should include account/environment. |
| Atomic/idempotent balance transitions | One payment account serialization point, deterministic records, all-child atomicity, unknown reservations, and append-only journal are specified. They are design claims only until exercised against the chosen SDK/emulator; the failed/processed contradiction also needs normative resolution. |
| Cancellation/return exclusivity | A shared order guard plus payment account and unit guards avoid query-based uniqueness in the design. Existing legacy cancellation must be fenced before shared submissions; rollback/cutover details are incomplete. |
| Webhook evidence | Earlier Phase 5.3.5.4.4.7 and .4.4.11 audits say the inbox effect marker is mutable coordination, not posting authority. The ledger design correctly requires independent payment/refund/order evidence. Preserve this boundary in implementation. |
| Transaction estimate | Current normative text consistently says only a provisional 60 physical units and `12 + 6N` writes, explicitly unverified and not a validated cap. The 5.5.2 report is historical/stale. The formula must be measured with actual fixed writes, reads, document/request bytes, indexes, SDK and retry behavior; over-cap requests must fail before any partial write. |

## Decisions requiring confirmation

### Casaio owner / operations / policy reviewer

- Confirm the final refund basis and customer-facing procedure for change-of-mind, defective, damaged, wrong-item, disputed, and “other” cases, including the verified reverse-shipping deduction calculation and disclosure record.
- Resolve cancellation treatment after dispatch and any cases/reasons still marked for admin review. The owner’s selected shipping/reverse-shipping rules are recorded in `docs/customer-returns-refunds-phase-5.3.5.3-decision-resolution.md`; these do not settle every cancellation or exception path.
- Approve exact inspection and dispute outcomes, refund authorization timing, exception evidence, actor authority, and account freeze/unfreeze/runbook procedures.
- Decide whether any provider-submitted failure can ever be retried automatically, and require an evidence-backed manual path where it cannot.
- Approve operational prohibition and monitoring for Dashboard/manual refunds outside the Firestore lock.

### Qualified Indian accountant / tax adviser

- Approve GST/tax treatment, tax allocation and credit-note requirements for full and partial refunds; owner’s preference for tax-inclusive refund is not tax approval.
- Approve coupon discount allocation, paise rounding, and any component bundle composition when it affects tax base/refund value.
- Approve accounting treatment for shipping, reverse shipping, multiple refund events, over-refunds, and historical balance bootstrap.
- Approve supplier commission reversal and future-settlement adjustment accounting before supplier amounts enter this ledger.

### Razorpay Dashboard / Support / current official account evidence

- Confirm Casaio’s actual account and enabled payment methods support partial and multiple sequential refunds, and state any limits by method/international-card origin or payment age.
- Confirm idempotency key scope/retention, identical-body retries, conflict/409 semantics, and what provider evidence establishes terminal failure/no funds moved.
- Confirm refund status correction/out-of-order semantics, refund-list completeness/pagination and visibility of Dashboard refunds, event delivery/replay, account funding/fees, and reconciliation procedure.
- Public documentation referenced by the prior decision register is not account-specific confirmation. No provider API call or Dashboard check was made for this review.

## Implementation prerequisites and isolated test plan

Implementation must remain blocked until the Critical/High issues above are resolved in the normative specification and owner/accountant/provider gates are satisfied. Then, in an isolated Firebase Emulator project with fake provider responses and no production credentials:

1. **Schema/identity:** strict validators reject extra, mixed, malformed and missing fields for both modes; test canonical IDs, full stored-identity verification, account/environment namespace, zero/one/many children, canonical empty digest, allocation-bundle digest, and integer-paise overflow.
2. **Unit/component allocations:** multiple component rows on one unit yield exactly one unit guard and one aggregate child amount; full cancellation across quantities/suppliers produces exact sums; no component can be omitted or counted twice; deterministic discount rounding ties and remainder sum exactly.
3. **Concurrency:** concurrent same-unit reservations, different-unit balance contention, cancellation-versus-return, duplicate idempotency, two safe reclaims, stale generation workers, and mixed application versions during cutover.
4. **Financial state transitions:** reserve, pre-submit release, provider submission intent, unknown, pending, processed, verified terminal failure, failed-then-processed with and without overage, processed-then-failed, duplicated event ID/refund ID, and an external Dashboard refund observed before/during/after local reservation. Assert truthful totals, frozen account and no newly spendable capacity on breach.
5. **Child atomicity:** injected failures at each transaction write boundary; all-child process/release/unknown transitions; missing/mismatched child/hash/sum; no partial prefix mutation; legacy import repeated and concurrent execution counts one balance delta only.
6. **Evidence and webhook boundary:** authenticated raw event evidence, v1/malformed inbox isolation, mutable effect-marker non-authority, domain record re-reads, exact amount/currency/payment/order/refund links, incomplete provider pagination, and event order permutations.
7. **Security/rules:** anonymous, customer, seller, browser admin, inactive admin, and unauthorized server callers cannot read/write ledger collections or invoke privileged operations; only the approved active finance/admin action matrix can authorize, reconcile, or resolve. Verify Admin SDK route checks separately from Firestore Rules tests.
8. **Migration/cutover:** dry-run fixtures for every legacy category, unknown/multiple/orphan/mismatched attempts, capture missing, stale `refundedAmountPaise`, unmatched review events, COD/non-captured orders, external refunds, retries, interrupted migration, rollback, and old/new code overlap. Assert source docs are unchanged and ambiguous accounts remain blocked.
9. **Limits:** worst-case physical units, component entries, event writes, reads, serialized request bytes, per-document limits, transaction retries/contention, and request-size behavior using the exact pinned Firebase Admin SDK and emulator. Do not treat 60 or `12 + 6N` as a production cap until measured; fail closed above the measured ceiling.

No such emulator or implementation tests were run as part of this documentation review. The webhook findings referenced above are prior local audit evidence, not evidence that these future ledger transactions have passed.

## Recommendation

Do not begin the shared refund ledger implementation yet. First resolve the unit/component allocation model and failed-then-processed normative transition in the base specification; define provider-submitted retry and a durable old/new cutover fence; and finalize legacy amount semantics and authorization roles. Then obtain owner, accountant, and Razorpay evidence listed above. Only after those decisions should implementation start behind a disabled submission feature, with isolated emulator and fake-provider tests from this review.

The 5.5.5 `child_set`/`legacy_single_hold` distinction is suitable as a design foundation after these blockers are fixed; it is not sufficient by itself to approve implementation. No production facts, current ledger state, or provider guarantees were established by this review.

## Validation and changes

- **Created:** `docs/customer-returns-refunds-phase-5.3.5.5.6-independent-design-review.md`
- **Existing specifications, source code, tests, rules, indexes, environment files, and `firestore-debug.log`:** not modified.
- **Validation:** documentation scope and internal section references reviewed; whitespace validation performed on the created Markdown only. No application tests, emulator, build, provider operation, or production access was performed.
