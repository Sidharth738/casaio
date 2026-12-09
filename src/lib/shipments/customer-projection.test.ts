import test from 'node:test';
import assert from 'node:assert/strict';
import { projectCustomerShipment } from './customer-projection';
import type { Order } from '@/types';
import type { CasaioShipment, ShiprocketTrackingEvent } from '@/types/shipment';

test('customer projection exposes shipment master tracking and parcel contents without supplier or pickup data', () => {
  const order = { id: 'order-1', items: [{ itemId: 'line-1', title: 'Lamp', imageUrl: '/lamp.png', quantity: 1 }] } as unknown as Order;
  const shipment = {
    id: 'shipment-1', orderId: 'order-1', orderNumber: 'CS-1', itemIds: ['line-1'], supplierId: 'private-supplier',
    pickupAddressSnapshot: { phone: 'private-phone', postalCode: '110001' }, status: 'in_transit', awbNumber: 'MASTER123',
    trackingUrl: 'https://track.example.test/MASTER123', dispatchAt: 'dispatch', parcels: [{
      id: 'parcel-1', orderItemId: 'line-1', unitIndex: 0, supplierId: 'private-supplier',
      packageSnapshot: {
        profileId: 'small', profileName: 'Small', profileVersion: 1,
        profileDimensionsCm: { length: 10, width: 8, height: 5 },
        tareWeightKg: 0.1, contentsWeightKg: 0.3, estimatedGrossWeightKg: 0.4,
        snapshotAt: '2026-12-05T00:00:00.000Z',
      },
      measuredPackage: { weightKg: 0.5, lengthCm: 10, widthCm: 8, heightCm: 5, includesPackagingMaterial: true, measuredAt: '2026-12-05T00:00:00.000Z', measuredBy: 'admin' },
      status: 'measured', createdAt: '2026-12-05T00:00:00.000Z', updatedAt: '2026-12-05T00:00:00.000Z',
    }],
  } as unknown as CasaioShipment;
  const projected = projectCustomerShipment(order, shipment, [{
    id: 'event-1', shipmentId: 'shipment-1', awbNumber: 'MASTER123', receivedAt: 'received', currentStatus: 'In Transit', shipmentStatus: 'In Transit', scans: [{ activity: 'Moving', location: 'Delhi', status: 'In Transit' }], rawPayload: { secret: 'private' }, appliedToShipment: true,
  }]);
  assert.equal(projected.masterAwb, 'MASTER123');
  assert.equal(projected.parcelCount, 1);
  assert.deepEqual(projected.parcels[0], { id: 'parcel-1', title: 'Lamp', imageUrl: '/lamp.png', unitNumber: 1, status: 'measured' });
  assert.equal('supplierId' in projected, false);
  assert.equal('pickupAddressSnapshot' in projected, false);
  assert.equal('rawPayload' in projected.trackingTimeline[0], false);
});

test('customer projection does not invent per-unit parcel records for ambiguous legacy shipments', () => {
  const order = { id: 'order-1', items: [{ itemId: 'line-1', title: 'Chair', quantity: 3 }] } as unknown as Order;
  const shipment = { id: 'legacy', orderId: 'order-1', itemIds: ['line-1'], supplierId: 'supplier', status: 'in_transit', parcelPackage: { weightKg: 5 } } as unknown as CasaioShipment;
  const projected = projectCustomerShipment(order, shipment, []);
  assert.equal(projected.parcelCount, 0);
  assert.deepEqual(projected.contents, [{ title: 'Chair', quantity: 3 }]);
});

test('customer projection omits an invalid legacy measurement while retaining its order item', () => {
  const order = {
    id: 'order-1',
    items: [{
      itemId: 'line-1', title: 'Lamp', imageUrl: '/lamp.png', quantity: 1,
      packageDimensions: { weightKg: 0.4, lengthCm: 10, widthCm: 8, heightCm: 4 },
      packagingProfileSnapshot: {
        profileId: 'small', profileName: 'Small', configurationVersion: 1,
        lengthCm: 10, widthCm: 8, heightCm: 4, tareWeightKg: 0.1,
        maxSupportedGrossWeightKg: 2, productWeightKg: 0.3, estimatedGrossWeightKg: 0.4,
        snapshotAt: '2026-12-05T00:00:00.000Z',
      },
    }],
  } as unknown as Order;
  const shipment = {
    id: 'legacy', orderId: 'order-1', itemIds: ['line-1'], supplierId: 'supplier-1', status: 'in_transit',
    itemPackageSnapshots: [{ itemId: 'line-1', quantity: 1 }],
    parcelPackage: {
      weightKg: 0.2, lengthCm: 10, widthCm: 8, heightCm: 4,
      includesPackagingMaterial: true, measuredAt: '2026-12-05T00:00:00.000Z', measuredBy: 'admin',
    },
  } as unknown as CasaioShipment;

  const projected = projectCustomerShipment(order, shipment, []);
  assert.equal(projected.parcelCount, 0);
  assert.deepEqual(projected.contents, [{ title: 'Lamp', imageUrl: '/lamp.png', quantity: 1 }]);
});

test('malformed historical shipment and event fields project safely without provider or internal details', () => {
  const shipment = {
    id: 'legacy', status: 'in_transit', supplierId: 'private-supplier',
    pickupAddressSnapshot: { address: 'private' },
    itemIds: ['missing-item', null],
    parcels: [null, { id: 'broken', unitIndex: 'one', supplierId: 'private-supplier' }],
  } as unknown as CasaioShipment;
  const projected = projectCustomerShipment({ id: 'order', items: [] } as unknown as Order, shipment, [
    null,
    { receivedAt: 'received', currentStatus: 'Transit', shipmentStatus: 'Transit', rawPayload: { secret: true } },
  ] as unknown as ShiprocketTrackingEvent[]);
  assert.equal(projected.parcelCount, 0);
  assert.equal(projected.itemCount, 1);
  assert.deepEqual(projected.contents, []);
  assert.deepEqual(projected.trackingTimeline, [{
    receivedAt: 'received',
    currentStatus: 'Transit',
    shipmentStatus: 'Transit',
    scans: [],
  }]);
  assert.equal('supplierId' in projected, false);
  assert.equal('pickupAddressSnapshot' in projected, false);
});
