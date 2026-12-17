import test from 'node:test';
import assert from 'node:assert/strict';
import { getCustomerShipmentDetails } from './customer-tracking.ts';

test('customer tracking supports separate shipments and strips private supplier audit fields', () => {
  const items = [
    { itemId: 'item-a', sellerId: 'private-seller-a', fulfillmentStatus: 'dispatched', trackingDetails: { shipmentId: 'ship-a', carrier: 'Courier A', trackingNumber: 'A-1', trackingUrl: 'https://track.example/a', shippedAt: '2026-12-01T00:00:00Z', updates: [{ actorId: 'private-user-a', timestamp: 'now' }] } },
    { itemId: 'item-b', sellerId: 'private-seller-b', fulfillmentStatus: 'out_for_delivery', trackingDetails: { shipmentId: 'ship-b', carrier: 'Courier B', trackingNumber: 'B-2' } },
  ];
  const shipments = items.map(getCustomerShipmentDetails);
  assert.equal(shipments.length, 2);
  assert.notEqual(shipments[0].shipmentId, shipments[1].shipmentId);
  assert.equal(shipments[0].trackingUrl, 'https://track.example/a');
  assert.equal('sellerId' in shipments[0], false);
  assert.equal('updates' in shipments[0], false);
});

test('customer tracking omits unsafe or malformed historical tracking URLs', () => {
  const shipment = getCustomerShipmentDetails({
    itemId: 'item-x', fulfillmentStatus: 'shipped',
    trackingDetails: { carrier: 'Courier', trackingNumber: 'X', trackingUrl: 'javascript:alert(1)' },
  });
  assert.equal(shipment.trackingUrl, undefined);
});
