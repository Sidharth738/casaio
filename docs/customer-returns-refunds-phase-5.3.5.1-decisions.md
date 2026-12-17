# Casaio Phase 5.3.5.1 — Refund Financial Policy Decision Register

**Prepared:** 2026-12-07  
**Purpose:** Owner and accountant decision sheet for future partial refunds. This document records proposals and unresolved decisions; it does not change customer terms or application behavior.

## 1. Executive summary

Casaio has confirmed a seven-day return window intended to mean 168 elapsed hours, unit-level and partial-quantity returns, Casaio-admin decisions, inspection before ordinary refund authorization, manual reverse pickup initially, no automatic restocking, and a clear separation between return approval and refund issuance. Full-order cancellation remains a separate workflow. Automated eligibility still depends on a trustworthy carrier delivery timestamp.

The current code records item-time selling prices and quantities, but keeps coupon discount, tax, shipping, and payment total at order level. It does not preserve a per-unit tax/discount/shipping allocation or a durable verified captured amount/currency snapshot. The existing Razorpay refund attempt is for a single full-order cancellation; the return workflow currently ends at admin review/approval.

**Decision status:** A deterministic proportional discount allocation is recommended as a technical candidate, but is **not approved policy**. Product refund basis cannot be finalized until a qualified Indian tax adviser confirms how tax and discounts must be represented. Shipping refundability and reverse-shipping responsibility require Casaio owner decisions. No partial-refund implementation should start before these decisions and the shared refund-ledger design are approved.

## 2. Current implementation facts

These are observations from the current code and the Phase 5.3.5 audit, not new policy decisions:

- New `OrderItem` records snapshot `unitPrice`, `quantity`, and `totalPrice`; current catalog price must not be consulted for a historical refund. Wholesale `costPerItem` is deliberately excluded from the order item.
- `OrderPricing` stores aggregate `subtotal`, `discountAmount`, `shippingFee`, `taxAmount`, and `totalAmount`; coupon data stores the applied order-level discount/terms, not a per-unit split.
- Current pricing code applies an 18% included-GST extraction to discounted merchandise amount and adds shipping separately. That is the current calculation model, not confirmation that the tax treatment is correct for every order or refund.
- Razorpay capture is verified against order total in INR, but the verified captured amount and currency are not persisted as a dedicated immutable payment snapshot. Historical evidence can be incomplete.
- `payment.activeRefundAttemptId` is a single full-cancellation attempt pointer. `payment.refundedAmountPaise` is optional and is not updated in every current successful cancellation-refund path.
- Return cases use per-unit claims to prevent duplicate requests for one physical unit. They do not reserve a refund amount. `approved` means the admin approved the return request; it does not mean an item was received/inspected or a refund was issued.
- Current returns have no receipt/inspection state or return-refund operation. Supplier earnings and settlements are not implemented. Product wholesale cost and seller commission rate are mutable source data, not frozen order-time financial snapshots.

Relevant source: `src/types/order.ts`, `src/lib/orders/checkout-validation.ts`, `src/lib/orders/order-items.ts`, `src/app/api/orders/create/route.ts`, `src/lib/payment/refund-attempts.ts`, `src/lib/orders/cancellation-refund.ts`, `src/lib/returns/domain.ts`, `src/lib/returns/repository.ts`, `src/types/product.ts`, and `src/types/seller.ts`. See [`Phase 5.3.5 audit`](customer-returns-refunds-phase-5.3.5-audit.md) for the detailed source map and provider findings.

## 3. Already-confirmed Casaio policies

