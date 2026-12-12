import { ProductPackageDimensionsSchema, ShipmentParcelDimensionsSchema } from '@/lib/products/package-dimensions';
import { isValidPackagingProfileSnapshot } from '@/lib/products/packaging-profiles';
import type { Order, OrderItem } from '@/types';
import type { CasaioShipment, ShipmentParcel, ShipmentParcelPackageSnapshot } from '@/types/shipment';

/** Casaio input-safety bounds, not Shiprocket or courier constraints. */
export const MAX_PARCELS_PER_SHIPMENT = 30;
export const MAX_MEASURED_PARCEL_WEIGHT_KG = 100;
export const MAX_MEASURED_PARCEL_DIMENSION_CM = 300;
export const MAX_SHIPMENT_GROSS_WEIGHT_KG = 300;

export function createUnitClaimId(orderId: string, itemId: string, unitIndex: number) {
  return `${orderId}\0${itemId}\0${unitIndex}`;
}

export function getParcelPackageSnapshot(item: OrderItem): ShipmentParcelPackageSnapshot | null {
  const profile = item.packagingProfileSnapshot;
  const dimensions = ProductPackageDimensionsSchema.safeParse(item.packageDimensions);
  if (isValidPackagingProfileSnapshot(profile)) {
    if (!dimensions.success || dimensions.data.weightKg !== profile.estimatedGrossWeightKg ||
        dimensions.data.lengthCm !== profile.lengthCm || dimensions.data.widthCm !== profile.widthCm ||
        dimensions.data.heightCm !== profile.heightCm) return null;
    return {
      source: 'packaging_profile',
      profileId: profile.profileId,
      profileName: profile.profileName,
      profileVersion: profile.configurationVersion,
      profileDimensionsCm: { length: profile.lengthCm, width: profile.widthCm, height: profile.heightCm },
      tareWeightKg: profile.tareWeightKg,
      contentsWeightKg: profile.productWeightKg,
      estimatedGrossWeightKg: profile.estimatedGrossWeightKg,
      snapshotAt: profile.snapshotAt,
    };
  }
  const packageDetailsUpdatedAt = typeof item.packageDetailsUpdatedAt === 'string' ? item.packageDetailsUpdatedAt : null;
  if (!dimensions.success || !packageDetailsUpdatedAt || !Number.isFinite(Date.parse(packageDetailsUpdatedAt))) return null;
  return {
    source: 'product_package_details',
    packageDimensions: { ...dimensions.data },
    packageDetailsUpdatedAt,
  };
}

