# Casaio Phase 5.3 — Customer Returns Architecture and Data Model Design

**Purpose:** Read-only architecture and implementation plan. No application behavior is changed by this document.

## 1. Current architecture

### Orders, items, and price snapshots

`src/types/order.ts` defines `Order` and `OrderItem`. New item rows receive a stable server-generated `itemId`; legacy rows may not have one. Items preserve product, variant, supplier, quantity, and unit/line price data. Package/profile data is copied onto new order items for later shipment use. The order has order-level `OrderPricing` (`subtotal`, `discountAmount`, `shippingFee`, `taxAmount`, `totalAmount`, and optional `payableItemsTotal`, `taxRate`, `preTaxAmount`). It does not currently persist a per-unit allocation of coupon discount, tax, or outbound shipping.

`src/app/api/orders/create/route.ts` uses `prepareNewOrderItems` and calls `calculateAuthoritativePricing` from `src/lib/orders/checkout-validation.ts`. The pricing helper stores tax extracted from the tax-inclusive payable item amount, with coupon discount and shipping kept at order level. Consequently, a future partial item refund cannot safely infer a legally or commercially correct amount solely from the item’s current `unitPrice`.

`src/app/(customer)/account/orders/page.tsx` and `src/app/(customer)/account/orders/[orderId]/page.tsx` render customer order history/details. The detail page displays shipment tracking and whole-order cancellation/refund status. There is no customer return request UI or item-level return status.

### Delivery evidence

The authoritative delivery source is a `CasaioShipment` in `src/types/shipment.ts`, grouped by order and supplier. New shipment records may contain per-unit parcels and immutable package snapshots. `carrierConfirmedDeliveredAt` is populated only by the authenticated carrier webhook workflow; `providerDeliveryTimestamp` is preserved verbatim because the provider timezone semantics are not established.

`POST /api/delivery/tracking-webhook` in `src/app/api/delivery/tracking-webhook/route.ts` validates the configured webhook token, normalizes the event, requires an unambiguous exact AWB match, rechecks the AWB inside a transaction, deduplicates events, and applies the event using `applyShiprocketEvent` in `src/lib/shipments/shiprocket-events.ts`. That helper records Casaio’s received time as the carrier-confirmed delivery instant. Corrections/return-to-origin and other exceptional transitions can set `reconciliationRequired`; a correction can remove the delivery marker. Return eligibility must therefore fail closed unless the current shipment is `delivered`, has a valid `carrierConfirmedDeliveredAt`, and has no unresolved reconciliation. Do not calculate eligibility from supplier-maintained `OrderItem.trackingDetails.deliveredAt` or order-level status.

One order may have multiple supplier shipments, so each item/unit’s window must be tied to the shipment that contains it. `src/lib/shipments/customer-projection.ts` is a customer-safe projection, and `src/app/api/orders/[orderId]/shipments/route.ts` checks the signed-in customer’s order ownership before returning it. The supplier fulfillment route can set a supplier-reported delivered timestamp; this is useful operationally but is not carrier evidence.

Shiprocket return pickup/label behavior is not implemented. The shipment model still marks multi-parcel booking capability as unverified (`mps_not_verified`), and live shipment operations remain disabled. Do not make return pickup depend on an assumed Shiprocket feature.

### Existing cancellation and refund workflows

The current customer cancellation endpoint is `src/app/api/orders/[orderId]/cancel/route.ts`, with eligibility helpers in `src/lib/orders/cancellation-eligibility.ts`, `src/lib/orders/cancellation-refund.ts`, and `src/lib/orders/cancellation-cod.ts`. This is a whole-order, pre-supplier-work cancellation workflow, not a return workflow. Current admin cancellation is separate: `src/app/api/admin/orders/[orderId]/cancel/route.ts`, `src/app/api/admin/orders/cancellations/route.ts`, `src/lib/orders/admin-cancellation.ts`, and the admin cancellations page. The Phase 5.2.1 report and current implementation supersede the earlier Phase 5.2 report’s statement that no admin cancellation workflow existed.

