import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateShippingParcels, groupShippingParcelsBySupplier } from '@/lib/shipping/parcel-calculation';

function item(productId, sellerId, quantity = 1, overrides = {}) {
  return {
    productId, sellerId, quantity, title: productId, unitPrice: 100, totalPrice: 100 * quantity,
    packagingProfileSnapshot: {
      profileId: 'small', profileName: 'Small', configurationVersion: 3,
      lengthCm: 10, widthCm: 8, heightCm: 4, tareWeightKg: 0.1,
      maxSupportedGrossWeightKg: 2, productWeightKg: 0.4, estimatedGrossWeightKg: 0.5,
      snapshotAt: '2026-12-05T10:00:00.000Z',
    },
    ...overrides,
  };
}

function ids() {
  let value = 0;
  return () => `parcel-${++value}`;
}

test('one product unit becomes one parcel with one tare added to contents weight', () => {
  const result = calculateShippingParcels([item('p1', 's1')], ids());
  assert.equal(result.ok, true);
  assert.equal(result.parcels.length, 1);
  assert.equal(result.parcels[0].grossWeightKg, 0.5);
  assert.equal(result.parcels[0].tareWeightKg, 0.1);
  assert.equal(result.parcels[0].lengthCm, 10);
});

test('quantity three produces three distinct parcels and adds tare once per unit', () => {
  const result = calculateShippingParcels([item('p1', 's1', 3)], ids());
  assert.equal(result.ok, true);
  assert.deepEqual(result.parcels.map((parcel) => parcel.unitIndex), [1, 2, 3]);
  assert.equal(new Set(result.parcels.map((parcel) => parcel.parcelId)).size, 3);
  assert.ok(Math.abs(result.parcels.reduce((sum, parcel) => sum + parcel.tareWeightKg, 0) - 0.3) < 1e-12);
  assert.equal(result.parcels.reduce((sum, parcel) => sum + parcel.grossWeightKg, 0), 1.5);
});

test('new product package details create one packed parcel per unit without adding a profile tare', () => {
  const packageDimensions = { weightKg: 0.75, lengthCm: 12, widthCm: 9, heightCm: 5 };
  const result = calculateShippingParcels([item('p-direct', 's1', 2, {
    packagingProfileSnapshot: undefined,
    packageDimensions,
    packageDetailsUpdatedAt: '2026-12-10T10:00:00.000Z',
  })], ids());

  assert.equal(result.ok, true);
  assert.equal(result.parcels.length, 2);
  assert.equal(result.parcels[0].packageSource, 'product_package_details');
  assert.deepEqual(result.parcels[0].packageDimensions, packageDimensions);
  assert.equal(result.parcels[0].packageDetailsUpdatedAt, '2026-12-10T10:00:00.000Z');
  assert.equal(result.parcels[0].grossWeightKg, 0.75);
  assert.equal(result.parcels[0].tareWeightKg, undefined);
});

test('products from one supplier stay parcel-level while suppliers form separate groups', () => {
  const result = calculateShippingParcels([item('p1', 's1', 2), item('p2', 's1'), item('p3', 's2')], ids());
  assert.equal(result.ok, true);
  const mappings = new Map([
    ['s1', { id: 'map-1', supplierId: 's1', status: 'active', shiprocketVerifiedAt: '2026-12-01T00:00:00.000Z', pickupLocationId: 'pickup-1', pickupLocationName: 'North', addressSnapshot: { postalCode: '302001', country: 'India', addressLine1: 'A' } }],
    ['s2', { id: 'map-2', supplierId: 's2', status: 'active', shiprocketVerifiedAt: '2026-12-01T00:00:00.000Z', pickupLocationId: 'pickup-2', pickupLocationName: 'South', addressSnapshot: { postalCode: '560001', country: 'India', addressLine1: 'B' } }],
  ]);
  const grouped = groupShippingParcelsBySupplier(result.parcels, mappings, '110001');
  assert.equal(grouped.ok, true);
  assert.deepEqual(grouped.groups.map((group) => group.parcels.length), [3, 1]);
  assert.deepEqual(grouped.groups.map((group) => group.supplierId), ['s1', 's2']);
  const foreignPickup = new Map(mappings);
  foreignPickup.set('s1', { ...mappings.get('s1'), addressSnapshot: { ...mappings.get('s1').addressSnapshot, country: 'United Arab Emirates' } });
  assert.equal(groupShippingParcelsBySupplier(result.parcels, foreignPickup, '110001').ok, false);
});

