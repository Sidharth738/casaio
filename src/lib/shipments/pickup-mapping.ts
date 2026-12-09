import { createHash } from 'node:crypto';
import type { SellerProfile } from '@/types';
import type { CasaioShipment, SupplierPickupMapping } from '@/types/shipment';
import { isIndianPinCode } from '@/lib/address/india-validation';

export type ShiprocketPickupLocation = Record<string, unknown>;

export interface PickupMappingRateSnapshot {
  id: string;
  supplierId: string;
  configurationVersion: number;
  updatedAt: string;
  status: SupplierPickupMapping['status'];
  pickupLocationId: string;
  pickupLocationName: string;
  shiprocketVerifiedAt: string;
  addressSnapshot: SupplierPickupMapping['addressSnapshot'];
  fingerprint: string;
}

export interface VerifiedPickupMappingSnapshot {
  pickupMappingId: string;
  pickupMappingVersion: number;
  pickupLocationId: string;
  pickupLocationName: string;
  pickupAddressSnapshot: NonNullable<CasaioShipment['pickupAddressSnapshot']>;
}

export function validateVerifiedPickupMapping(
  value: unknown,
  mappingDocumentId: string,
  supplierId: string,
): VerifiedPickupMappingSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const mapping = value as Record<string, unknown>;
  const address = mapping.addressSnapshot;
  if (!address || typeof address !== 'object' || Array.isArray(address)) return null;
  const details = address as Record<string, unknown>;
  const text = (entry: unknown) => typeof entry === 'string' ? entry.trim() : '';
  const verifiedAt = text(mapping.shiprocketVerifiedAt);
  const version = mapping.configurationVersion;
  const pickupLocationId = text(mapping.pickupLocationId);
  const pickupLocationName = text(mapping.pickupLocationName);
  const snapshot = {
    name: text(details.name),
    email: text(details.email),
    phone: text(details.phone),
    address: text(details.address),
    ...(text(details.address2) ? { address2: text(details.address2) } : {}),
    city: text(details.city),
    state: text(details.state),
    country: text(details.country),
    postalCode: text(details.postalCode),
  };
  if (mappingDocumentId !== supplierId || mapping.supplierId !== supplierId || mapping.status !== 'active' ||
      !Number.isSafeInteger(version) || (version as number) < 1 ||
      !pickupLocationId || !pickupLocationName || !verifiedAt || !Number.isFinite(Date.parse(verifiedAt)) ||
      !text(mapping.verifiedBy) ||
      !snapshot.name || !snapshot.email || !snapshot.phone || !snapshot.address || !snapshot.city || !snapshot.state ||
      snapshot.country.toLowerCase() !== 'india' || !isIndianPinCode(snapshot.postalCode)) {
    return null;
  }
  return {
    pickupMappingId: mappingDocumentId,
    pickupMappingVersion: version as number,
    pickupLocationId,
    pickupLocationName,
    pickupAddressSnapshot: snapshot,
  };
}

export function createPickupMappingRateSnapshot(mapping: SupplierPickupMapping): PickupMappingRateSnapshot {
  const version = Number.isSafeInteger(mapping.configurationVersion) && (mapping.configurationVersion as number) >= 0
    ? mapping.configurationVersion as number
    : 0;
  const stableFields = {
    id: mapping.id,
    supplierId: mapping.supplierId,
    configurationVersion: version,
    updatedAt: mapping.updatedAt,
    status: mapping.status,
    pickupLocationId: mapping.pickupLocationId,
    pickupLocationName: mapping.pickupLocationName,
    shiprocketVerifiedAt: mapping.shiprocketVerifiedAt || '',
    addressSnapshot: {
      name: mapping.addressSnapshot.name,
      email: mapping.addressSnapshot.email,
      phone: mapping.addressSnapshot.phone,
      address: mapping.addressSnapshot.address,
      address2: mapping.addressSnapshot.address2 || '',
      city: mapping.addressSnapshot.city,
      state: mapping.addressSnapshot.state,
      country: mapping.addressSnapshot.country,
      postalCode: mapping.addressSnapshot.postalCode,
    },
  };
  return {
    ...stableFields,
    fingerprint: createHash('sha256').update(JSON.stringify(stableFields)).digest('hex'),
  };
}

export function isPickupMappingSnapshotCurrent(
  mapping: SupplierPickupMapping,
  snapshot: Partial<PickupMappingRateSnapshot> | null | undefined,
): boolean {
  if (!snapshot || mapping.status !== 'active' || !mapping.shiprocketVerifiedAt ||
      mapping.addressSnapshot.country.trim().toLowerCase() !== 'india' ||
      !/^\d{6}$/.test(mapping.addressSnapshot.postalCode.trim())) return false;
  const current = createPickupMappingRateSnapshot(mapping);
  return current.id === snapshot.id && current.supplierId === snapshot.supplierId &&
    current.configurationVersion === snapshot.configurationVersion && current.updatedAt === snapshot.updatedAt &&
    current.status === snapshot.status && current.pickupLocationId === snapshot.pickupLocationId &&
    current.pickupLocationName === snapshot.pickupLocationName && current.shiprocketVerifiedAt === snapshot.shiprocketVerifiedAt &&
    current.fingerprint === snapshot.fingerprint;
}

export function validateSupplierPickupLocation(
  seller: Pick<SellerProfile, 'id' | 'storeName' | 'storeEmail' | 'storePhone' | 'businessAddress'>,
  location: ShiprocketPickupLocation,
): NonNullable<CasaioShipment['pickupAddressSnapshot']> | null {
  const text = (key: string) => typeof location[key] === 'string' ? String(location[key]).trim() : '';
  const norm = (value: unknown) => String(value || '').trim().toLowerCase();
  const phone = (value: unknown) => String(value || '').replace(/\D/g, '').slice(-10);
  const line = [text('address'), text('address_2')].filter(Boolean).join(' ');
  const providerPhone = phone(location.phone);
  const supplierPhone = phone(seller.storePhone);
  const supplierAddress = seller.businessAddress;
  const matches = Number(location.phone_verified) === 1 &&
    text('pickup_location').length > 0 &&
    Boolean(supplierAddress.street && supplierAddress.city && supplierAddress.state && supplierAddress.postalCode && supplierAddress.country) &&
    Boolean(seller.storeEmail && supplierPhone.length === 10) &&
    norm(location.email) === norm(seller.storeEmail) &&
    providerPhone.length === 10 && providerPhone === supplierPhone &&
    norm(location.country) === norm(supplierAddress.country) &&
    norm(location.pin_code) === norm(supplierAddress.postalCode) &&
    norm(location.city) === norm(supplierAddress.city) &&
    norm(location.state) === norm(supplierAddress.state) &&
    line.toLowerCase().includes(norm(supplierAddress.street));
  if (!matches) return null;
  return {
    name: text('name') || seller.storeName,
    email: text('email'),
    phone: text('phone'),
    address: text('address'),
    ...(text('address_2') ? { address2: text('address_2') } : {}),
    city: text('city'),
    state: text('state'),
    country: text('country'),
    postalCode: text('pin_code'),
  };
}
