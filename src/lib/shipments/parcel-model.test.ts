import test from 'node:test';
import assert from 'node:assert/strict';
import { buildShipmentParcels, createUnitClaimId, getLegacyShipmentParcel, getShipmentParcelView, validateMeasuredParcel } from './parcel-model';
import type { Order, OrderItem } from '@/types';
import type { CasaioShipment } from '@/types/shipment';

const item = (patch: Partial<OrderItem> = {}): OrderItem => ({
  itemId: 'line-1', productId: 'product-1', title: 'Product', slug: 'product', imageUrl: '',
  unitPrice: 100, quantity: 1, totalPrice: 100, sellerId: 'supplier-1', sellerStoreName: 'Store', fulfillmentStatus: 'packed',
  packageDimensions: { weightKg: 0.7, lengthCm: 12, widthCm: 9, heightCm: 5 },
  packagingProfileSnapshot: {
    profileId: 'small', profileName: 'Small', configurationVersion: 4, lengthCm: 12, widthCm: 9, heightCm: 5,
    tareWeightKg: 0.2, maxSupportedGrossWeightKg: 3, productWeightKg: 0.5, estimatedGrossWeightKg: 0.7,
    snapshotAt: '2026-12-05T00:00:00.000Z',
  },
  ...patch,
});

test('multiple units of one item create independent stable parcels with the same immutable profile snapshot', () => {
  let id = 0;
  const result = buildShipmentParcels([item({ quantity: 3 })], 'supplier-1', 'now', () => `parcel-${++id}`)!;
  assert.equal(result.parcels.length, 3);
  assert.deepEqual(result.parcels.map((parcel) => [parcel.id, parcel.orderItemId, parcel.unitIndex]), [
    ['parcel-1', 'line-1', 0], ['parcel-2', 'line-1', 1], ['parcel-3', 'line-1', 2],
  ]);
  assert.ok(Math.abs(result.totalEstimatedWeightKg - 2.1) < 0.000001);
  assert.notEqual(result.parcels[0].packageSnapshot.source, 'product_package_details');
  if (result.parcels[0].packageSnapshot.source !== 'product_package_details') {
    assert.equal(result.parcels[0].packageSnapshot.profileVersion, 4);
  }
});

test('different order items from one supplier share a shipment but retain one parcel per unit', () => {
  const result = buildShipmentParcels([item(), item({ itemId: 'line-2', quantity: 2 })], 'supplier-1', 'now', (() => { let id = 0; return () => `p-${++id}`; })())!;
  assert.deepEqual(result.parcels.map((parcel) => `${parcel.orderItemId}:${parcel.unitIndex}`), ['line-1:0', 'line-2:0', 'line-2:1']);
});

test('mixed supplier ownership, missing snapshots and configured parcel/weight limits fail closed', () => {
  assert.equal(buildShipmentParcels([item({ sellerId: 'supplier-2' })], 'supplier-1', 'now', () => 'id'), null);
  assert.equal(buildShipmentParcels([item({ packagingProfileSnapshot: undefined })], 'supplier-1', 'now', () => 'id'), null);
  assert.equal(buildShipmentParcels([item({ quantity: 31 })], 'supplier-1', 'now', () => 'id'), null);
  const heavy = item({ quantity: 30, packageDimensions: { weightKg: 11, lengthCm: 12, widthCm: 9, heightCm: 5 }, packagingProfileSnapshot: {
    profileId: 'small', profileName: 'Small', configurationVersion: 4, lengthCm: 12, widthCm: 9, heightCm: 5,
    tareWeightKg: 1, maxSupportedGrossWeightKg: 20, productWeightKg: 10, estimatedGrossWeightKg: 11, snapshotAt: '2026-12-05T00:00:00.000Z',
  } });
  assert.equal(buildShipmentParcels([heavy], 'supplier-1', 'now', () => 'id'), null);
});

test('unit claim IDs are stable and unit-specific', () => {
  assert.equal(createUnitClaimId('order', 'line', 0), createUnitClaimId('order', 'line', 0));
  assert.notEqual(createUnitClaimId('order', 'line', 0), createUnitClaimId('order', 'line', 1));
});

test('measurement validation requires valid packed dimensions, contents minimum and Casaio input bounds', () => {
  assert.equal(validateMeasuredParcel({ weightKg: 0.5, lengthCm: 10, widthCm: 9, heightCm: 5, includesPackagingMaterial: true }, 0.5).valid, true);
  assert.equal(validateMeasuredParcel({ weightKg: 0, lengthCm: 10, widthCm: 9, heightCm: 5, includesPackagingMaterial: true }, 0.5).valid, false);
  assert.equal(validateMeasuredParcel({ weightKg: 0.4, lengthCm: 10, widthCm: 9, heightCm: 5, includesPackagingMaterial: true }, 0.5).valid, false);
  assert.equal(validateMeasuredParcel({ weightKg: 101, lengthCm: 10, widthCm: 9, heightCm: 5, includesPackagingMaterial: true }, 0.5).valid, false);
  assert.equal(validateMeasuredParcel({ weightKg: 0.5, lengthCm: 301, widthCm: 9, heightCm: 5, includesPackagingMaterial: true }, 0.5).valid, false);
});

test('only an unambiguous one-item, one-unit legacy parcel is projected; multi-unit legacy shipment is not split', () => {
  const order = { id: 'order', items: [item()] } as unknown as Order;
  const legacy = {
    id: 'shipment', orderId: 'order', itemIds: ['line-1'], supplierId: 'supplier-1', itemPackageSnapshots: [{ itemId: 'line-1', quantity: 1 }],
    parcelPackage: { weightKg: 0.6, lengthCm: 10, widthCm: 10, heightCm: 10, includesPackagingMaterial: true, measuredAt: '2026-12-05T00:00:00Z', measuredBy: 'admin' },
  } as unknown as CasaioShipment;
  assert.equal(getLegacyShipmentParcel(legacy, order)?.unitIndex, 0);
  const quantityOrder = { ...order, items: [item({ quantity: 2 })] } as unknown as Order;
  assert.equal(getLegacyShipmentParcel(legacy, quantityOrder), null);
});

test('malformed and duplicate parcel records are excluded without discarding valid parcels', () => {
  const built = buildShipmentParcels([item({ quantity: 2 })], 'supplier-1', 'now', (() => { let id = 0; return () => `p-${++id}`; })())!;
  const shipment = {
    id: 'shipment', supplierId: 'supplier-1', parcels: [
      built.parcels[0],
      null,
      { ...built.parcels[1], supplierId: 'other-supplier' },
      built.parcels[0],
      built.parcels[1],
    ],
  } as unknown as CasaioShipment;
  const view = getShipmentParcelView(shipment, null);
  assert.deepEqual(view.map((parcel) => parcel.id), ['p-1', 'p-2']);
});