| Confirmed policy | Current status / implementation implication |
|---|---|
| Seven-day window intended as 168 elapsed hours | Confirmed policy intent. Automatic eligibility remains contingent on trustworthy carrier delivery-time semantics; current timestamps can be webhook receipt time and are treated as unverified. |
| Individual physical units and partial quantities may be returned | Confirmed. Continue to identify units by immutable order item ID and unit index. The refund amount and discount/tax allocation remain undecided. |
| Casaio administrators control approval and rejection | Confirmed. Server-side active-admin authorization, expected-version checks, and audit history are appropriate. |
| Inspection is required before ordinary refund authorization | Confirmed. Return approval alone must never create a provider refund. Inspection workflow still needs implementation and detailed outcome policy. |
| Reverse pickup is manual initially | Confirmed. Do not create automatic reverse shipments. Responsibility/cost allocation remains undecided. |
| No automatic inventory restocking | Confirmed. Inspection failure or refund completion must not silently restock inventory. Any later disposition must be an explicit operation. |
| Return approval does not issue a refund | Confirmed. Keep approval, receipt, inspection, refund authorization, provider processing, and closure distinct. |
| Historical orders and refunds remain readable | Confirmed. Do not rewrite historical facts from assumptions; ambiguous records require manual reconciliation. |
| No automatic supplier settlement or bank transfer | Confirmed. Future settlement remains an admin-reviewed external payment record unless separately approved. |
| Full-order cancellation remains distinct from customer returns | Confirmed as a workflow distinction. Financially, both must ultimately share a payment-level refund cap and reservation authority before partial return refunds are enabled. |

## 4. Business and financial decision register

Every recommendation below is a proposal. It is not approved policy unless the status explicitly says **Confirmed**.

### A. Product refund basis

| Field | Decision sheet |
|---|---|
| **Decision** | For an approved return of one or more units, what order-time merchandise value is refundable? How do quantity and prior returns affect it? |
| **Current behavior** | The order item snapshots a server-derived `unitPrice`, `quantity`, and `totalPrice`. There is no return refund calculation. The current whole-order cancellation uses the full order `pricing.totalAmount`, including order shipping. |
| **Options** | (1) Refund selected units using their order-time `unitPrice`, adjusted by approved coupon/tax treatment. (2) Use a documented item-specific net price if future checkout stores one. (3) Use a reason/remedy-specific amount or replacement path where owner-approved terms allow it. Never use the current catalog price. |
| **Recommendation** | Use only immutable order-time item data. Treat each purchased physical unit as a unique allocation `(orderId, orderItemId, unitIndex)`. A previously refunded/consumed unit cannot be allocated again. Multiple products and suppliers use the same customer order/payment cap, even if their supplier cost accounting is separate. The refundable amount remains blocked until discount and tax rules are approved. |
| **Business impact** | Determines what the customer receives for a partial quantity, multi-product return, or return from one supplier in a multi-supplier order. |
| **Technical impact** | Add immutable per-unit financial snapshots and an allocation ledger. Preserve historical item snapshots; never recalculate them from mutable products. Record item and unit identity, original amount, discount/tax allocation versions, and refund case linkage. |
| **Approval required** | Casaio owner for merchandise basis and remedy rules; qualified Indian tax adviser for tax component and credit-note consequences. |
| **Status** | **Partly confirmed:** order-time basis is required; exact net refundable amount is **Blocked** pending discount and tax approval. |

### B. Coupon and discount allocation

| Field | Decision sheet |
|---|---|
| **Decision** | How should an order-level coupon discount be attributed to each product and physical unit for partial returns? |
| **Current behavior** | Coupon discount is stored as an aggregate order-level amount and terms snapshot. No item or unit receives an explicit share. Product `unitPrice` is the order-time price before the separate order coupon calculation. |
| **Options** | (1) Proportional allocation over all eligible merchandise units by order-time unit selling price. (2) Item-specific allocation when a promotion explicitly targeted particular items, if that targeting is persisted. (3) An approved alternative such as allocating the discount to qualifying items or to the order’s remaining units; this requires explicit rules and snapshots. |
| **Recommendation** | Technical candidate: proportionally allocate the final order discount across all units using integer paise and a largest-remainder method; deterministic ties sort by `(orderItemId, unitIndex)`. Persist each unit’s allocation once at order time. A sequential return uses its frozen share; do not redistribute discount after a unit is returned. For a genuinely item-specific promotion, persist the actual item targeting and discount at checkout rather than reverse-engineering it later. |
| **Business impact** | Affects the amount returned for a selected unit, promotion economics, supplier accounting, and tax base. Proportionality may not match the offer advertised to customers. |
| **Technical impact** | Allocation must sum exactly to the order discount in paise, never exceed the original discount or any eligible unit basis, and behave identically across retries, supplier groups, and later returns. Use overflow-safe integer or BigInt arithmetic and store an algorithm version. |
| **Approval required** | Casaio owner approves the commercial allocation; accountant approves whether it is consistent with invoice/tax treatment. |
| **Status** | **Proposed, awaiting owner and accountant approval.** |

