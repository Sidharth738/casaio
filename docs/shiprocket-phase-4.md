# Shiprocket Phase 4: supplier shipments with measured parcels

## Internal data model

A Casaio `shipments/{shipmentId}` document remains one supplier shipment for one order. Its `itemIds` and immutable `itemPackageSnapshots` identify the selected packed order lines. New drafts also contain `parcels[]`: one entry for each product unit, with a server-generated stable parcel ID, `orderItemId`, zero-based `unitIndex`, supplier ID, original package-profile snapshot, measurement state, and timestamps. The snapshot keeps profile ID/name/version, original dimensions, tare, contents weight, estimated gross weight and source timestamp.

Admins record each final packed parcel's measured length, width, height and gross weight independently. Each measurement has a server UTC timestamp and admin UID. The previous measurement and replacement are recorded in shipment history. Input guardrails (100 kg per parcel, 300 cm per dimension, 300 kg estimated/measured shipment total, and 30 parcels) are Casaio data-entry safety limits only; they are not Shiprocket or courier limits and require owner review before live booking.

The parent shipment retains supplier/pickup mapping snapshot and version, a minimal operational destination snapshot, provider order/shipment references if later supplied, one master AWB, courier, shipment-level status/timestamps and event/history subcollections. Parcel-specific provider package references and label URLs are optional and must only be written from a verified provider response. A shipment-level tracking event does not set per-parcel carrier status.

`shipmentItemClaims` retains a legacy order-line claim and adds hashed unit-level claims. New draft creation transactionally checks and creates both forms alongside the shipment. This preserves old item-claim protection while ensuring a product unit cannot be claimed twice. A retry after a committed request conflicts on the existing claim rather than creating another shipment. Orders must be active with persisted captured Razorpay status; all selected lines must be packed, have stable IDs and valid package snapshots, and belong to one approved active supplier.

## Legacy records

No historical data migration is performed. A legacy `parcelPackage` is exposed as one legacy parcel only when the shipment has exactly one order line and that order line has quantity one. Other legacy shipments remain readable as line contents but are not expanded into guessed unit parcels and remain blocked from new parcel measurement edits/readiness until reviewed. The old field is retained and is not deleted or rewritten.

## Admin measurement workflow

The admin shipment page lists each parcel, its order item and unit number, original profile snapshot, current measurements, readiness issues, and MPS capability blocker. Admin-only server authorization is required. The measurement endpoint rechecks the shipment draft, captured/non-cancelled order, packed item, supplier ownership/approval, current pickup mapping/version and measurement bounds inside a transaction. Suppliers cannot write admin measurements. Readiness remains false until every expected unit has one valid measurement and all other shipment requirements are satisfied.

The measurement limits are conservative Casaio input bounds, not inferred provider constraints. No final parcel dimensions are derived by adding product dimensions. Gross parcel weight must be at least the product contents weight. The shipment's estimated and actual freight amounts never change the customer-paid checkout shipping estimate or order total.

## Shiprocket MPS capability and booking

The code does not send an MPS order payload, create provider orders, assign AWBs, request pickups or create labels. Multi-parcel shipments carry `mps_not_verified` and are not ready for provider booking. There is no fallback to one combined parcel or separate supplier shipments. Existing provider mutation methods remain behind the independent `SHIPROCKET_OPERATIONS_ENABLED` gate; this phase does not change either Shiprocket environment switch.

Shiprocket's [official support article on Multi-Packet Shipment](https://support.shiprocket.in/support/solutions/articles/152000000706-what-is-multi-packet-shipment-how-to-create-it-) says activation requires MPS training and account enablement. It describes one master AWB and individual package labels. Public API documentation available for review did not establish an MPS order-creation payload, per-package response references/labels, or package-to-master-AWB tracking event contract. Do not infer API support from the dashboard workflow.

Before an MPS adapter can be enabled, obtain written confirmation from Shiprocket for Casaio's account covering: MPS activation, the supported API operation and exact request/response schema, package label retrieval, shipment/package identifiers, master-AWB tracking and webhook event semantics, cancellation/retry behavior, and account/courier constraints. Store provider references only when returned by that confirmed API. Tracking remains attached to the parent shipment/master AWB unless Shiprocket confirms package-specific tracking.

## Readiness and remaining business decisions

Physical parcel readiness is distinct from provider booking readiness. Commercial declared value, tax/discount allocation, invoice/subtotal inputs and actual freight treatment remain unconfirmed and continue to block booking. Shipping charged to the customer remains the saved Phase 3 quote. No additional customer shipping charge, payment, supplier earning or transfer is created by this workflow.

## Tests

Unit and route tests use mocked provider/client behavior and make no live Shiprocket calls. `tests/shipment-drafts.emulator.test.mjs` exercises actual Admin SDK Firestore transactions for overlapping draft requests, unit claims, atomic failure, separate suppliers, and correction/reconciliation contention. Run it with `firebase emulators:exec --project demo-casaio-rules --only firestore "tsx --test tests/shipment-drafts.emulator.test.mjs"`; it requires the configured loopback Firestore emulator and creates/deletes uniquely named fixtures. Firestore rules are not weakened. Admin SDK server routes still require explicit authorization because Admin SDK operations bypass rules.