test('product package measurements keep different suppliers in separate shipping groups', () => {
  const result = calculateShippingParcels([
    item('direct-1', 'supplier-a', 2, {
      packagingProfileSnapshot: undefined,
      packageDimensions: { weightKg: 1.2, lengthCm: 30, widthCm: 20, heightCm: 10 },
      packageDetailsUpdatedAt: '2026-12-10T10:00:00.000Z',
    }),
    item('direct-2', 'supplier-b', 1, {
      packagingProfileSnapshot: undefined,
      packageDimensions: { weightKg: 0.6, lengthCm: 16, widthCm: 12, heightCm: 8 },
      packageDetailsUpdatedAt: '2026-12-10T10:00:00.000Z',
    }),
  ], ids());
  assert.equal(result.ok, true);
  const mappings = new Map([
    ['supplier-a', { id: 'map-a', supplierId: 'supplier-a', status: 'active', shiprocketVerifiedAt: '2026-12-01T00:00:00.000Z', pickupLocationId: 'pickup-a', pickupLocationName: 'A', addressSnapshot: { postalCode: '302001', country: 'India', addressLine1: 'A' } }],
    ['supplier-b', { id: 'map-b', supplierId: 'supplier-b', status: 'active', shiprocketVerifiedAt: '2026-12-01T00:00:00.000Z', pickupLocationId: 'pickup-b', pickupLocationName: 'B', addressSnapshot: { postalCode: '560001', country: 'India', addressLine1: 'B' } }],
  ]);
  const grouped = groupShippingParcelsBySupplier(result.parcels, mappings, '110001');
  assert.equal(grouped.ok, true);
  assert.deepEqual(grouped.groups.map((group) => group.supplierId), ['supplier-a', 'supplier-b']);
  assert.deepEqual(grouped.groups.map((group) => group.parcels.length), [2, 1]);
  assert.ok(grouped.groups.every((group) => group.parcels.every((parcel) => parcel.supplierId === group.supplierId)));
});

test('missing mapping, invalid destination PIN, absent package data, over-limit weight and duplicate IDs fail closed', () => {
  const result = calculateShippingParcels([item('p1', 's1')], () => 'same');
  assert.equal(result.ok, true);
  assert.equal(groupShippingParcelsBySupplier(result.parcels, new Map(), '110001').ok, false);
  assert.equal(groupShippingParcelsBySupplier(result.parcels, new Map(), '123').ok, false);
  assert.equal(calculateShippingParcels([item('p2', 's2', 2, { packagingProfileSnapshot: undefined, packageDimensions: undefined })], ids()).ok, false);
  assert.equal(calculateShippingParcels([item('p2-undated', 's2', 1, {
    packagingProfileSnapshot: undefined,
    packageDimensions: { weightKg: 0.5, lengthCm: 10, widthCm: 8, heightCm: 4 },
  })], ids()).ok, false);
  assert.equal(calculateShippingParcels([item('p3', 's3', 1, { packagingProfileSnapshot: { ...item('p3', 's3').packagingProfileSnapshot, productWeightKg: 2, estimatedGrossWeightKg: 2.1 } })], ids()).ok, false);
  assert.equal(calculateShippingParcels([item('p4', 's4', 2)], () => 'same').ok, false);
});
