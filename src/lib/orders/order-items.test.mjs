import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareNewOrderItems } from './order-items.ts';

const item = (variantSku) => ({
  productId: 'same-product', variantSku, title: 'Product', slug: 'product', imageUrl: '',
  unitPrice: 100, quantity: 1, totalPrice: 100, sellerId: 'seller', sellerStoreName: 'Store',
  fulfillmentStatus: 'pending',
});

test('new order items receive unique server IDs, including duplicate products and variants', () => {
  const created = prepareNewOrderItems([item('RED'), item('BLUE'), item('RED')]);
  const ids = created.map((entry) => entry.itemId);
  assert.equal(new Set(ids).size, 3);
  assert.ok(ids.every((id) => typeof id === 'string' && id.length > 10));
  assert.deepEqual(created.map((entry) => entry.fulfillmentStatus), [
    'awaiting_assignment', 'awaiting_assignment', 'awaiting_assignment',
  ]);
});

test('new item preparation does not change product, variant, quantity, or price snapshots', () => {
  const input = [item('SKU-1')];
  const prepared = prepareNewOrderItems(input);
  assert.equal(prepared[0].productId, input[0].productId);
  assert.equal(prepared[0].variantSku, input[0].variantSku);
  assert.equal(prepared[0].quantity, input[0].quantity);
  assert.equal(prepared[0].totalPrice, input[0].totalPrice);
  assert.equal(input[0].fulfillmentStatus, 'pending');
});

test('new order item preserves an independent package snapshot that later product edits cannot change', () => {
  const input = [item('SKU-1')];
  input[0].packageDimensions = { weightKg: 0.3, lengthCm: 10, widthCm: 8, heightCm: 4 };
  input[0].packagingProfileSnapshot = {
    profileId: 'small', profileName: 'Small', configurationVersion: 3,
    lengthCm: 10, widthCm: 8, heightCm: 4, tareWeightKg: 0.1,
    maxSupportedGrossWeightKg: 1, productWeightKg: 0.2, estimatedGrossWeightKg: 0.3,
    snapshotAt: '2026-12-05T00:00:00.000Z',
  };
  const created = prepareNewOrderItems(input);
  input[0].packageDimensions.weightKg = 7;
  input[0].packagingProfileSnapshot.configurationVersion = 99;
  assert.equal(created[0].packageDimensions.weightKg, 0.3);
  assert.equal(created[0].packagingProfileSnapshot.configurationVersion, 3);
});
