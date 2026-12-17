import test from 'node:test';
import assert from 'node:assert/strict';
import { anyShipmentCarrierConfirmedDelivered, isCarrierConfirmedDelivered } from './carrier-delivery.ts';

test('only trusted shipment carrier fields establish delivered state', () => {
  assert.equal(isCarrierConfirmedDelivered({ status: 'delivered' }), true);
  assert.equal(isCarrierConfirmedDelivered({ status: 'in_transit', carrierConfirmedDeliveredAt: '2026-12-01T00:00:00.000Z' }), true);
  assert.equal(isCarrierConfirmedDelivered({ status: 'in_transit', deliveredAt: '2026-12-01T00:00:00.000Z' }), false);
  assert.equal(isCarrierConfirmedDelivered({ status: 'in_transit', trackingDetails: { deliveredAt: '2026-12-01T00:00:00.000Z' } }), false);
  assert.equal(anyShipmentCarrierConfirmedDelivered([{ status: 'in_transit' }, { status: 'delivered' }]), true);
  assert.equal(anyShipmentCarrierConfirmedDelivered([{ status: 'in_transit' }]), false);
});
