# Shiprocket Phase 2: Shipment readiness

## Package data and snapshots

Product package measurements are optional private product data stored in `productPrivate/{productId}`. Suppliers can submit or correct measurements only for products they own and only while their seller profile is approved. Admins can inspect and correct the same fields from the product editor. Weight is in kilograms (`weightKg`); length, width, and height are in centimetres (`lengthCm`, `widthCm`, `heightCm`). If supplied, all four values must be finite and greater than zero. The measurements describe one packed product unit and do not include an inferred shipment carton.

At checkout, the trusted server reads the package information from `productPrivate` and snapshots it into each new order item. Existing order items are not rewritten; historical items without snapshots remain displayable but block physical shipment readiness. Later product edits do not alter the order snapshot.

Shipment drafts hold immutable per-item package snapshots and one supplier ID. A Firestore transaction creates one claim per order item, preventing an item from being claimed in another draft. One draft may group multiple items from its supplier; items for different suppliers require separate drafts. An administrator records the outer parcel weight and dimensions after packing, including all packaging materials. The system never derives final parcel dimensions by summing individual product dimensions. Measured parcel weight cannot be below the known combined content weight.

For the current per-unit parcel model and backward-compatible treatment of these legacy single-parcel drafts, see [Shiprocket Phase 4](shiprocket-phase-4.md). New drafts use a separate parcel per unit and unit-level claims; this Phase 2 section describes the older stored shipment shape only.

## Readiness and current limitations

The admin shipment screen reports missing item data/package snapshots, supplier pickup mapping, invalid delivery address, or invalid parcel measurements. It separates physical readiness from provider shipment readiness. Shipment readiness remains blocked until Casaio approves how split-supplier shipment declared values, shipping charges, discounts, tax, HSN/invoice fields, and order totals should be allocated. No provider shipment mutation is exposed and `SHIPROCKET_OPERATIONS_ENABLED` remains `false`.

Shiprocket's published API documentation describes order creation fields including a registered pickup location, delivery/customer data, item lines, prepaid/COD method, subtotal, weight in kg, and dimensions in cm; the documented minimum package dimensions are greater than 0.5 cm and weight greater than zero. It describes rate lookup using pickup/delivery postcodes and package weight, with dimensions and declared value as additional rate inputs. The documentation also lists price, tax, discount, shipping charge, HSN and subtotal fields, but Casaio has not approved the business allocation/invoice treatment for split shipments. Confirm exact requirements against the Casaio account and current Shiprocket API version before enabling operations. See [Shiprocket API documentation](https://apidocs.shiprocket.in/).

## Owner and adviser decisions before enabling operations

- Confirm how order-level discounts and taxes are allocated across supplier shipments and order lines.
- Confirm declared value, HSN/invoice data and the subtotal Shiprocket should receive for each split shipment with the business owner and qualified tax adviser.
- Confirm whether Casaio or a supplier is responsible for packaging standards and who verifies measured parcel data.
- Confirm serviceability, courier rates and package restrictions for Casaio's active pickup locations and delivery postcodes.
- Confirm account-level pickup location, courier, payment and API settings with Shiprocket. This code does not validate dashboard/account configuration.
