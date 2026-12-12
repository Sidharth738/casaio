import { randomUUID } from 'node:crypto';
import type { OrderItem } from '@/types';
import type { SupplierPickupMapping } from '@/types/shipment';
import { parseProductPackageDimensions } from '@/lib/products/package-dimensions';
import { isValidPackagingProfileSnapshot } from '@/lib/products/packaging-profiles';
import { createPickupMappingRateSnapshot } from '@/lib/shipments/pickup-mapping';

export interface ShippingParcel {
  parcelId: string;
  productId: string;
  variantSku?: string;
  supplierId: string;
  itemReference: string;
  unitIndex: number;
  packageSource: 'product_package_details' | 'legacy_packaging_profile';
  profileId?: string;
  profileVersion?: number;
  packageDimensions?: NonNullable<OrderItem['packageDimensions']>;
  packageDetailsUpdatedAt?: string;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  contentsWeightKg?: number;
  tareWeightKg?: number;
  grossWeightKg: number;
}

export interface SupplierParcelGroup {
  supplierId: string;
  pickupMappingId: string;
  pickupMappingVersion: number;
  pickupMappingUpdatedAt: string;
  pickupMappingFingerprint: string;
  pickupLocationId: string;
  pickupLocationName: string;
  pickupAddressSnapshot: NonNullable<SupplierPickupMapping['addressSnapshot']>;
  pickupPin: string;
  deliveryPin: string;
  parcels: ShippingParcel[];
}

export type ParcelCalculationResult =
  | { ok: true; parcels: ShippingParcel[] }
  | { ok: false; error: string };

const isPin = (value: unknown): value is string => typeof value === 'string' && /^\d{6}$/.test(value.trim());
const positiveFinite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Option A: each unit is an independent parcel, with exactly one tare per unit. */
export function calculateShippingParcels(
  items: OrderItem[],
  idFactory: () => string = randomUUID,
): ParcelCalculationResult {
  if (!Array.isArray(items) || items.length === 0) return { ok: false, error: 'The cart is empty.' };
  const parcels: ShippingParcel[] = [];
  const parcelIds = new Set<string>();
  const unitKeys = new Set<string>();
  let expectedParcelCount = 0;

  for (const item of items) {
    if (!item || typeof item.productId !== 'string' || !item.productId.trim() ||
        typeof item.sellerId !== 'string' || !item.sellerId.trim()) {
      return { ok: false, error: 'A cart item is missing its product or supplier reference.' };
    }
    if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0 || item.quantity > 99) {
      return { ok: false, error: 'A cart item has an invalid quantity.' };
    }
    const productPackage = parseProductPackageDimensions(item.packageDimensions);
    const packageDetailsUpdatedAt = typeof item.packageDetailsUpdatedAt === 'string' ? item.packageDetailsUpdatedAt : null;
    if (productPackage && (!packageDetailsUpdatedAt || !Number.isFinite(Date.parse(packageDetailsUpdatedAt)))) {
      return { ok: false, error: `Saved package details are required for ${item.title || item.productId}.` };
    }
    const profile = productPackage ? null : item.packagingProfileSnapshot;
    if (!productPackage && !isValidPackagingProfileSnapshot(profile)) {
      return { ok: false, error: `Valid package details are required for ${item.title || item.productId}.` };
    }
    const dimensions = productPackage || {
      lengthCm: profile!.lengthCm,
      widthCm: profile!.widthCm,
      heightCm: profile!.heightCm,
    };
    const contentsWeightKg = productPackage?.weightKg ?? profile!.productWeightKg;
    const tareWeightKg = productPackage ? 0 : profile!.tareWeightKg;
    const grossWeightKg = productPackage?.weightKg ?? (profile!.productWeightKg + profile!.tareWeightKg);
    if (!positiveFinite(dimensions.lengthCm) || !positiveFinite(dimensions.widthCm) || !positiveFinite(dimensions.heightCm) ||
        !positiveFinite(contentsWeightKg) || !positiveFinite(grossWeightKg) ||
        (profile && (!positiveFinite(tareWeightKg) || grossWeightKg > profile.maxSupportedGrossWeightKg))) {
      return { ok: false, error: `Package information is invalid or exceeds its maximum for ${item.title || item.productId}.` };
    }
    expectedParcelCount += item.quantity;
    const itemReference = `${item.productId}::${item.variantSku || ''}`;
    for (let unitIndex = 1; unitIndex <= item.quantity; unitIndex += 1) {
      const unitKey = `${itemReference}::${unitIndex}`;
      if (unitKeys.has(unitKey)) return { ok: false, error: 'A product unit was duplicated in the parcel plan.' };
      unitKeys.add(unitKey);
      const parcelId = idFactory();
      if (!parcelId || parcelIds.has(parcelId)) return { ok: false, error: 'Could not assign unique parcel identifiers.' };
      parcelIds.add(parcelId);
      parcels.push({
        parcelId,
        productId: item.productId,
        ...(item.variantSku ? { variantSku: item.variantSku } : {}),
        supplierId: item.sellerId,
        itemReference,
        unitIndex,
        packageSource: productPackage ? 'product_package_details' : 'legacy_packaging_profile',
        ...(productPackage ? {
          packageDimensions: { ...productPackage },
          packageDetailsUpdatedAt: packageDetailsUpdatedAt!,
        } : {
          profileId: profile!.profileId,
          profileVersion: profile!.configurationVersion,
          contentsWeightKg,
          tareWeightKg,
        }),
        lengthCm: dimensions.lengthCm,
        widthCm: dimensions.widthCm,
        heightCm: dimensions.heightCm,
        grossWeightKg,
      });
    }
  }

  if (parcels.length !== expectedParcelCount || parcelIds.size !== expectedParcelCount) {
    return { ok: false, error: 'The parcel plan does not contain exactly one parcel per product unit.' };
  }
  return { ok: true, parcels };
}

