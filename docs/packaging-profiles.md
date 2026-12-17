# Casaio standard packaging profiles

## Data model

The private Firestore collection `packagingProfiles` contains only the fixed profile IDs `small`, `medium`, and `large`. Casaio administrators configure each profile with its display name, positive length/width/height in centimetres, packaging tare weight in kilograms, maximum supported gross weight in kilograms, active flag, server-written creation/update timestamps, and an incrementing configuration version. No physical measurements are preconfigured in code. A missing or invalid profile is unconfigured and cannot be assigned.

Profile documents are managed through the admin API and are denied to client Firestore reads and writes. Supplier product records in `productPrivate` store only the assigned profile ID and product contents weight. The supplier form never submits profile dimensions or profile configuration.

## Admin workflow

Open **Admin → Packaging Profiles**. Configure all measurements for Small, Medium, and Large, then activate a profile only when Casaio has confirmed the physical measurements and capacity. Saving an existing profile increments its configuration version. An incomplete or corrupt existing version is not silently overwritten.

Admins can also assign or correct a product's profile through the existing product editor. Product create/update APIs verify the selected profile against the server-side document, require an active configured profile, require positive contents weight, and reject an estimated single-unit gross weight (`contents weight + tare`) above the profile maximum.

## Supplier workflow

Approved suppliers select one currently active profile for each physical product and enter the product contents weight in kilograms. The form shows the server-configured dimensions, tare weight, and maximum supported gross weight. A product without a profile remains readable and editable but is not ready for shipping estimation. Suppliers cannot submit custom dimensions or change a profile's central configuration.

## Order snapshots

At new order creation, the server reads the assignment from `productPrivate`, reads the current active profile, and snapshots its ID, name, version, dimensions, tare, max gross, product contents weight, estimated single-unit gross weight, and snapshot timestamp onto the order item. The existing `packageDimensions` field is retained as a compatibility projection of the profile dimensions and estimated gross weight. Historical orders are not rewritten. Existing legacy dimensions are not converted into profiles or treated as a profile snapshot.

Later edits or deactivation of a profile do not rewrite existing order-item snapshots. Every new physical order requires a configured active profile and valid contents weight; missing, inactive, invalid, or overweight profile data blocks order creation before payment.

## Shipment readiness and limits

Shipment drafts copy the profile snapshot from each order item. Readiness rejects missing or invalid profile snapshots, snapshots that do not match the immutable order item, and quantities whose estimated gross weight exceeds the profile capacity. Admins still enter measured outer-parcel dimensions after packing; profile dimensions are not treated as those final measurements.

No combined packing algorithm is implemented. A shipment containing multiple product lines or a quantity greater than one is explicitly marked for admin packing review even when each individual item has a valid profile. The system does not add product dimensions, select a larger profile, or claim that a mixed order fits a single package.

## Not included in this phase

- See [Shiprocket Phase 3 shipping quotes](shiprocket-phase-3.md) for parcel-based estimates.
- Shipment creation, AWB assignment, pickup, label, or other live Shiprocket operations.
- Any migration/backfill for old products or orders.

Before rate integration, Casaio must define packaging rules for combined items and quantities, pickup mapping completeness, declared-value/invoice and tax allocation, a rate-selection policy, and rate quote expiry. Live shipment operations must remain disabled until account configuration and commercial decisions are confirmed.