### C. GST and tax treatment

| Field | Decision sheet |
|---|---|
| **Decision** | What tax amount/value should be reversed for a full or partial return, and which tax document must be issued? |
| **Current behavior** | Current source fields describe prices as tax-inclusive and current server code extracts an 18% included component from the discounted merchandise subtotal, while shipping is added separately. Tax is stored as an order-level aggregate; item-level taxable value, rate, tax jurisdiction, and tax split are not available. Historical orders may lack current pricing fields. This describes existing code behavior only; it does not establish the correct tax treatment or a customer-facing tax promise. |
| **Options** | Tax may follow item-level taxable value and returned quantity; discounts may alter taxable value; shipping tax may require separate treatment; credit-note and invoice correction requirements may differ by case. The applicable method must come from professional advice and transaction records. |
| **Recommendation** | Do not calculate or label an international or domestic partial tax refund until a qualified Indian tax adviser specifies the required model. Preserve the original order’s tax fields and invoice references. If the necessary evidence is absent, route the case to manual accounting review rather than deriving tax from current catalog or rate settings. |
| **Business impact** | Affects customer refund amount, tax reporting, accounting records, and whether a return can be automated. |
| **Technical impact** | Likely requires line/unit tax snapshots, a versioned calculation basis, invoice/credit-note references and immutable adjustment events. Existing aggregate `taxAmount` alone cannot identify the right per-unit refund tax. |
| **Approval required** | Qualified Indian tax adviser/accountant; owner confirms operational process. |
| **Status** | **Blocked until professional confirmation.** |

Questions for the adviser:

- Are the customer-facing catalog and order prices legally/accountingly treated as tax-inclusive or tax-exclusive, and how must invoices state this?
- What is the item-level taxable value and tax amount for each product/variant, and how should tax be allocated across quantities?
- How do coupons and order-level discounts affect the taxable base, including rounding?
- For partial returns, when and how should tax be reversed, and which credit note or other document is required?
- Does the refund need to follow returned quantity, reason, remedy, or actual amount paid after discount?
- How should outbound shipping and reverse shipping be taxed/refunded?
- Which original invoice and credit-note references, tax fields, and audit records must be retained for each partial adjustment?
- What process applies to historical orders with only aggregate tax values or incomplete invoice data?

### D. Outbound shipping refundability

Casaio’s confirmed shipping policy is: Shiprocket rates estimate shipping; the customer pays the accepted checkout quote; Casaio absorbs differences between the accepted quote and actual cost after packing; the customer is not asked for extra shipping after checkout. The current order stores an aggregate customer shipping fee and a minimal accepted quote snapshot; multiple suppliers may have separate shipments, while the customer sees a combined shipping amount.

| Field | Decision sheet |
|---|---|
| **Decision** | Is any part of the paid outbound shipping charge refundable on partial, full, or pre-dispatch cancellation? How is the charge allocated across products/suppliers? |
| **Current behavior** | Shipping is an order-level amount. There is no per-item shipping allocation in the order pricing model and no refund policy calculation. Actual quote variance is Casaio’s cost; it must not be charged to a customer after order placement. |
| **Options** | (1) Refund outbound shipping only where the entire order is returned/cancelled. (2) Refund a proportional amount for partial quantity/item returns. (3) Allocate by supplier shipment quote and refund the corresponding supplier shipment amount. (4) Treat shipping as an order-level amount under a separately approved policy. Wrong/damaged/defective cases may have different treatment, subject to policy and professional review. |
| **Recommendation** | Do not choose refundable/non-refundable treatment yet. Keep quoted customer charge, carrier’s actual charge, and any refund allocation as separate records. If owner/accountant approves an allocation, freeze it by supplier shipment and item/unit at order time, with a documented rule for partial quantities and reason classes. Never pass a later carrier cost difference to the customer. |
| **Business impact** | Determines customer refund, especially for one-item returns in multi-item or multi-supplier orders; Casaio may absorb some or all outbound cost. |
| **Technical impact** | Store the accepted checkout quote, supplier shipment quote components, final actual carrier costs separately, and the approved refund allocation version. Do not infer item dimensions or supplier grouping to fabricate an original quote split. |
| **Approval required** | Casaio owner for policy; accountant for invoice/tax treatment. |
| **Status** | **Blocked; no refundable or non-refundable assumption is approved.** |