export function buildShipmentParcels(
  items: OrderItem[],
  supplierId: string,
  now: string,
  createId: () => string,
): { parcels: ShipmentParcel[]; totalEstimatedWeightKg: number } | null {
  const parcels: ShipmentParcel[] = [];
  for (const item of items) {
    const packageSnapshot = getParcelPackageSnapshot(item);
    if (!item.itemId || item.sellerId !== supplierId || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || !packageSnapshot) return null;
    for (let unitIndex = 0; unitIndex < item.quantity; unitIndex += 1) {
      parcels.push({
        id: createId(),
        orderItemId: item.itemId,
        unitIndex,
        supplierId,
        packageSnapshot,
        status: 'awaiting_measurement',
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  const totalEstimatedWeightKg = parcels.reduce((sum, parcel) => sum + (
    parcel.packageSnapshot.source === 'product_package_details'
      ? parcel.packageSnapshot.packageDimensions.weightKg
      : parcel.packageSnapshot.estimatedGrossWeightKg
  ), 0);
  if (!parcels.length || parcels.length > MAX_PARCELS_PER_SHIPMENT ||
      !Number.isFinite(totalEstimatedWeightKg) || totalEstimatedWeightKg > MAX_SHIPMENT_GROSS_WEIGHT_KG) return null;
  return { parcels, totalEstimatedWeightKg };
}

export function validateMeasuredParcel(value: unknown, minimumContentsWeightKg: number) {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const parsed = ShipmentParcelDimensionsSchema.safeParse({
    weightKg: raw.weightKg,
    lengthCm: raw.lengthCm,
    widthCm: raw.widthCm,
    heightCm: raw.heightCm,
    includesPackagingMaterial: raw.includesPackagingMaterial,
  });
  if (!parsed.success) return { valid: false as const, reason: 'Enter positive parcel weight and dimensions above 0.5 cm, measured with packaging material.' };
  if (parsed.data.weightKg > MAX_MEASURED_PARCEL_WEIGHT_KG ||
      [parsed.data.lengthCm, parsed.data.widthCm, parsed.data.heightCm].some((dimension) => dimension > MAX_MEASURED_PARCEL_DIMENSION_CM)) {
    return { valid: false as const, reason: 'Measurements exceed Casaio’s internal data-entry safety limits; verify the packed parcel.' };
  }
  if (!Number.isFinite(minimumContentsWeightKg) || parsed.data.weightKg < minimumContentsWeightKg) {
    return { valid: false as const, reason: 'Measured parcel weight cannot be below the product contents weight.' };
  }
  return { valid: true as const, value: parsed.data };
}

export function inspectLegacyShipmentParcel(shipment: CasaioShipment, order: Order | null) {
  if ((Array.isArray(shipment.parcels) && shipment.parcels.length > 0) ||
      (shipment.parcels !== undefined && !Array.isArray(shipment.parcels)) || !shipment.parcelPackage ||
      !Array.isArray(shipment.itemIds) || shipment.itemIds.length !== 1 || typeof shipment.itemIds[0] !== 'string') {
    return { status: 'ambiguous' as const };
  }
  const item = Array.isArray(order?.items)
    ? order.items.find((entry) => entry && typeof entry === 'object' && entry.itemId === shipment.itemIds[0])
    : undefined;
  const snapshot = Array.isArray(shipment.itemPackageSnapshots)
    ? shipment.itemPackageSnapshots.find((entry) => entry && typeof entry === 'object' && entry.itemId === shipment.itemIds[0])
    : undefined;
  // The old package described a single physical parcel only for one unit of one item.
  if (!item?.itemId || item.quantity !== 1 || snapshot?.quantity !== 1 ||
      !shipment.parcelPackage || typeof shipment.parcelPackage !== 'object') {
    return { status: 'ambiguous' as const };
  }
  const packageSnapshot = getParcelPackageSnapshot(item);
  if (!packageSnapshot) return { status: 'ambiguous' as const };
  const minimumWeight = packageSnapshot?.source === 'product_package_details'
    ? packageSnapshot.packageDimensions.weightKg
    : packageSnapshot?.contentsWeightKg ?? 0;
  const measured = validateMeasuredParcel(shipment.parcelPackage, minimumWeight);
  if (!measured.valid || typeof shipment.parcelPackage.measuredAt !== 'string' ||
      !Number.isFinite(Date.parse(shipment.parcelPackage.measuredAt)) ||
      typeof shipment.parcelPackage.measuredBy !== 'string' || !shipment.parcelPackage.measuredBy.trim()) {
    return { status: 'invalid_measurement' as const };
  }
  return {
    status: 'valid' as const,
    parcel: {
      id: `legacy-${shipment.id}`,
      orderItemId: item.itemId!,
      unitIndex: 0,
      supplierId: shipment.supplierId,
      packageSnapshot,
      measuredPackage: {
        ...measured.value,
        measuredAt: shipment.parcelPackage.measuredAt,
        measuredBy: shipment.parcelPackage.measuredBy,
      },
      status: 'measured' as const,
      legacy: true as const,
    },
  };
}

export function getLegacyShipmentParcel(shipment: CasaioShipment, order: Order | null) {
  const result = inspectLegacyShipmentParcel(shipment, order);
  return result.status === 'valid' ? result.parcel : null;
}

function isParcelPackageSnapshot(value: unknown): value is ShipmentParcelPackageSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const snapshot = value as Record<string, unknown>;
  if (snapshot.source === 'product_package_details') {
    const dimensions = ProductPackageDimensionsSchema.safeParse(snapshot.packageDimensions);
    return dimensions.success && typeof snapshot.packageDetailsUpdatedAt === 'string' &&
      Number.isFinite(Date.parse(snapshot.packageDetailsUpdatedAt));
  }
  if (snapshot.source !== undefined && snapshot.source !== 'packaging_profile') return false;
  const dimensions = snapshot.profileDimensionsCm;
  return typeof snapshot.profileId === 'string' && Boolean(snapshot.profileId.trim()) &&
    typeof snapshot.profileName === 'string' && Boolean(snapshot.profileName.trim()) &&
    Number.isSafeInteger(snapshot.profileVersion) && (snapshot.profileVersion as number) >= 0 &&
    Boolean(dimensions) && typeof dimensions === 'object' && !Array.isArray(dimensions) &&
    ['length', 'width', 'height'].every((key) => Number.isFinite((dimensions as Record<string, unknown>)[key]) &&
      Number((dimensions as Record<string, unknown>)[key]) > 0) &&
    [snapshot.tareWeightKg, snapshot.contentsWeightKg, snapshot.estimatedGrossWeightKg].every((weight) =>
      Number.isFinite(weight) && Number(weight) >= 0) &&
    typeof snapshot.snapshotAt === 'string' && Boolean(snapshot.snapshotAt.trim());
}

function isShipmentParcel(value: unknown, supplierId: string): value is ShipmentParcel {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const parcel = value as Record<string, unknown>;
  if (!(typeof parcel.id === 'string' && Boolean(parcel.id.trim()) &&
    typeof parcel.orderItemId === 'string' && Boolean(parcel.orderItemId.trim()) &&
    parcel.supplierId === supplierId && Number.isSafeInteger(parcel.unitIndex) &&
    Number(parcel.unitIndex) >= 0 &&
    (parcel.status === 'awaiting_measurement' || parcel.status === 'measured') &&
    isParcelPackageSnapshot(parcel.packageSnapshot) &&
    typeof parcel.createdAt === 'string' && typeof parcel.updatedAt === 'string')) return false;
  const measuredPackage = parcel.measuredPackage;
  if (measuredPackage === undefined) return parcel.status === 'awaiting_measurement';
  if (!measuredPackage || typeof measuredPackage !== 'object' || Array.isArray(measuredPackage) ||
      parcel.status !== 'measured') return false;
  const measurement = measuredPackage as Record<string, unknown>;
  const packageSnapshot = parcel.packageSnapshot as ShipmentParcelPackageSnapshot;
  const minimumWeight = packageSnapshot.source === 'product_package_details'
    ? packageSnapshot.packageDimensions.weightKg
    : packageSnapshot.contentsWeightKg;
  return validateMeasuredParcel(measurement, minimumWeight).valid &&
    typeof measurement.measuredAt === 'string' && Number.isFinite(Date.parse(measurement.measuredAt)) &&
    typeof measurement.measuredBy === 'string' && Boolean(measurement.measuredBy.trim());
}

export function getShipmentParcelView(shipment: CasaioShipment, order: Order | null) {
  if (Array.isArray(shipment.parcels)) {
    const seenIds = new Set<string>();
    const seenUnits = new Set<string>();
    return shipment.parcels.flatMap((entry) => {
      if (!isShipmentParcel(entry, shipment.supplierId)) return [];
      const unitId = `${entry.orderItemId}\0${entry.unitIndex}`;
      if (seenIds.has(entry.id) || seenUnits.has(unitId)) return [];
      seenIds.add(entry.id);
      seenUnits.add(unitId);
      return [{ ...entry, legacy: false as const }];
    });
  }
  const legacy = getLegacyShipmentParcel(shipment, order);
  return legacy ? [legacy] : [];
}