For a captured Razorpay order, `reserveCancellationRefundAttempt` in `src/lib/payment/refund-attempts.ts` transactionally reserves one durable full-order attempt under `orders/{orderId}/refundAttempts/{attemptId}`. It freezes amount in paise, INR, provider request body, and idempotency key. The cancellation endpoint checks provider payment/refund state before submission and reuses the same attempt after uncertainty. The signed Razorpay webhook in `src/app/api/payment/webhook/route.ts` routes durable refund events through `transitionRefundAttempt`; verified processed evidence can complete cancellation and inventory restoration. Provider errors and ambiguous outcomes remain pending/reconciliation states. The admin reconciliation route is read/reconcile-only, not a refund submission workflow.

Current durable attempt states are `not_submitted`, `submission_unknown`, `provider_identified`, `succeeded`, and `failed` in `src/types/order.ts`. The order payment model includes a cumulative confirmed `refundedAmountPaise` and a single `activeRefundAttemptId`; there is no persisted captured amount and no general order-wide reservation ledger for multiple partial refunds. Partial legacy refund webhooks are stored in server-only `refundWebhookReview` records and do not automatically create another refund. Review events must never be interpreted as permission to issue a new refund.

### Security and existing policy

`firestore.rules` denies browser writes to order documents and denies access to shipment records and nested tracking events. Server Admin SDK routes bypass Firestore Rules, so every route must independently authenticate and authorize. Existing order reads allow the customer owner or admin; supplier access is through server-side scoped APIs, not shared order document reads. Storage has its own policy-acceptance and ownership rules; no return-evidence storage path currently exists.

The public `/returns-refunds` page (`src/app/(shop)/returns-refunds/page.tsx`) says eligibility, return-shipping responsibility, exchanges, and refund timing are not yet specified and asks customers to contact Casaio before making arrangements. A seven-day return window is confirmed for this planned feature, but it is not currently enforced by code or fully described by the published policy.

## 2. Proposed data model

Use server-owned records and preserve order/shipment snapshots. Do not mutate historical orders to manufacture missing identifiers, delivery evidence, payment amounts, or return eligibility.

### Top-level `returnRequests/{returnId}`

Use a top-level collection for an admin queue and customer-scoped queries. Required fields should include:

- `schemaVersion`, `returnId`, `orderId`, `orderNumber`, `customerId`.
- `state`, monotonically increasing `stateVersion`, and `createdAt`/`updatedAt` as Firestore server timestamps.
- A server-recorded `policyRevision` and a customer request idempotency key/hash. The client never supplies authoritative revisions or timestamps.
- A bounded `reasonCode` and optional validated description; no payment credentials or unnecessary personal data.
- Server-computed eligibility evidence: shipment ID, exact order item/unit reference, carrier event/delivery marker reference, and the delivery timestamp used. Preserve enough provenance to explain later decisions.
- Decision actor, decision timestamp, and reason when approved/rejected; append corresponding immutable events rather than overwriting history.
- Optional `closedAt` only after all item and financial work is terminal.

Do not put a duplicate copy of full shipping addresses or payment secrets in a return record. Read the minimum snapshot required from the order/shipment under server authorization.

### `returnRequests/{returnId}/items/{allocationId}`

Represent each claimed physical unit separately for reliable partial-quantity accounting. Fields: `orderItemId`, `unitIndex`, `productId`, `variantSku`, supplier ID snapshot, shipment ID, optional parcel ID, item title/SKU/price snapshot, and `deliveryEvidenceRef`. Keep quantity at one per allocation. Store item state/version separately only if different units can progress independently; otherwise use the return case’s state for selected units. Do not depend on `itemId` for legacy records: legacy lines without stable item identity need a careful migration/identity rule or manual review, never a guessed match.

### Unit claims and audit events

Use a deterministic server-side claim document such as `returnUnitClaims/{hash(orderId,itemIdentity,unitIndex)}`. A Firestore transaction claims all selected units atomically and rejects requests that exceed purchased quantity after accounting for active/approved or completed claims. Claims point to the return case and have explicit terminal/released status. Release is allowed only through an authorized terminal transition, transactionally with the case and its audit event. This prevents simultaneous customer submissions from returning the same unit twice.

Use `returnRequests/{returnId}/events/{eventId}` as append-only transition history: actor UID/role, prior and next states, reason/evidence references, state version, and server timestamp. Clients cannot create or edit events. Events should not contain unrestricted raw request payloads or secrets.

