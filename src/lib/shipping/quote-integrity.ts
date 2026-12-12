import { createHash } from 'node:crypto';
import type { OrderItem, UserAddress } from '@/types';
import type { ShippingQuote } from '@/types/shipping-quote';

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Excludes generated order-item IDs, but binds price, seller, quantity and packed product data. */
export function createShippingCartFingerprint(items: OrderItem[]): string {
  const normalized = items.map((item) => ({
    productId: item.productId,
    variantSku: item.variantSku || '',
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    sellerId: item.sellerId,
    packaging: item.packageDimensions ? {
      source: 'product_package_details',
      lengthCm: item.packageDimensions.lengthCm,
      widthCm: item.packageDimensions.widthCm,
      heightCm: item.packageDimensions.heightCm,
      weightKg: item.packageDimensions.weightKg,
      packageDetailsUpdatedAt: item.packageDetailsUpdatedAt || '',
    } : item.packagingProfileSnapshot ? {
      source: 'legacy_packaging_profile',
      profileId: item.packagingProfileSnapshot.profileId,
      configurationVersion: item.packagingProfileSnapshot.configurationVersion,
      lengthCm: item.packagingProfileSnapshot.lengthCm,
      widthCm: item.packagingProfileSnapshot.widthCm,
      heightCm: item.packagingProfileSnapshot.heightCm,
      productWeightKg: item.packagingProfileSnapshot.productWeightKg,
      tareWeightKg: item.packagingProfileSnapshot.tareWeightKg,
      maxSupportedGrossWeightKg: item.packagingProfileSnapshot.maxSupportedGrossWeightKg,
    } : null,
  })).sort((a, b) => `${a.productId}::${a.variantSku}`.localeCompare(`${b.productId}::${b.variantSku}`));
  return digest(normalized);
}

export function createShippingAddressFingerprint(address: UserAddress): string {
  return digest({
    fullName: address.fullName.trim(),
    phoneNumber: address.phoneNumber.trim(),
    addressLine1: address.addressLine1.trim(),
    addressLine2: address.addressLine2?.trim() || '',
    landmark: address.landmark?.trim() || '',
    city: address.city.trim(),
    state: address.state.trim(),
    postalCode: address.postalCode.trim(),
    country: address.country.trim().toLowerCase(),
  });
}

export function createShippingQuoteContextId(userId: string): string {
  return digest({ userId });
}

/** Binds a customer acknowledgement to this exact, server-created quote version. */
export function createShippingQuoteFingerprint(quote: Pick<ShippingQuote,
  'id' | 'userId' | 'addressId' | 'expiresAt' | 'currency' | 'totalShippingAmount' |
  'supplierGroups' | 'cartFingerprint' | 'addressFingerprint' | 'destinationPin'>): string {
  return digest({
    id: quote.id,
    userId: quote.userId,
    addressId: quote.addressId,
    expiresAt: quote.expiresAt,
    currency: quote.currency,
    totalShippingAmountPaise: Math.round(quote.totalShippingAmount * 100),
    cartFingerprint: quote.cartFingerprint,
    addressFingerprint: quote.addressFingerprint,
    destinationPin: quote.destinationPin,
    supplierGroups: quote.supplierGroups.map((group) => ({
      supplierId: group.supplierId,
      pickupMappingId: group.pickupMappingId,
      pickupMappingVersion: group.pickupMappingVersion,
      pickupMappingUpdatedAt: group.pickupMappingUpdatedAt,
      pickupMappingFingerprint: group.pickupMappingFingerprint,
      pickupPin: group.pickupPin,
      deliveryPin: group.deliveryPin,
      parcels: group.parcels.map((parcel) => ({
        parcelId: parcel.parcelId,
        productId: parcel.productId,
        variantSku: parcel.variantSku || '',
        unitIndex: parcel.unitIndex,
        packageSource: parcel.packageSource,
        profileId: parcel.profileId || null,
        profileVersion: parcel.profileVersion ?? null,
        packageDimensions: parcel.packageDimensions || null,
        lengthCm: parcel.lengthCm,
        widthCm: parcel.widthCm,
        heightCm: parcel.heightCm,
        grossWeightKg: parcel.grossWeightKg,
        contentsWeightKg: parcel.contentsWeightKg ?? null,
        tareWeightKg: parcel.tareWeightKg ?? null,
        selectedCourierId: parcel.selectedCourierId,
        quotedAmountINR: parcel.quotedAmountINR,
      })),
    })),
  });
}