Scenario prompts for decision:

| Scenario | Choices requiring approval |
|---|---|
| One-unit return from a multi-unit line | No outbound shipping allocation; per-unit proportional share; or supplier shipment-based share. |
| Partial quantity return | Whether to return any portion of the original quote and how to divide it among returned/retained units. |
| Full-order return | Whether the entire quoted charge is refunded, and whether reason or dispatch status changes the outcome. |
| Multiple suppliers/separate parcels | Whether each supplier parcel quote remains traceable and how the combined customer fee is allocated. |
| Wrong, damaged, or defective item | Whether the remedy includes outbound and/or reverse shipping regardless of general return policy. |
| Cancellation before dispatch | Whether any quoted shipping charge can be retained if the carrier has not incurred it, and how that is evidenced. |

### E. Reverse shipping responsibility

| Field | Decision sheet |
|---|---|
| **Decision** | Who pays for return postage/manual pickup for each reason and outcome? |
| **Current behavior** | Reverse pickup is manual initially. No return label/pickup is created and no return shipping cost is included in the refund calculation. |
| **Options** | (1) Customer pays all return shipping. (2) Casaio pays all return shipping. (3) Casaio pays for verified wrong/damaged/defective cases, customer pays for change-of-mind/other cases. (4) Decide case-by-case with a documented admin reason and cap. |
| **Recommendation** | Keep logistics manual and record the actual payer, amount, receipt/reference, parcel tracking (if any), and reason. A reason-based matrix is operationally clear but requires explicit policy approval and professional review; do not infer it from reason codes alone. No supplier deduction should be automatic. |
| **Business impact** | Changes customer cost, remedy expectations, fraud/dispute handling, and Casaio/supplier costs. |
| **Technical impact** | Add a reverse-logistics record distinct from the original Shiprocket estimate; it should capture quote/actual amount, payer, manual reference, status, and audit event. Do not create a reverse pickup integration in this policy phase. |
| **Approval required** | Casaio owner; legal/policy reviewer for customer terms; accountant for treatment of the expense. |
| **Status** | **Blocked; manual operation confirmed, cost responsibility not decided.** |

### F. Inspection outcome and item disposition

| Field | Decision sheet |
|---|---|
| **Decision** | What remedy and financial/inventory outcome follows each inspection finding? |
| **Current behavior** | Inspection is not implemented. Return approval is not inspection. No automatic inventory restock is confirmed as prohibited. Current UI and API do not authorize refunds or record item-received/condition results. |
| **Options** | Record receipt and evidence; then pass, fail, or refer for second review. Outcomes can include refund, replacement, partial remedy, return-to-customer, or unresolved dispute only where approved terms permit. No outcome should silently change stock or supplier earnings. |
| **Recommendation** | Implement an auditable inspection record with item/unit identity, received date, inspector, findings, evidence references, and versioned decision. Separate facts (what was received/observed) from remedy authorization. Failed inspection should go to a reasoned admin/customer review path; never auto-authorize a deduction, write-off, supplier chargeback, or inventory adjustment. Keep all received stock quarantined until a separate authorized disposition; do not automatically restock. |
| **Business impact** | Defines customer remedy and loss allocation for incomplete, substituted, or damaged returns. |
| **Technical impact** | Add immutable inspection events and explicit status transitions; secure evidence; tie each inspection to the exact unit claim. Inventory disposition and refund authorization must be separate audited operations. |
| **Approval required** | Casaio owner/operations; legal/policy reviewer for customer consequences; accountant for financial write-off/credit treatment. |
| **Status** | **Inspection requirement and no auto-restock confirmed; outcome policy blocked.** |

| Inspection case | Decisions needed; no automatic consequence assumed |
|---|---|
| Passed inspection | What evidence constitutes pass? Is the item eligible for an ordinary refund, replacement, or other remedy? Who authorizes exact amount? |
| Failed inspection | Define allowed reasons, customer notice, evidence disclosure, appeal/re-review, and disposition. Failure must not automatically authorize a supplier deduction or inventory write-off. |
| Wrong product returned | Determine whether to pause and contact customer, arrange return of the received item, or apply another approved process. Do not treat it as the ordered item or restock it. |
| Returned item damaged | Distinguish pre-existing defect/transit damage from post-delivery condition and define evidence/review steps. No automatic denial or chargeback. |
| Missing accessories/components | Define whether this affects remedy, how missing components are documented, and whether partial remedy exists. |
| Empty parcel/no item | Record weight/seal/photo evidence if collected; require review and customer communication. No automatic accusation or refund denial. |
| Customer disputes findings | Define a second reviewer/escalation and response process. Preserve original inspection record and append correction/review events instead of overwriting history. |

