import test from 'node:test';
import assert from 'node:assert/strict';
import { getShipmentReadiness } from './shipment-readiness.ts';
import { buildShipmentParcels } from './parcel-model.ts';

const order = {
  id: 'order-1', orderNumber: 'CS-1', orderStatus: 'confirmed',
  payment: { method: 'razorpay', status: 'captured' },
  customerDetails: { name: 'Customer', email: 'customer@example.test', phone: '9876543210' },
  shippingAddress: { fullName: 'Customer', phoneNumber: '9876543210', addressLine1: '1 Main Road', city: 'Delhi', state: 'Delhi', postalCode: '110001', country: 'India' },
  items: [{ itemId: 'item-1', sellerId: 'supplier-1', quantity: 1, fulfillmentStatus: 'packed', packageDimensions: { weightKg: 0.4, lengthCm: 10, widthCm: 8, heightCm: 4 }, packagingProfileSnapshot: {
    profileId: 'small', profileName: 'Small', configurationVersion: 1,
    lengthCm: 10, widthCm: 8, heightCm: 4, tareWeightKg: 0.1,
    maxSupportedGrossWeightKg: 2, productWeightKg: 0.3, estimatedGrossWeightKg: 0.4,
    snapshotAt: '2026-12-05T00:00:00.000Z',
  } }],
};
const mapping = {
  id: 'supplier-1', supplierId: 'supplier-1', pickupLocationId: 'pickup-1', pickupLocationName: 'Casaio Supplier',
  status: 'active', shiprocketVerifiedAt: '2026-12-01T00:00:00.000Z', addressSnapshot: {},
};
const shipment = (patch = {}) => ({
  id: 'shipment-1', orderId: 'order-1', orderNumber: 'CS-1', itemIds: ['item-1'], supplierId: 'supplier-1',
  itemPackageSnapshots: [{ itemId: 'item-1', quantity: 1, packageDimensions: { weightKg: 0.4, lengthCm: 10, widthCm: 8, heightCm: 4 }, packagingProfileSnapshot: { ...order.items[0].packagingProfileSnapshot } }],
  pickupLocationId: 'pickup-1', pickupAddressSnapshot: { name: 'Supplier', email: 'supplier@example.test', phone: '9876543210', address: '1 Supplier Road', city: 'Delhi', state: 'Delhi', country: 'India', postalCode: '110001' },
  status: 'draft', createdAt: '', updatedAt: '', createdBy: 'admin',
  parcelPackage: { weightKg: 1, lengthCm: 25, widthCm: 18, heightCm: 12, includesPackagingMaterial: true, measuredAt: '2026-12-02T00:00:00.000Z', measuredBy: 'admin' },
  ...patch,
});

test('missing historical package snapshot blocks physical shipment readiness without breaking order history', () => {
  const historicalOrder = { ...order, items: [{ ...order.items[0] }] };
  const result = getShipmentReadiness(historicalOrder, shipment({ itemPackageSnapshots: [{ itemId: 'item-1', quantity: 1 }] }), mapping);
  assert.equal(result.physicalRequirementsReady, false);
  assert.ok(result.issues.some((issue) => issue.code === 'missing_package_information'));
});

test('valid per-item snapshots and measured outer package pass physical checks while commercial decisions remain explicit', () => {
  const result = getShipmentReadiness(order, shipment(), mapping);
  assert.equal(result.physicalRequirementsReady, true);
  assert.equal(result.readyForShipment, false);
  assert.deepEqual(result.issues.map((issue) => issue.code), ['commercial_values_unconfirmed']);
});

test('historical package dimensions without a profile remain readable but block shipment readiness', () => {
  const historicalOrder = { ...order, items: [{ ...order.items[0], packagingProfileSnapshot: undefined }] };
  const legacyShipment = shipment({ itemPackageSnapshots: [{ itemId: 'item-1', quantity: 1, packageDimensions: { weightKg: 0.4, lengthCm: 10, widthCm: 8, heightCm: 4 } }] });
  const result = getShipmentReadiness(historicalOrder, legacyShipment, mapping);
  assert.equal(result.physicalRequirementsReady, false);
  assert.ok(result.issues.some((issue) => issue.code === 'missing_package_information'));
});

test('dated product package details create shipment snapshots and measured parcels without a profile', () => {
  const packageDimensions = { weightKg: 0.7, lengthCm: 14, widthCm: 9, heightCm: 5 };
  const packageDetailsUpdatedAt = '2026-12-10T10:00:00.000Z';
  const itemWithProductPackage = {
    ...order.items[0],
    packageDimensions,
    packageDetailsUpdatedAt,
    packagingProfileSnapshot: undefined,
  };
  const productPackageOrder = { ...order, items: [itemWithProductPackage] };
  const built = buildShipmentParcels([itemWithProductPackage], 'supplier-1', 'now', () => 'direct-parcel');
  assert.ok(built);
  const measuredParcel = {
    ...built.parcels[0],
    status: 'measured',
    measuredPackage: {
      weightKg: 0.9, lengthCm: 16, widthCm: 11, heightCm: 7,
      includesPackagingMaterial: true, measuredAt: '2026-12-10T11:00:00.000Z', measuredBy: 'admin-1',
    },
  };
  const productShipment = shipment({
    itemPackageSnapshots: [{ itemId: 'item-1', quantity: 1, packageDimensions, packageDetailsUpdatedAt }],
    parcels: [measuredParcel],
    parcelPackage: undefined,
  });
  const result = getShipmentReadiness(productPackageOrder, productShipment, mapping);
  assert.equal(result.physicalRequirementsReady, true);
  assert.ok(result.issues.some((issue) => issue.code === 'commercial_values_unconfirmed'));
  assert.equal(result.issues.some((issue) => issue.code === 'missing_package_information'), false);
});