export function groupShippingParcelsBySupplier(
  parcels: ShippingParcel[],
  mappings: Map<string, SupplierPickupMapping>,
  deliveryPin: unknown,
): { ok: true; groups: SupplierParcelGroup[] } | { ok: false; error: string } {
  if (!isPin(deliveryPin)) return { ok: false, error: 'Enter a valid 6-digit delivery PIN code.' };
  const bySupplier = new Map<string, ShippingParcel[]>();
  for (const parcel of parcels) {
    const group = bySupplier.get(parcel.supplierId) || [];
    group.push(parcel);
    bySupplier.set(parcel.supplierId, group);
  }

  const groups: SupplierParcelGroup[] = [];
  for (const [supplierId, supplierParcels] of bySupplier) {
    const mapping = mappings.get(supplierId);
    const pickupPin = mapping?.addressSnapshot?.postalCode?.trim();
    const pickupCountry = mapping?.addressSnapshot?.country?.trim().toLowerCase();
    if (!mapping || mapping.supplierId !== supplierId || mapping.status !== 'active' ||
        !mapping.shiprocketVerifiedAt || !mapping.pickupLocationId || !mapping.pickupLocationName ||
        !mapping.addressSnapshot || pickupCountry !== 'india' || !isPin(pickupPin)) {
      return { ok: false, error: 'A valid, verified supplier pickup location is required before calculating shipping.' };
    }
    const mappingSnapshot = createPickupMappingRateSnapshot(mapping);
    groups.push({
      supplierId,
      pickupMappingId: mapping.id || mapping.supplierId,
      pickupMappingVersion: mappingSnapshot.configurationVersion,
      pickupMappingUpdatedAt: mapping.updatedAt,
      pickupMappingFingerprint: mappingSnapshot.fingerprint,
      pickupLocationId: mapping.pickupLocationId,
      pickupLocationName: mapping.pickupLocationName,
      pickupAddressSnapshot: { ...mapping.addressSnapshot },
      pickupPin,
      deliveryPin: deliveryPin.trim(),
      parcels: supplierParcels,
    });
  }
  return { ok: true, groups };
}