### G. Refund timing

| Field | Decision sheet |
|---|---|
| **Decision** | At what point may Casaio create the exact refund authorization and submit it to Razorpay? |
| **Current behavior** | There is no return-refund timing behavior. Existing cancellation refund applies to eligible full-order cancellations, not ordinary returns. |
| **Options** | (1) After return approval. (2) After physical receipt. (3) After successful inspection. (4) After successful inspection and explicit admin refund authorization. Provider submission then has its own pending/processed status. |
| **Recommendation** | Because inspection before ordinary refund authorization is already confirmed, do not authorize at approval or mere receipt. Recommended sequence: record receipt → pass inspection or documented exception → admin authorizes an exact immutable amount → transactionally reserve balance/create attempt → submit to provider. Publish no fixed bank-credit date until policy and provider terms are confirmed. |
| **Business impact** | Sets customer expectations and operational workload; a distinction is needed between Casaio authorization and Razorpay/bank completion. |
| **Technical impact** | Separate case approval, item received, inspection result, refund authorized, reserved/submitted, provider pending, provider processed/failed, and case closed. The provider request must begin only after transactionally reserving funds. |
| **Approval required** | Casaio owner/operations; legal/policy reviewer; Razorpay Support for account-specific refund status and timing language. |
| **Status** | **Inspection-before-authorization confirmed. Exact operational service target/provider timing blocked.** |

### H. Supplier commission and earnings

| Field | Decision sheet |
|---|---|
| **Decision** | How do return/refund outcomes change a supplier’s recorded earning, commission, already eligible amount, or externally paid settlement? |
| **Current behavior** | Supplier earnings and settlements are not implemented. `costPerItem` exists on private product data but is not copied to order items; `commissionRatePercent` is on the mutable seller profile. Neither is an immutable order-time transaction basis. |
| **Options** | Record supplier cost at order time and adjust an earning for refunded units; reverse commission proportionally; place disputed amounts on hold; recover only from future earnings; handle already-paid amounts through a separately agreed payable/receivable process. Each is a policy/accounting choice. |
| **Recommendation** | Do not calculate a reversal formula yet. Before earnings launch, freeze per-unit supplier cost and commission rule/version with the order, plus the approved allocation of discount, tax, and outbound shipping. Hold affected earnings while return/inspection/refund is open. Record any approved adjustment as an immutable ledger event tied to unit and refund ID. Do not automatically deduct from unrelated future earnings or create negative balances without explicit terms. |
| **Business impact** | Defines supplier responsibility, cash exposure after settlement, disputes, and whether Casaio or supplier bears return/freight costs. |
| **Technical impact** | Requires a separate supplier earnings ledger and settlement history, return/refund links, holds, reversals, and externally paid reference. It must not be inferred from current catalog/profile values. |
| **Approval required** | Casaio owner and accountant; supplier terms/legal review before applying reversals or negative balances. |
| **Status** | **Blocked; earnings and settlement are not implemented, and no reversal formula is approved.** |

### I. Refund cap and reservation policy

| Field | Decision sheet |
|---|---|
| **Decision** | How much can be refunded in total against one captured payment, and when may reserved balance be released? |
| **Current behavior** | Cancellation reserves a full-order amount under one active attempt. Return cases claim units but do not reserve money. The order’s optional cumulative refunded amount is not a complete ledger. |
| **Options** | Always cap cumulative processed plus all outstanding reservations at verified captured amount; optionally serialize to one refund at a time until provider behavior is confirmed. No policy option permits exceeding captured funds. |
| **Recommendation** | Engineering invariant: use verified captured amount in integer INR paise; transactionally enforce `processed + reserved + new <= captured`. Reserve before the provider call. Treat pending, unknown, and reconciliation-required attempts as reserved. Release only after exact authoritative provider failure and full reconciliation. This is a technical safety requirement, not a customer refund formula. |
| **Business impact** | Prevents Casaio from issuing more than the original payment, but determines operational handling of concurrent requests and unresolved provider status. |
| **Technical impact** | Replace separate cancellation/return paths with one payment-level ledger and transaction; reconcile out-of-band Razorpay Dashboard refunds and historical refund records before releasing capacity. |
| **Approval required** | Technical design can implement the cap; owner approves serialization/exception handling. Razorpay confirms provider constraints. |
| **Status** | **Proposed technical invariant; approval of operational policy and provider behavior pending.** |