### Refund records

Do not build a parallel refund API or ledger. Extend/reuse the existing order-scoped refund attempt/reconciliation model only after its current single full-order cancellation assumptions are redesigned for multiple partial amounts. A return refund attempt should freeze the return ID, amount in integer paise, INR currency, captured payment ID, request body, idempotency key, and provider identifiers/state. Serialize reservations per order/payment in a server-only transaction so simultaneous returns cannot exceed the confirmed captured balance.

The current `OrderPayment` lacks `capturedAmountPaise` and supports one active cancellation attempt pointer, so partial refund support needs a reviewed order-wide ledger or equivalent transactionally enforced balance record. Do not backfill a captured amount by assumption. Populate it only from existing trusted, verifiable capture evidence or require reconciliation for older records. Maintain separate confirmed refunded amount and outstanding reserved amount; `pending`, `submission_unknown`, and provider-identified attempts reserve balance until authoritative provider evidence resolves them.

### Indexing and retention

Likely queries: customer’s cases ordered by creation time, admin queue by state and creation time, and case lookup by order. Add only composite indexes required by actual query implementation to `firestore.indexes.json`. Unit claims use deterministic document IDs and need no query index. Define retention/deletion rules with the owner/privacy reviewer before storing customer descriptions or evidence. No retention period is confirmed today.

## 3. Return state machine

Smallest useful case lifecycle:

`requested → under_review → approved | rejected`

For approved cases, add the chosen logistics/inspection stages only after the business process is confirmed:

`approved → return_in_transit → received → inspection_passed | inspection_failed → refund_pending → refunded → closed`

If Casaio confirms pickup scheduling, `pickup_scheduled` may precede `return_in_transit`; otherwise do not expose a state that assumes Casaio arranges collection. `inspection_failed` must end in a documented disposition/review state, not an automatic refund or restock. A customer withdrawal state may be added only with a defined cutoff and race handling.

| Transition | Authorized actor and checks | Inventory/payment effect | Audit |
|---|---|---|---|
| Submit → `requested` | Authenticated order owner; selected units belong to the order, delivered by trusted shipment evidence, within server-computed window; unit claims acquired atomically | None | Create case, unit claims, and event in one transaction |
| `requested` → `under_review` | Admin; state-version compare-and-set | None | Record actor and review start |
| `under_review` → `approved` / `rejected` | Admin; reason required; evidence and published policy checked | No refund or stock change | Immutable decision event; release unit claims only on a terminal rejection under transaction |
| `approved` → logistics states | Authorized operator or authenticated carrier integration with validated references; no customer-supplied status | None | Record shipment/pickup/tracking evidence; provider-supported flow must be confirmed |
| logistics → `received` | Authorized Casaio staff/admin with receipt evidence | No automatic restock/refund | Record received time and actor |
| `received` → inspection result | Authorized reviewer; documented checklist/reason | Passed goods may be marked eligible for restock; failed goods remain quarantined/manual review | Immutable inspection event |
| `inspection_passed` → `refund_pending` | Admin initiates an authorized refund request; server computes amount and reserves balance | Reservation only; no balance marked refunded | Freeze refund attempt and event transactionally |
| `refund_pending` → `refunded` | Verified Razorpay response/webhook/reconciliation matched to frozen attempt | Update confirmed refunded balance only once | Deduplicated provider evidence and attempt transition |
| `refunded` → `closed` | Server verifies return disposition and refund terminal state | No new financial action | Close event; preserve full history |

Reject invalid transitions and stale state versions. Customer may submit and view their own case; suppliers must not approve, reject, inspect, or set refund amounts. If supplier visibility is approved, show only the minimum case/item data for that supplier’s assigned item and provide a response/evidence channel—not control of the customer’s remedy. Admin authority must use the existing active admin authorization pattern.

## 4. Seven-day eligibility logic