test('missing pickup mapping, invalid address, and undersized parcel are separately reported', () => {
  const result = getShipmentReadiness({ ...order, shippingAddress: { ...order.shippingAddress, postalCode: '123' } }, shipment({ parcelPackage: { ...shipment().parcelPackage, weightKg: 0.2 } }), null);
  assert.equal(result.physicalRequirementsReady, false);
  assert.ok(result.issues.some((issue) => issue.code === 'missing_supplier_pickup_mapping'));
  assert.ok(result.issues.some((issue) => issue.code === 'invalid_address'));
  assert.ok(result.issues.some((issue) => issue.code === 'invalid_package_dimensions'));
  assert.equal(result.issues.some((issue) => issue.code === 'packaging_combination_requires_review'), false);
});

test('snapshot quantity must match the immutable order-item quantity', () => {
  const result = getShipmentReadiness({ ...order, items: [{ ...order.items[0], quantity: 2 }] }, shipment({ itemPackageSnapshots: [{ ...shipment().itemPackageSnapshots[0], quantity: 1 }] }), mapping);
  assert.ok(result.issues.some((issue) => issue.code === 'missing_order_item_information'));
});

test('multi-unit legacy shipment remains blocked rather than guessed into separate parcels', () => {
  const quantityOrder = { ...order, items: [{ ...order.items[0], quantity: 6 }] };
  const quantityShipment = shipment({
    itemPackageSnapshots: [{ ...shipment().itemPackageSnapshots[0], quantity: 6 }],
    parcelPackage: { ...shipment().parcelPackage, weightKg: 3 },
  });
  const result = getShipmentReadiness(quantityOrder, quantityShipment, mapping);
  assert.ok(result.issues.some((issue) => issue.code === 'packaging_combination_requires_review'));
  assert.equal(result.physicalRequirementsReady, false);
});

test('multiple product lines from one supplier require admin packing review', () => {
  const secondItem = { ...order.items[0], itemId: 'item-2' };
  const twoItemOrder = { ...order, items: [...order.items, secondItem] };
  const twoItemShipment = shipment({
    itemIds: ['item-1', 'item-2'],
    itemPackageSnapshots: [
      shipment().itemPackageSnapshots[0],
      { ...shipment().itemPackageSnapshots[0], itemId: 'item-2' },
    ],
    parcelPackage: { ...shipment().parcelPackage, weightKg: 1 },
  });
  const result = getShipmentReadiness(twoItemOrder, twoItemShipment, mapping);
  assert.ok(result.issues.some((issue) => issue.code === 'packaging_combination_requires_review'));
  assert.equal(result.physicalRequirementsReady, false);
});

test('new shipment parcels are measured independently and incomplete units block readiness', () => {
  const quantityOrder = { ...order, items: [{ ...order.items[0], quantity: 2 }] };
  const built = buildShipmentParcels(quantityOrder.items, 'supplier-1', 'now', (() => { let i = 0; return () => `parcel-${++i}`; })());
  assert.ok(built);
  const measuredParcels = built.parcels.map((parcel) => ({
    ...parcel,
    status: 'measured',
    measuredPackage: { weightKg: 0.5, lengthCm: 15, widthCm: 10, heightCm: 6, includesPackagingMaterial: true, measuredAt: '2026-12-05T00:00:00.000Z', measuredBy: 'admin' },
  }));
  const draft = shipment({
    itemPackageSnapshots: [{ ...shipment().itemPackageSnapshots[0], quantity: 2 }],
    parcels: measuredParcels,
    providerCapabilityStatus: 'mps_not_verified',
    parcelPackage: undefined,
  });
  const ready = getShipmentReadiness(quantityOrder, draft, mapping);
  assert.equal(ready.physicalRequirementsReady, true);
  assert.ok(ready.issues.some((issue) => issue.code === 'mps_not_verified'));
  const incomplete = getShipmentReadiness(quantityOrder, { ...draft, parcels: [measuredParcels[0], { ...measuredParcels[1], measuredPackage: undefined }] }, mapping);
  assert.equal(incomplete.physicalRequirementsReady, false);
  assert.ok(incomplete.issues.some((issue) => issue.code === 'missing_parcel_measurement'));
});

test('an ambiguous multi-unit legacy parcel is never expanded into independent measured parcels', () => {
  const quantityOrder = { ...order, items: [{ ...order.items[0], quantity: 2 }] };
  const oldShipment = shipment({ itemPackageSnapshots: [{ ...shipment().itemPackageSnapshots[0], quantity: 2 }] });
  const result = getShipmentReadiness(quantityOrder, oldShipment, mapping);
  assert.equal(result.physicalRequirementsReady, false);
  assert.ok(result.issues.some((issue) => issue.code === 'packaging_combination_requires_review'));
});