## 5. Recommended calculation model (not approved policy)

1. **Use immutable order-time inputs.** Start from the order item’s stored `unitPrice` and quantity; never consult a live product or current coupon. Create one identity for every physical unit `(orderId, itemId, unitIndex)`.
2. **Freeze a versioned discount allocation.** The recommended technical candidate is proportional largest-remainder allocation in integer paise across all eligible physical units, tie-broken by stable item ID/unit index. Persist allocations before fulfillment or at order creation; sequential returns consume their own frozen unit shares without redistribution. Item-targeted discounts should be represented as item-specific snapshots when applied, not reconstructed later.
3. **Apply adviser-approved tax treatment.** Do not derive tax refunds from the current aggregate `taxAmount` until the adviser approves the tax base, discount treatment, line allocation, and credit-note process. Preserve the original tax evidence and calculation version.
4. **Apply owner-approved shipping policy.** Do not add or subtract outbound shipping from the partial product basis until refundability and multi-supplier allocation are decided. Keep customer quote, actual carrier expense, and reverse logistics expense separate.
5. **Calculate in paise and cap transactionally.** Validate safe integer inputs; calculate the exact per-unit approved amount; then reserve payment capacity in the shared order/payment account. No client-supplied amount is authoritative.
6. **Bind amount to inspection and admin authorization.** The frozen provider request references the exact return case, selected units, inspection result, amount breakdown, payment ID, INR currency, receipt, and idempotency key. Later edits create new audit events; they do not mutate the submitted request.
7. **Never infer a financial fact for legacy orders.** Missing capture evidence, unclear prior refunds, aggregate-only tax/discount data, unstable item identity, or a legacy refund-review record means manual accounting/provider reconciliation, not estimated allocation.

This model supports multiple products, suppliers, quantities, and sequential returns while preventing one physical unit from being refunded twice. All partial refund amounts remain blocked until the owner/accountant decisions above are approved.

## 6. Engineering decisions independent of customer-policy assumptions

| Engineering decision | Recommended implementation | Status |
|---|---|---|
| Monetary precision | Store/compute INR paise as safe integers; validate overflow and provider minimum/limits. | **Proposed technical invariant** |
| Immutable order-time basis | Preserve per-unit amount and versioned discount/tax/shipping allocation snapshots; never read current catalog for an old order. | **Proposed; exact allocation content depends on approvals** |
| Captured payment evidence | Persist verified Razorpay payment ID, actual captured amount in paise, currency, and verification source/time from trusted server/provider data. | **Proposed** |
| Payment-level refund authority | One transactional refund account shared by return refunds and full cancellation, with captured, processed, reserved, available, revision, and reconciliation state. | **Proposed** |
| Unit claim/allocation | Bind one immutable financial allocation to each physical unit; allow only one active/consumed refund allocation per unit. | **Proposed; return unit claims already provide a useful starting identity layer** |
| Reserve before provider call | Persist exact attempt, request snapshot, unique receipt and idempotency key before outbound request. | **Proposed; cancellation flow already follows this pattern for its single attempt** |
| Ambiguous outcomes | Keep balance reserved for pending/unknown/reconciliation-required; use provider fetch/webhook reconciliation. Never retry with a fresh key or body. | **Proposed** |
| Append-only events | Record request, admin authorization, provider transitions, reconciliation, and ledger postings as immutable events; make processing idempotent by provider refund/event identity. | **Proposed** |
| Shared cancellation integration | Migrate full cancellation to the same refund account before return refunds are enabled; prevent separate legacy bypass. | **Required architecture; migration/release sequencing to approve** |
| Legacy handling | Classify and reconcile from trustworthy order/provider evidence; leave ambiguous records manual-only; never synthesize missing capture, consent, allocation, or refund facts. | **Proposed** |
| Customer projection | Show requested/under review/approved/inspection/provider pending/processed only from server-authoritative state; never expose provider payloads or private supplier finance. | **Proposed** |
| Supplier finance boundary | Keep supplier earning holds/reversals separate from customer refund provider state; no automatic settlements. | **Proposed; supplier earnings phase remains later** |