1. Determine the exact purchased unit and its shipment using trusted order/shipment records. A unit in a multi-supplier order uses its own shipment’s delivery time, not the latest or earliest order-wide shipment date.
2. Require shipment status `delivered`, a valid `carrierConfirmedDeliveredAt`, and `reconciliationRequired !== true`. If correction removed the marker, evidence conflicts, shipment linkage is ambiguous, or legacy records lack a trustworthy shipment event, return “manual review/not automatically eligible.” Never substitute supplier tracking or `OrderStatus.delivered`.
3. The intended window is 168 elapsed hours, but automatic eligibility remains disabled until Shiprocket confirms the provider delivery timestamp's meaning and timezone. `carrierConfirmedDeliveredAt` currently records Casaio webhook receipt time, which is not necessarily the physical delivery instant. Do not substitute it automatically; missing or unverified time semantics result in `manual_review`.
4. Persist the evidence timestamp and calculation version with the case. The browser sends only item/unit identifiers and reason; it cannot send delivery time or an eligibility boolean.
5. Use a server timestamp captured once at request acceptance and an inclusive/exclusive boundary defined in policy. Recommended boundary: accept if `requestAcceptedAt < deliveredAt + 168h`; the exact endpoint behavior should be owner-approved and consistently tested.
6. If a valid request reaches the server before expiry, keep it eligible through later review even if the window expires while Casaio is processing it. Record acceptance time transactionally. This prevents administrative delay from defeating a timely request.
7. A tracking correction or return-to-origin after submission should move the case to `evidence_review`/manual hold; it must not silently erase the request or automatically refund/reject it.

## 5. Refund integration and financial integrity

- All amounts come from server-side order/payment records and confirmed refund policy. Use integer paise and INR, validate safe integers, and never accept a client amount.
- Introduce per-unit refundable allocation only after accountant/owner decisions for coupon discount, inclusive GST, and outbound shipping. Current order records have line prices but order-level discount/tax/shipping; allocation is not unambiguous. A possible calculation is proportional allocation of merchandise discount across eligible item units in paise with deterministic remainder distribution, but this is a proposal, not current behavior or an approved tax rule.
- Ensure aggregate committed refunds plus pending/unknown reservations never exceed the verified captured payment. Reserve the amount and create the immutable attempt atomically. Provider submission and webhook may race; both must converge through the same attempt ID and terminal-transition helper.
- Reconcile the captured payment and existing refunds before any new provider submission. Unknown provider state, missing captured amount, existing unmatched refund, legacy review event, or payment reconciliation flag blocks automatic refund submission.
- Duplicate customer requests and admin clicks reuse the same return/refund attempt. Do not create a second attempt because a browser timed out. Do not treat a client callback as proof of processed refund.
- Only signature-verified webhook or independently verified provider status can mark an attempt processed. Deduplicate events and prevent late failure from downgrading processed evidence. Handle provider reversal/dispute semantics only after Razorpay confirms the relevant event contract; current modeled refund states are pending/processed/failed and do not include reversal.
- `refundWebhookReview` entries from the legacy partial-refund path are investigation records, not authorization to submit another refund. Require provider reconciliation before they affect available balance.
- Preserve the current full-order cancellation path for eligible cancellations. Return refunds are item/quantity scoped and must not mark the entire order cancelled or restore all order inventory.

## 6. Inventory and supplier interactions

- A submitted request does not reduce sellable stock and does not restock anything.
- Approval and transit do not restock. On receipt, quarantine pending inspection.
- Only after an authorized inspection marks a unit passable and an explicit business disposition authorizes resale may inventory be incremented. Use the original product/variant and supplier association, validate that the SKU/variant still exists, and transact against current inventory. Failed or damaged goods remain quarantined/write-off/manual disposition; never automatically restock from a delivery scan.
- Supplier identity, item assignment, and outbound shipment are snapshotted from the original order. Keep return allocations linked to the relevant supplier and shipment even if product or supplier configuration later changes.
- Owner decision required: whether suppliers receive case visibility, may submit evidence, or must approve. Recommended boundary is no supplier veto over customer eligibility or refunds; Casaio admin owns decisions. This requires business confirmation.
- Return shipping/pickup remains undefined. Shiprocket return pickup capability, account activation, rates, reverse AWB flow, and multi-supplier reverse logistics need provider/account confirmation. Do not assume outbound shipment capabilities imply reverse pickup support.

## 7. Security and authorization

