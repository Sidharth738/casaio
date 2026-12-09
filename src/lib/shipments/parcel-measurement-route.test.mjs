import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { currentPolicyAcceptanceCollection } from '@/lib/firebase/policy-acceptance-test-fixture.mjs';
import { PATCH } from '@/app/api/admin/shipments/[id]/route';

const request = (body, session = 'admin-session') => ({
  cookies: { get: (name) => name === 'casaio_session' ? { value: session } : undefined },
  json: async () => body,
});

test('admin measures one parcel independently and retains the measurement audit; supplier cannot write measurements', async () => {
  mock.restoreAll();
  const docs = new Map([
    ['users/admin-1', { role: 'admin', status: 'active' }],
    ['users/supplier-1', { role: 'seller', status: 'active' }],
    ['sellers/supplier-1', { status: 'approved' }],
    ['supplierPickupMappings/supplier-1', { supplierId: 'supplier-1', status: 'active', configurationVersion: 2, pickupLocationId: 'pickup-1', pickupLocationName: 'Supplier', shiprocketVerifiedAt: 'verified' }],
    ['orders/order-1', {
      orderStatus: 'confirmed', payment: { method: 'razorpay', status: 'captured' },
      items: [{ itemId: 'line-1', sellerId: 'supplier-1', fulfillmentStatus: 'packed', quantity: 2 }],
    }],
    ['shipments/shipment-1', {
      orderId: 'order-1', supplierId: 'supplier-1', status: 'draft', pickupMappingVersion: 2, pickupLocationId: 'pickup-1',
      parcels: [
        { id: 'parcel-0', orderItemId: 'line-1', unitIndex: 0, supplierId: 'supplier-1', packageSnapshot: { contentsWeightKg: 0.3 }, status: 'awaiting_measurement' },
        { id: 'parcel-1', orderItemId: 'line-1', unitIndex: 1, supplierId: 'supplier-1', packageSnapshot: { contentsWeightKg: 0.3 }, status: 'awaiting_measurement' },
      ],
    }],
  ]);
  const makeRef = (path) => ({
    path, id: path.split('/').at(-1),
    get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
    collection: (name) => ({ doc: (id) => makeRef(`${path}/${name}/${id}`) }),
  });
  mock.method(adminAuth, 'verifySessionCookie', async (session) => session === 'supplier-session'
    ? ({ uid: 'supplier-1', email: 'supplier@example.test' })
    : ({ uid: 'admin-1', email: 'admin@example.test' }));
  mock.method(adminDb, 'collection', (name) => name === 'policyAcceptances'
    ? currentPolicyAcceptanceCollection()
    : { doc: (id) => makeRef(`${name}/${id}`) });
  mock.method(adminDb, 'runTransaction', async (callback) => {
    const writes = [];
    const tx = {
      get: async (ref) => ({ exists: docs.has(ref.path), data: () => docs.get(ref.path) }),
      update: (ref, patch) => writes.push({ kind: 'update', ref, patch }),
      create: (ref, data) => writes.push({ kind: 'create', ref, data }),
    };
    const result = await callback(tx);
    for (const write of writes) {
      if (write.kind === 'update') docs.set(write.ref.path, { ...docs.get(write.ref.path), ...write.patch });
      else docs.set(write.ref.path, write.data);
    }
    return result;
  });
  try {
    const denied = await PATCH(request({ parcelId: 'parcel-0', measuredPackage: { weightKg: 0.5, lengthCm: 10, widthCm: 8, heightCm: 5, includesPackagingMaterial: true } }, 'supplier-session'), { params: Promise.resolve({ id: 'shipment-1' }) });
    assert.equal(denied.status, 403);
    const saved = await PATCH(request({ parcelId: 'parcel-0', measuredPackage: { weightKg: 0.5, lengthCm: 10, widthCm: 8, heightCm: 5, includesPackagingMaterial: true } }), { params: Promise.resolve({ id: 'shipment-1' }) });
    assert.equal(saved.status, 200);
    const shipment = docs.get('shipments/shipment-1');
    assert.equal(shipment.parcels[0].status, 'measured');
    assert.equal(shipment.parcels[0].measuredPackage.measuredBy, 'admin-1');
    assert.equal(shipment.parcels[1].measuredPackage, undefined);
    const history = [...docs.entries()].find(([path]) => path.startsWith('shipments/shipment-1/history/'))?.[1];
    assert.equal(history.action, 'parcel_measured');
    assert.equal(history.parcelId, 'parcel-0');
  } finally { mock.restoreAll(); }
});
