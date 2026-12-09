import type { Order } from '@/types';
import type { CasaioShipment, ShipmentParcel, ShipmentReadiness, ShipmentReadinessIssue, SupplierPickupMapping } from '@/types/shipment';
import { isIndianPinCode, normalizeIndianMobileNumber } from '@/lib/address/india-validation';
import { isValidPackagingProfileSnapshot } from '@/lib/products/packaging-profiles';
import { inspectLegacyShipmentParcel, MAX_PARCELS_PER_SHIPMENT, MAX_SHIPMENT_GROSS_WEIGHT_KG, validateMeasuredParcel } from '@/lib/shipments/parcel-model';
import { getShiprocketMpsCapability } from '@/lib/shiprocket/mps-capability';

export function getShipmentReadiness(
  order: Order | null,
  shipment: CasaioShipment,
  currentMapping: SupplierPickupMapping | null,
): ShipmentReadiness {
  const issues: ShipmentReadinessIssue[] = [];
  if (!order || order.id !== shipment.orderId || !Array.isArray(order.items) || !shipment.itemIds?.length) {
    issues.push({ code: 'missing_order_item_information', message: 'Order or selected order items are unavailable.' });
  }
  if (order && (order.payment?.method !== 'razorpay' || order.payment.status !== 'captured' || order.payment.reconciliationRequired ||
      order.orderStatus === 'cancelled' || order.cancellationStatus === 'completed')) {
    issues.push({ code: 'order_not_fulfillable', message: 'Only a non-cancelled order with persisted captured Razorpay payment may be shipped.' });
  }
  const shipmentItemIds = Array.isArray(shipment.itemIds) ? shipment.itemIds : [];
  const orderItems = Array.isArray(order?.items) ? order.items : [];
  const items = shipmentItemIds.map((itemId) => orderItems.find((item) => item.itemId === itemId));
  if (items.some((item) => !item) || items.some((item) => !item?.itemId || item.sellerId !== shipment.supplierId || item.fulfillmentStatus !== 'packed')) {
    issues.push({ code: 'missing_order_item_information', message: 'Items must have stable IDs, belong to this supplier, and be packed.' });
  }

  const rawSnapshots = Array.isArray(shipment.itemPackageSnapshots) ? shipment.itemPackageSnapshots : [];
  const snapshots = rawSnapshots.filter((entry) => Boolean(entry) && typeof entry === 'object');
  if (snapshots.length !== shipmentItemIds.length || snapshots.length !== rawSnapshots.length || new Set(snapshots.map((entry) => entry.itemId)).size !== snapshots.length) {
    issues.push({ code: 'missing_order_item_information', message: 'Shipment item package snapshots do not match the selected order items.' });
  }
  const expected = new Map<string, { contentsWeightKg: number; estimatedGrossWeightKg: number; profileId: string; profileName: string; profileVersion: number; lengthCm: number; widthCm: number; heightCm: number; tareWeightKg: number; snapshotAt: string }>();
  for (const itemId of shipmentItemIds) {
    const snapshot = snapshots.find((entry) => entry.itemId === itemId);
    const orderItem = orderItems.find((item) => item.itemId === itemId);
    if (!snapshot || !Number.isSafeInteger(snapshot.quantity) || snapshot.quantity <= 0 || !orderItem || snapshot.quantity !== orderItem.quantity) {
      issues.push({ code: 'missing_order_item_information', message: 'An item package snapshot or valid quantity is missing.', itemId });
      continue;
    }
    const profile = snapshot.packagingProfileSnapshot;
    if (!snapshot.packageDimensions) {
      issues.push({ code: 'missing_package_information', message: 'This order item has no original product package snapshot.', itemId });
      continue;
    }
    if (!isValidPackagingProfileSnapshot(profile) ||
        !orderItem.packagingProfileSnapshot || orderItem.packagingProfileSnapshot.profileId !== profile.profileId ||
        orderItem.packagingProfileSnapshot.configurationVersion !== profile.configurationVersion ||
        orderItem.packagingProfileSnapshot.snapshotAt !== profile.snapshotAt ||
        snapshot.packageDimensions.weightKg !== profile.estimatedGrossWeightKg ||
        snapshot.packageDimensions.lengthCm !== profile.lengthCm || snapshot.packageDimensions.widthCm !== profile.widthCm ||
        snapshot.packageDimensions.heightCm !== profile.heightCm) {
      issues.push({ code: 'missing_packaging_profile', message: 'This item is missing a valid immutable package-profile snapshot.', itemId });
      continue;
    }
    for (let unitIndex = 0; unitIndex < snapshot.quantity; unitIndex += 1) {
      expected.set(`${itemId}\0${unitIndex}`, {
        contentsWeightKg: profile.productWeightKg,
        estimatedGrossWeightKg: profile.estimatedGrossWeightKg,
        profileId: profile.profileId,
        profileName: profile.profileName,
        profileVersion: profile.configurationVersion,
        lengthCm: profile.lengthCm,
        widthCm: profile.widthCm,
        heightCm: profile.heightCm,
        tareWeightKg: profile.tareWeightKg,
        snapshotAt: profile.snapshotAt,
      });
    }
  }

  let parcels: ShipmentParcel[] = [];
  if (Array.isArray(shipment.parcels)) {
    parcels = shipment.parcels;
    if (!parcels.length || parcels.length > MAX_PARCELS_PER_SHIPMENT || parcels.length !== expected.size) {
      issues.push({ code: 'missing_order_item_information', message: 'Shipment parcel count does not match the captured order-item quantities or exceeds Casaio’s configured limit.' });
    }
    const seen = new Set<string>();
    const seenParcelIds = new Set<string>();
    let measuredWeight = 0;
    for (const rawParcel of shipment.parcels) {
      if (!rawParcel || typeof rawParcel !== 'object') {
        issues.push({ code: 'missing_order_item_information', message: 'Shipment contains an invalid parcel record.' });
        continue;
      }
      const parcel = rawParcel;
      const key = `${parcel.orderItemId}\0${parcel.unitIndex}`;
      const source = expected.get(key);
      if (!source || seen.has(key) || !parcel.id || seenParcelIds.has(parcel.id) ||
          !Number.isSafeInteger(parcel.unitIndex) || parcel.unitIndex < 0 || parcel.supplierId !== shipment.supplierId ||
          parcel.packageSnapshot?.profileId !== source.profileId || parcel.packageSnapshot?.profileName !== source.profileName ||
          parcel.packageSnapshot?.profileVersion !== source.profileVersion ||
          parcel.packageSnapshot?.profileDimensionsCm?.length !== source.lengthCm ||
          parcel.packageSnapshot?.profileDimensionsCm?.width !== source.widthCm ||
          parcel.packageSnapshot?.profileDimensionsCm?.height !== source.heightCm ||
          parcel.packageSnapshot?.tareWeightKg !== source.tareWeightKg ||
          parcel.packageSnapshot?.snapshotAt !== source.snapshotAt || parcel.packageSnapshot?.contentsWeightKg !== source.contentsWeightKg ||
          parcel.packageSnapshot?.estimatedGrossWeightKg !== source.estimatedGrossWeightKg || parcel.status !== (parcel.measuredPackage ? 'measured' : 'awaiting_measurement')) {
        issues.push({ code: 'missing_order_item_information', message: 'A parcel has an invalid or duplicate unit reference or a changed package snapshot.', itemId: parcel.orderItemId });
      }
      seen.add(key);
      seenParcelIds.add(parcel.id);
      if (!parcel.measuredPackage) {
        issues.push({ code: 'missing_parcel_measurement', message: `Parcel ${parcel.id} needs final packed measurements.`, itemId: parcel.orderItemId });
        continue;
      }
      const measured = validateMeasuredParcel(parcel.measuredPackage, source?.contentsWeightKg ?? Number.NaN);
      if (!measured.valid || typeof parcel.measuredPackage.measuredBy !== 'string' || !parcel.measuredPackage.measuredBy ||
          !Number.isFinite(Date.parse(parcel.measuredPackage.measuredAt))) {
        issues.push({ code: 'invalid_parcel_measurement', message: `Parcel ${parcel.id} has invalid measured dimensions, weight, or audit metadata.`, itemId: parcel.orderItemId });
      } else {
        measuredWeight += measured.value.weightKg;
      }
    }
    if (measuredWeight > MAX_SHIPMENT_GROSS_WEIGHT_KG) {
      issues.push({ code: 'invalid_parcel_measurement', message: 'Measured shipment weight exceeds Casaio’s internal safety limit.' });
    }
    if (parcels.length > 1) {
      issues.push({ code: 'mps_not_verified', message: getShiprocketMpsCapability().reason });
    }
  } else {
    const legacy = inspectLegacyShipmentParcel(shipment, order);
    if (legacy.status === 'ambiguous') {
      issues.push({ code: 'packaging_combination_requires_review', message: 'Legacy shipment package meaning is ambiguous; do not split it into unit parcels automatically.' });
    } else if (legacy.status === 'invalid_measurement') {
      issues.push({ code: 'invalid_package_dimensions', message: 'Legacy parcel measurements need administrative review.' });
    }
  }

  const mappingMatchesSnapshot = currentMapping?.status === 'active' &&
    currentMapping.supplierId === shipment.supplierId &&
    Boolean(currentMapping.pickupLocationId && currentMapping.pickupLocationName && currentMapping.shiprocketVerifiedAt) &&
    Boolean(shipment.pickupLocationId && shipment.pickupAddressSnapshot) &&
    shipment.pickupLocationId === currentMapping.pickupLocationId &&
    (shipment.pickupMappingVersion === undefined || shipment.pickupMappingVersion === currentMapping.configurationVersion);
  if (!mappingMatchesSnapshot) issues.push({ code: 'missing_supplier_pickup_mapping', message: 'An active, verified pickup location mapped to this supplier is required.' });

  const address = order?.shippingAddress;
  const name = order?.customerDetails?.name || address?.fullName;
  const email = order?.customerDetails?.email;
  const phone = normalizeIndianMobileNumber(order?.customerDetails?.phone || address?.phoneNumber || '');
  const addressValid = Boolean(name?.trim() && email?.trim() && phone && address?.addressLine1?.trim() &&
    address.city?.trim() && address.state?.trim() && isIndianPinCode(address.postalCode) && address.country?.trim().toLowerCase() === 'india');
  if (!addressValid) issues.push({ code: 'invalid_address', message: 'Customer name, email, valid Indian phone/PIN, address, city, state, and India destination are required.' });

  // Commercial values and MPS capability are independent blockers, not parcel-measurement failures.
  issues.push({ code: 'commercial_values_unconfirmed', message: 'Declared value, shipping charge, discount/tax allocation, and invoice treatment need owner and tax-adviser confirmation.' });
  const nonPhysicalIssues = new Set(['commercial_values_unconfirmed', 'mps_not_verified']);
  const physicalRequirementsReady = issues.every((issue) => nonPhysicalIssues.has(issue.code));
  return { physicalRequirementsReady, readyForShipment: issues.length === 0, issues };
}