- Use authenticated server routes for create/read/transition. Verify Firebase identity and current policy acceptance using existing `server-auth` conventions; verify `orders/{orderId}.customerId` for customer operations. Return not-found for unowned orders where that is the existing privacy pattern.
- Admin operations require the existing active admin role/session helper on every API request. Do not trust hidden UI controls.
- A supplier, if granted limited access, must be active/approved and match each selected order-item assignment. Never expose shared full order documents, other suppliers’ lines, customer payment data, or internal notes.
- Firestore Rules should deny direct client writes to return cases, claims, events, refunds, and financial fields. Admin SDK bypasses rules, so validate all IDs, state transitions, reason lengths, quantities, and ownership in the server transaction.
- Enforce unit uniqueness and state-version compare-and-set in a Firestore transaction. Atomicity should cover case creation, all unit claims, and initial event. For transitions, atomically update state, event, claims, and any refund reservation as applicable.
- Return evidence uploads are not currently supported. If approved, add a dedicated user-owned path, restrictive content types/size, immutable object IDs, server ownership validation, and no client write access to return metadata. Review malware handling, access, retention, and deletion with privacy/security owners before launch.
- Customer projections should whitelist fields. Do not return internal fraud notes, supplier contact/address, payment secrets, webhook payloads, or admin-only financial reconciliation details.

## 8. Decision register

| # | Decision | Why it matters | Suggested default (not approved policy) | Confirmation needed |
|---|---|---|---|---|
| 1 | Calendar days or 168 hours; exact start and cutoff | Determines eligibility at boundaries and DST/local-time behavior | 168 elapsed hours is the intended calculation; keep automated eligibility disabled until a trustworthy provider delivery-time source and timezone are verified | Owner and legal/policy reviewer; verify carrier timestamp semantics with Shiprocket |
| 2 | Partial quantity returns | Determines per-unit claims and partial refund math | Allow only selected, unreturned units if policy permits | Owner |
| 3 | Eligible reasons | Controls evidence and remedies | Define a closed list plus “other” with explanation | Owner/legal reviewer |
| 4 | Defective/damaged/wrong item process | May require photos, replacement, or different timelines | Separate reason codes and manual review | Owner/legal reviewer |
| 5 | Return shipping responsibility | Affects customer charge and refund total | Do not charge/commit until policy is explicit | Owner and shipping provider |
| 6 | Reverse pickup via Shiprocket | Determines integration and serviceability | Keep manual operations until feature/account capability verified | Owner and Shiprocket Dashboard/Support |
| 7 | Supplier approval/visibility | Affects privacy, timing, and potential conflict of interest | Supplier may provide evidence but Casaio decides | Owner |
| 8 | Mandatory inspection before refund | Controls refund timing and fraud/condition checks | Require receipt and recorded inspection for ordinary returns; define defect exception | Owner/legal reviewer |
| 9 | Refund outbound shipping | Changes partial/full refund amount | No automatic assumption | Owner and accountant |
| 10 | Discount and inclusive-tax allocation | Current order stores these mostly at order level | Deterministic proportional allocation only after professional approval | Qualified accountant/tax adviser and owner |
| 11 | Restocking/disposition | Determines inventory truth and supplier impact | Quarantine until inspection; restock only after explicit pass/disposition | Owner and operations |
| 12 | Non-returnable product categories | Changes eligibility and customer policy | No category exclusion until defined and reviewed | Owner/legal reviewer |
| 13 | Refund completion and customer communication target | Avoids unsupported timing promises | Show provider-pending status; publish no fixed timing without confirmation | Owner, Razorpay and policy reviewer |
| 14 | Provider reversal/dispute handling | Prevents incorrectly treating reversed refunds as final | Manual reconciliation until provider event semantics are verified | Razorpay Support/finance |
| 15 | Return evidence and retention | Images/descriptions may contain personal data | No uploads in first phase unless owner approves controls | Owner/privacy reviewer |

These are operational questions, not legal conclusions. Policy wording and market-specific requirements need appropriate professional review.

## 9. Phased implementation roadmap