## 7. Decisions blocking implementation

### Must be approved by Casaio owner

- Commercial refund basis for an item/unit after a coupon.
- Partial/full outbound shipping refund policy, including supplier shipment allocation and cancellation before dispatch.
- Reverse-shipping payer and any reason-based rule.
- Inspection pass/failure/dispute matrix and customer remedy by reason.
- Exact refund timing after inspection and admin authorization.
- Whether refund submissions are serialized per captured payment until provider/account behavior is confirmed.
- Supplier cost/commission reversal and already-paid settlement treatment before any earnings rollout.

### Must be approved by a qualified Indian tax adviser/accountant

- Actual tax-inclusive/exclusive characterization of prices and invoices.
- Item/unit taxable value and tax allocation method.
- Coupon discount effect on taxable value and partial refunds.
- Credit-note requirements and invoice references for partial/full returns.
- Tax treatment of outbound and reverse shipping.
- Financial record and historical reconstruction requirements.
- Supplier earning/commission tax/accounting treatment.

### Must be confirmed with Razorpay before provider implementation

- Casaio account/payment-method eligibility for partial and multiple refunds.
- `X-Refund-Idempotency` availability and exact account scope/retention semantics.
- Refund status, webhook subscription, event payload/correlation, and reversal/exception behavior.
- Payment-age limit, minimum amount, and merchant balance/funding requirements.
- Provider API support for reconciling all refunds, including out-of-band Dashboard refunds.

## 8. Approval checklist

### Casaio owner

- [ ] Approve product/unit basis after coupon treatment.
- [ ] Approve discount allocation rule and rounding consequences.
- [ ] Decide outbound shipping refunds for partial quantity, one-item, full-order, multi-supplier and pre-dispatch cancellation cases.
- [ ] Decide reverse-shipping responsibility by return reason.
- [ ] Approve inspection outcomes, dispute path and customer remedies.
- [ ] Confirm refund authorization timing and customer status wording.
- [ ] Decide supplier earnings holds/reversal/previously-paid treatment before supplier finance implementation.
- [ ] Approve whether finance operations may reconcile out-of-band refunds and how exceptions are escalated.

### Qualified Indian tax adviser/accountant

- [ ] Confirm tax-inclusive versus tax-exclusive pricing and invoice representation.
- [ ] Specify product/item taxable values and discount allocation for tax.
- [ ] Specify partial-return tax adjustment and required credit-note/invoice references.
- [ ] Specify outbound/reverse shipping tax treatment.
- [ ] Define historical records that can be reconstructed versus manual-only.
- [ ] Review supplier cost, commission, refund reversal and settlement accounting.

### Razorpay confirmation

- [ ] Confirm partial/multiple refund support for Casaio’s enabled methods/account.
- [ ] Confirm idempotency header support and persistence/scope.
- [ ] Confirm refund events/statuses and API reconciliation behavior.
- [ ] Confirm age, minimum amount, balance/funding limits and any method exceptions.

Record approver name, role, date, policy revision, and any conditions in a separate approved decision record. This proposal document should not be edited to imply approval unless the owner/accountant actually approves it.

## 9. Recommended next implementation phase

Do not start the Razorpay return-refund endpoint yet. First complete the approvals above and a read-only inventory of existing orders, cancellation refund attempts, `refundedAmountPaise`, `refundWebhookReview` items, payment reconciliation flags, and return unit claims.

After policy/accounting and Razorpay confirmation, the next technical phase should establish **immutable financial snapshots plus a shared payment-level refund ledger**, initially without enabling provider submissions. It should bring full cancellation and return allocations under one transactional cap, include reconciliation blocks for legacy evidence, and ship deterministic transaction/provider-fake tests. Inspection states and admin amount authorization should be implemented before turning on any partial refund operation.

## 10. Scope and status

- This is a proposed decision sheet; no proposed policy is marked confirmed beyond the list in Section 2.
- No application code or business behavior was changed.
- No Razorpay or Shiprocket contact/API call, refund, shipment, migration, production write, deployment, staging, or commit occurred.
