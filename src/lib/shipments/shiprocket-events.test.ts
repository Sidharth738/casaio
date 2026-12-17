import test from 'node:test';
import assert from 'node:assert/strict';
import { applyShiprocketEvent, normalizeShiprocketWebhook, stableShiprocketEventId } from './shiprocket-events';

function event(shipmentStatus: string, shipmentStatusId: number, timestamp: string) {
  return normalizeShiprocketWebhook({
    awb: '12345678901', courier_name: 'Test carrier', current_status: shipmentStatus,
    shipment_status: shipmentStatus, shipment_status_id: shipmentStatusId, current_timestamp: timestamp,
    scans: [{ date: timestamp, status: shipmentStatus, location: 'Test location' }],
  })!;
}

test('normalizer accepts documented fields and strips arbitrary provider fields', () => {
  const normalized = normalizeShiprocketWebhook({ awb: '12345678901', courier_name: 'Carrier', current_status: 'In Transit', shipment_status: 'In Transit', shipment_status_id: '18', extra_secret: 'must not persist' });
  assert.ok(normalized);
  assert.equal(normalized.shipmentStatusId, 18);
  assert.equal('extra_secret' in normalized.rawPayload, false);
});

test('event delivery confirmation uses Casaio receipt time, not an assumed provider timezone', () => {
  const delivered = applyShiprocketEvent({ status: 'in_transit' }, event('Delivered', 7, '23 05 2023 11:43:52'), '2026-12-04T00:00:00.000Z');
  assert.equal(delivered.state.status, 'delivered');
  assert.equal(delivered.state.carrierConfirmedDeliveredAt, '2026-12-04T00:00:00.000Z');
  assert.equal(delivered.state.providerDeliveryTimestamp, '23 05 2023 11:43:52');
});

test('late transit event cannot regress delivered shipment; RTO correction requires review', () => {
  const delivered = { status: 'delivered' as const, carrierConfirmedDeliveredAt: '2026-12-04T00:00:00.000Z', reconciliationRequired: false };
  const late = applyShiprocketEvent(delivered, event('In Transit', 18, 'earlier'), '2026-12-04T01:00:00.000Z');
  assert.equal(late.applied, false);
  assert.equal(late.state.status, 'delivered');
  const correction = applyShiprocketEvent(delivered, event('RTO Initiated', 9, 'later'), '2026-12-04T02:00:00.000Z');
  assert.equal(correction.state.status, 'return_to_origin');
  assert.equal(correction.state.reconciliationRequired, true);
  assert.equal('carrierConfirmedDeliveredAt' in correction.state, false);
});

test('delivery review remains flagged across cancellation, RTO, and further corrections', () => {
  const review = { status: 'delivery_review_required' as const, reconciliationRequired: true };
  for (const [status, statusId, expected] of [
    ['Cancelled', 8, 'cancelled'],
    ['RTO Initiated', 9, 'return_to_origin'],
    ['Undelivered', 21, 'delivery_review_required'],
  ] as const) {
    const correction = applyShiprocketEvent(review, event(status, statusId, 'provider-time'), 'received');
    assert.equal(correction.state.status, expected);
    assert.equal(correction.state.reconciliationRequired, true);
  }
});

test('a later delivery event does not clear an existing reconciliation requirement', () => {
  const delivery = applyShiprocketEvent(
    { status: 'in_transit', reconciliationRequired: true },
    event('Delivered', 7, 'provider-time'),
    'received',
  );
  assert.equal(delivery.state.reconciliationRequired, true);
});

test('event identity ignores scan order and envelope timestamps but distinguishes corrections', () => {
  const first = normalizeShiprocketWebhook({
    awb: '12345678901', courier_name: 'Carrier', current_status: 'Delivered',
    shipment_status: 'Delivered', shipment_status_id: 7, current_timestamp: 'first-time',
    scans: [
      { date: 'scan-1', status: 'Delivered', location: 'Delhi' },
      { date: 'scan-2', status: 'Handover', location: 'Mumbai' },
    ],
  })!;
  const reordered = normalizeShiprocketWebhook({
    awb: '12345678901', courier_name: 'Carrier', current_status: 'Delivered',
    shipment_status: 'Delivered', shipment_status_id: 7, current_timestamp: 'changed-time',
    scans: [
      { date: 'scan-2', status: 'Handover', location: 'Mumbai' },
      { date: 'scan-1', status: 'Delivered', location: 'Delhi' },
    ],
  })!;
  const correction = normalizeShiprocketWebhook({
    awb: '12345678901', courier_name: 'Carrier', current_status: 'RTO Initiated',
    shipment_status: 'RTO Initiated', shipment_status_id: 9, current_timestamp: 'changed-time',
    scans: [{ date: 'scan-1', status: 'RTO Initiated', location: 'Delhi' }],
  })!;
  assert.equal(stableShiprocketEventId(first), stableShiprocketEventId(reordered));
  assert.notEqual(stableShiprocketEventId(first), stableShiprocketEventId(correction));
});

test('events without scan identity retain distinct provider timestamps', () => {
  const first = normalizeShiprocketWebhook({
    awb: '12345678901', courier_name: 'Carrier', current_status: 'In Transit',
    shipment_status: 'In Transit', shipment_status_id: 18, current_timestamp: 'first-time',
  })!;
  const second = normalizeShiprocketWebhook({
    awb: '12345678901', courier_name: 'Carrier', current_status: 'In Transit',
    shipment_status: 'In Transit', shipment_status_id: 18, current_timestamp: 'second-time',
  })!;
  assert.notEqual(stableShiprocketEventId(first), stableShiprocketEventId(second));
});

test('event identity is deterministic for repeated webhook delivery', () => {
  const first = event('Delivered', 7, 'provider-time');
  const second = event('Delivered', 7, 'provider-time');
  assert.equal(stableShiprocketEventId(first), stableShiprocketEventId(second));
});

test('carrier delivery remains a shipment-level status and does not invent parcel tracking', () => {
  const delivered = applyShiprocketEvent({ status: 'in_transit' }, event('Delivered', 7, 'provider-time'), '2026-12-05T00:00:00Z');
  assert.equal(delivered.state.status, 'delivered');
  assert.equal(delivered.state.carrierConfirmedDeliveredAt, '2026-12-05T00:00:00Z');
  assert.equal('parcels' in delivered.state, false);
});
