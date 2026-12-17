import test from 'node:test';
import assert from 'node:assert/strict';
import { validateShipmentDraft } from './draft-validation';
import type { Order } from '@/types';

const baseOrder = (patch: Record<string, unknown> = {}) => ({
  id: 'order-1', orderNumber: 'CS-1', customerId: 'customer', customerDetails: { name: 'Customer', email: '', phone: '' },
  shippingAddress: {} as never,
  items: [
    { itemId: 'item-1', productId: 'p1', title: 'One', slug: 'one', imageUrl: '', unitPrice: 10, quantity: 1, totalPrice: 10, sellerId: 'supplier-a', sellerStoreName: 'A', fulfillmentStatus: 'packed', packageDimensions: { weightKg: 0.4, lengthCm: 10, widthCm: 8, heightCm: 4 }, packagingProfileSnapshot: { profileId: 'small', profileName: 'Small', configurationVersion: 1, lengthCm: 10, widthCm: 8, heightCm: 4, tareWeightKg: 0.1, maxSupportedGrossWeightKg: 2, productWeightKg: 0.3, estimatedGrossWeightKg: 0.4, snapshotAt: '2026-12-05T00:00:00.000Z' } },
    { itemId: 'item-2', productId: 'p2', title: 'Two', slug: 'two', imageUrl: '', unitPrice: 20, quantity: 1, totalPrice: 20, sellerId: 'supplier-a', sellerStoreName: 'A', fulfillmentStatus: 'packed', packageDimensions: { weightKg: 0.4, lengthCm: 10, widthCm: 8, heightCm: 4 }, packagingProfileSnapshot: { profileId: 'small', profileName: 'Small', configurationVersion: 1, lengthCm: 10, widthCm: 8, heightCm: 4, tareWeightKg: 0.1, maxSupportedGrossWeightKg: 2, productWeightKg: 0.3, estimatedGrossWeightKg: 0.4, snapshotAt: '2026-12-05T00:00:00.000Z' } },
  ], sellerIds: ['supplier-a'], pricing: { subtotal: 30, discountAmount: 0, shippingFee: 0, taxAmount: 0, totalAmount: 30 },
  payment: { method: 'razorpay', status: 'captured' }, orderStatus: 'confirmed', statusTimeline: [], createdAt: '', updatedAt: '', ...patch,
} as unknown as Order);

test('multiple packed items from one supplier can be grouped in one shipment', () => {
  const result = validateShipmentDraft(baseOrder(), ['item-1', 'item-2']);
  assert.equal(result.ok, true);
  if (result.ok) { assert.equal(result.supplierId, 'supplier-a'); assert.equal(result.items.length, 2); }
});

test('saved product package snapshots qualify for a supplier shipment draft without a profile', () => {
  const order = baseOrder();
  order.items = order.items.map((item) => ({
    ...item,
    packagingProfileSnapshot: undefined,
    packageDimensions: { weightKg: 0.65, lengthCm: 18, widthCm: 12, heightCm: 8 },
    packageDetailsUpdatedAt: '2026-12-10T10:00:00.000Z',
  }));
  const result = validateShipmentDraft(order, ['item-1', 'item-2']);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.items.length, 2);
});

test('multiple suppliers require separate shipments', () => {
  const order = baseOrder();
  order.items[1].sellerId = 'supplier-b';
  assert.deepEqual(validateShipmentDraft(order, ['item-1', 'item-2']), { ok: false, reason: 'A shipment may contain items from one supplier only' });
});

test('uncaptured and COD orders cannot be drafted for provider fulfilment', () => {
  assert.equal(validateShipmentDraft(baseOrder({ payment: { method: 'razorpay', status: 'pending' } }), ['item-1']).ok, false);
  assert.equal(validateShipmentDraft(baseOrder({ payment: { method: 'cod', status: 'captured' } }), ['item-1']).ok, false);
});

test('unpacked or unidentified historical items cannot be drafted', () => {
  const order = baseOrder();
  order.items[0].fulfillmentStatus = 'dispatched';
  assert.equal(validateShipmentDraft(order, ['item-1']).ok, false);
  assert.equal(validateShipmentDraft(order, ['missing-item']).ok, false);
});

test('duplicate order-item IDs cannot be grouped twice in one draft', () => {
  const result = validateShipmentDraft(baseOrder(), ['item-1', 'item-1']);
  assert.equal(result.ok, false);
});

test('malformed supplier identities cannot be used to create shipment drafts', () => {
  const numericIdentity = baseOrder();
  (numericIdentity.items[0] as unknown as { sellerId: unknown }).sellerId = 42;
  assert.equal(validateShipmentDraft(numericIdentity, ['item-1']).ok, false);

  const paddedIdentity = baseOrder();
  paddedIdentity.items[0].sellerId = ' supplier-a ';
  assert.equal(validateShipmentDraft(paddedIdentity, ['item-1']).ok, false);
});