1. **Policy and accounting decisions:** Resolve the decision register, have refund allocation reviewed by a qualified accountant/tax adviser, and confirm reverse logistics/refund provider behavior. Update the public Returns & Refunds policy before exposing a request form.
2. **Server domain model:** Add versioned return types, eligibility/state transition helpers, deterministic unit identity rules for legacy rows, unit claims, append-only events, and transaction-level concurrency/idempotency. No refund submission in this phase.
3. **Customer request/read APIs:** Add ownership-checked submit/list/detail APIs and customer UI. Persist server-computed delivery evidence. Enforce per-unit limits. No client writes to Firestore.
4. **Admin review queue:** Add active-admin-only queue and compare-and-set approve/reject actions with reason/audit. Add only supplier response/visibility if explicitly decided.
5. **Logistics and inspection:** Implement manual receipt/inspection workflow first if needed. Add Shiprocket reverse pickup only after capability/account confirmation. Preserve per-supplier separation.
6. **Refund ledger integration:** Redesign existing single full-cancellation attempt assumptions into a single order-wide captured/refunded/reserved balance with immutable attempts and webhook/reconciliation convergence. Gate submission on approved refund allocation rules. Do not automate legacy review records.
7. **Inventory disposition and rollout:** Add explicit inspection-based restock/quarantine accounting, migration only for safe identities with dry-run/approval, staged feature flag, operational runbook, alerts, and reconciliation reporting. Historical orders without authoritative evidence stay manual-review-only.

## 10. Testing plan and risks

### Domain and eligibility tests

- Exact time boundaries, UTC behavior, malformed/missing timestamps, and request accepted just before expiry.
- Separate supplier shipments with different delivery instants; one undelivered shipment does not block another eligible item.
- Supplier-reported delivery and order status alone never qualify.
- Tracking correction, return-to-origin, unresolved reconciliation, duplicate/out-of-order event, missing AWB/parcel, and ambiguous legacy shipment all fail closed or enter manual review.
- Legacy lines without `itemId` cannot collide or be guessed; historical COD remains readable but return/refund eligibility follows current confirmed policy and evidence availability.

### Authorization, state, and concurrency

- Customer ownership, unowned order, inactive session/current policy behavior, supplier isolation, admin role denial, and safe field projection.
- Duplicate same-key submissions return the same case; distinct requests cannot claim the same unit; selected quantity cannot exceed purchased units less existing claims.
- Transaction retries and simultaneous admin decisions use state-version compare-and-set; exactly one transition/event wins.
- Invalid transitions, client-supplied amount/time/revision/status, direct Firestore writes, and cross-user file access are rejected.
- Firestore Rules emulator tests prove all return/refund/claim/event writes and unauthorized reads are denied; separately test server route authorization because Admin SDK bypasses Rules.

### Refund and inventory

- Integer paise, discount remainder, shipping/tax policy allocation, captured-balance cap, simultaneous reservations, idempotency after timeout, provider pending/unknown/failure/processed, duplicate and out-of-order webhook events, and webhook/API race.
- Legacy `refundWebhookReview`, unresolved payment reconciliation, and missing captured amount prevent automatic submission.
- Full cancellation remains separate; return partial refunds do not cancel the order or restore all inventory.
- No restock on request/approval/receipt; inspection pass plus approved disposition increments correct variant once; damaged/rejected items remain quarantined; duplicate inspection event cannot double-increment stock.

### Principal risks

- Delivery time currently records Casaio webhook receipt time; automated return eligibility must remain disabled until provider event semantics/timezone are verified.
- Existing prices do not define a partial refund allocation for order-level discount, tax, and shipping.
- Current refund data model is designed around one full-order cancellation attempt, not concurrent partial refunds.
- Provider refund idempotency scope, partial refund sequence, reversal events, and return pickup support require provider confirmation.
- Historical order items may lack stable IDs, captured amount evidence, shipment/parcel links, or carrier-confirmed timestamps; do not promise automatic eligibility for these records.
- Public return terms are incomplete. Technical implementation must not silently create a customer promise that policy has not approved.

## Current conclusion

Casaio currently supports whole-order cancellation/refund handling and carrier shipment tracking, but no customer return-request lifecycle, per-item eligibility, inspection, reverse logistics, or partial return refund workflow. The safest next step is to resolve the policy/accounting/provider decisions, then implement server-owned per-unit claims and an auditable return case before integrating refund submission. No code changes, migrations, provider calls, or production actions are part of this design phase.
