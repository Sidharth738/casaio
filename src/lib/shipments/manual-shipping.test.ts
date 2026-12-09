import test from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedManualShipmentTransition, validateManualShipmentUpdate } from './manual-shipping';
import { projectCustomerShipment } from './customer-projection';
import { evaluateReturnEligibility } from '@/lib/returns/domain';
import type { CasaioShipment } from '@/types/shipment';
import type { Order } from '@/types';

const validUpdate = {
  expectedUpdatedAt: '2026-12-09T10:00:00.000Z',
  courierName: 'Local Carrier',
  awbNumber: 'TRACK123456',
  trackingUrl: 'https://carrier.example.test/track/TRACK123456',
  bookedAt: '2026-12-08T10:00:00.000Z',
  dispatchAt: '2026-12-09T10:00:00.000Z',
  status: 'in_transit',
  internalNote: 'Carrier receipt checked by admin.',
};

test('manual updates accept recorded in-transit data and normalize dates', () => {
  const parsed = validateManualShipmentUpdate(validUpdate, 'awb_assigned');
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.bookedAt, validUpdate.bookedAt);
    assert.equal(parsed.value.dispatchAt, validUpdate.dispatchAt);
    assert.equal(parsed.value.internalNote, validUpdate.internalNote);
  }
});

test('manual status transitions reject delivery claims and invalid jumps', () => {
  assert.equal(isAllowedManualShipmentTransition('draft', 'awb_assigned'), true);
  assert.equal(isAllowedManualShipmentTransition('draft', 'in_transit'), false);
  assert.equal(isAllowedManualShipmentTransition('in_transit', 'delivered'), false);
  assert.equal(validateManualShipmentUpdate({ ...validUpdate, status: 'delivered' }, 'in_transit').ok, false);
  assert.equal(validateManualShipmentUpdate({ ...validUpdate, status: 'in_transit', dispatchAt: '' }, 'awb_assigned').ok, false);
});

test('manual tracking URL must use HTTPS and each update is server-versioned by caller', () => {
  assert.equal(validateManualShipmentUpdate({ ...validUpdate, trackingUrl: 'http://carrier.test/track' }, 'awb_assigned').ok, false);
  assert.equal(validateManualShipmentUpdate({ ...validUpdate, expectedUpdatedAt: '' }, 'awb_assigned').ok, false);
});

test('customer shipment projection exposes manual status source but omits internal notes and delivery claims', () => {
  const shipment = {
    id: 'manual-1', orderId: 'order-1', itemIds: ['item-1'], supplierId: 'private-supplier',
    status: 'in_transit', statusSource: 'manual_admin', manualOperations: true,
    courierName: 'Local Carrier', awbNumber: 'TRACK123456',
    trackingUrl: 'https://carrier.example.test/track/TRACK123456',
    bookedAt: validUpdate.bookedAt, dispatchAt: validUpdate.dispatchAt,
    manualInternalNote: 'private review note', carrierConfirmedDeliveredAt: undefined,
  } as unknown as CasaioShipment;
  const order = { id: 'order-1', items: [{ itemId: 'item-1', title: 'Lamp', quantity: 1 }] } as unknown as Order;
  const projected = projectCustomerShipment(order, shipment, []);
  assert.equal(projected.statusSource, 'manual_admin');
  assert.equal(projected.bookedAt, validUpdate.bookedAt);
  assert.equal(projected.dispatchAt, validUpdate.dispatchAt);
  assert.equal('manualInternalNote' in projected, false);
  assert.equal(projected.carrierConfirmedDeliveredAt, undefined);
  assert.equal('supplierId' in projected, false);
});

test('manual tracking evidence does not make returns eligible or create delivery evidence', () => {
  const eligibility = evaluateReturnEligibility({
    itemHasStableId: true, shipmentMatchCount: 1, shipmentStatus: 'in_transit',
    deliveryTimestamp: undefined, timestampSource: 'missing', requestAcceptedAt: '2026-12-09T12:00:00.000Z',
  });
  assert.equal(eligibility.outcome, 'ineligible');
  assert.equal(eligibility.reason, 'shipment_not_carrier_confirmed_delivered');
});
