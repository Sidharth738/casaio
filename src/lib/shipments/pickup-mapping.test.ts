import test from 'node:test';
import assert from 'node:assert/strict';
import { createPickupMappingRateSnapshot, isPickupMappingSnapshotCurrent, validateSupplierPickupLocation, validateVerifiedPickupMapping } from './pickup-mapping';

const supplier = {
  id: 'supplier-a', storeName: 'Casaio Partner', storeEmail: 'partner@example.invalid', storePhone: '+91 9876543210',
  businessAddress: { street: '12 Market Road', city: 'Jaipur', state: 'Rajasthan', postalCode: '302001', country: 'India' },
};
const providerLocation = {
  id: 18, pickup_location: 'Partner Jaipur', phone_verified: 1, name: 'Partner', email: 'partner@example.invalid',
  phone: '98765-43210', address: '12 Market Road, Floor 2', address_2: '', city: 'Jaipur', state: 'Rajasthan', country: 'India', pin_code: '302001',
};

test('verified provider pickup location matching supplier contact and address is accepted', () => {
  const snapshot = validateSupplierPickupLocation(supplier, providerLocation);
  assert.equal(snapshot?.city, 'Jaipur');
  assert.equal(snapshot?.postalCode, '302001');
});

test('unverified or mismatched pickup location cannot be assigned to a supplier', () => {
  assert.equal(validateSupplierPickupLocation(supplier, { ...providerLocation, phone_verified: 0 }), null);
  assert.equal(validateSupplierPickupLocation(supplier, { ...providerLocation, email: 'other@example.invalid' }), null);
  assert.equal(validateSupplierPickupLocation(supplier, { ...providerLocation, pin_code: '000000' }), null);
});

const activeMapping = {
  id: 'supplier-a', supplierId: 'supplier-a', status: 'active' as const, configurationVersion: 4,
  pickupLocationId: '18', pickupLocationName: 'Partner Jaipur', shiprocketVerifiedAt: '2026-12-01T00:00:00.000Z',
  createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  addressSnapshot: { name: 'Partner', email: 'partner@example.invalid', phone: '9876543210', address: '12 Market Road', address2: '', city: 'Jaipur', state: 'Rajasthan', country: 'India', postalCode: '302001' },
};

test('pickup quote snapshot remains valid only while identity, version and rate-relevant fields match', () => {
  const snapshot = createPickupMappingRateSnapshot(activeMapping);
  assert.equal(isPickupMappingSnapshotCurrent(activeMapping, snapshot), true);
  assert.equal(isPickupMappingSnapshotCurrent({ ...activeMapping, configurationVersion: 5 }, snapshot), false);
  assert.equal(isPickupMappingSnapshotCurrent({ ...activeMapping, status: 'inactive' }, snapshot), false);
  assert.equal(isPickupMappingSnapshotCurrent({ ...activeMapping, addressSnapshot: { ...activeMapping.addressSnapshot, postalCode: '302002' } }, snapshot), false);
  assert.equal(isPickupMappingSnapshotCurrent({ ...activeMapping, pickupLocationId: '19' }, snapshot), false);
});

test('shipment snapshots require an owned, active, verified mapping with a current version and valid PIN', () => {
  const verified = { ...activeMapping, verifiedBy: 'admin-a' };
  const result = validateVerifiedPickupMapping(verified, 'supplier-a', 'supplier-a');
  assert.equal(result?.pickupMappingVersion, 4);
  assert.equal(result?.pickupAddressSnapshot.postalCode, '302001');
  assert.equal(validateVerifiedPickupMapping(verified, 'supplier-b', 'supplier-a'), null);
  assert.equal(validateVerifiedPickupMapping({ ...verified, supplierId: 'supplier-b' }, 'supplier-a', 'supplier-a'), null);
  assert.equal(validateVerifiedPickupMapping({ ...verified, status: 'inactive' }, 'supplier-a', 'supplier-a'), null);
  assert.equal(validateVerifiedPickupMapping({ ...verified, configurationVersion: undefined }, 'supplier-a', 'supplier-a'), null);
  assert.equal(validateVerifiedPickupMapping({ ...verified, addressSnapshot: { ...verified.addressSnapshot, postalCode: '30200' } }, 'supplier-a', 'supplier-a'), null);
});
