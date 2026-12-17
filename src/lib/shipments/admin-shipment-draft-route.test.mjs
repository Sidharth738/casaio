import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { currentPolicyAcceptanceCollection } from '../firebase/policy-acceptance-test-fixture.mjs';
import { POST } from '@/app/api/admin/shipments/route';

const request = (body) => ({ cookies: { get: (name) => name === 'casaio_session' ? { value: 'admin-session' } : undefined }, json: async () => body });

test('serialized transaction test double rejects a later draft for an already claimed order item', async () => {
  mock.restoreAll();
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: 'admin-1', email: 'admin@example.test' }));
  const docs = new Map([
    ['users/admin-1', { role: 'admin', status: 'active' }],
    ['sellers/supplier-1', { status: 'approved' }],
    ['users/supplier-1', { status: 'active', role: 'seller' }],
    ['supplierPickupMappings/supplier-1', {
      supplierId: 'supplier-1', status: 'active', configurationVersion: 1,
      pickupLocationId: 'pickup-1', pickupLocationName: 'Supplier Pickup',
      shiprocketVerifiedAt: '2026-12-05T00:00:00.000Z', verifiedBy: 'admin-1',
      addressSnapshot: { name: 'Supplier', email: 'supplier@example.test', phone: '9876543210', address: '1 Supplier Road', city: 'Delhi', state: 'Delhi', country: 'India', postalCode: '110001' },
    }],
    ['orders/order-1', {
      orderNumber: 'CS-1', orderStatus: 'confirmed', payment: { method: 'razorpay', status: 'captured' },
      shippingAddress: { fullName: 'Buyer', phoneNumber: '9876543210', addressLine1: '1 Road', city: 'Delhi', state: 'Delhi', country: 'India', postalCode: '110001' }, customerDetails: { name: 'Buyer', email: 'buyer@example.test', phone: '9876543210' },
      items: [{ itemId: 'item-1', sellerId: 'supplier-1', quantity: 2, fulfillmentStatus: 'packed', packageDimensions: { weightKg: 0.4, lengthCm: 10, widthCm: 8, heightCm: 4 }, packageDetailsUpdatedAt: '2026-12-10T10:00:00.000Z' }],
    }],
  ]);
  let generatedId = 0;
  const makeRef = (path) => ({
    path,
    id: path.split('/').at(-1),
    get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
    collection: (name) => ({ doc: (id) => makeRef(`${path}/${name}/${id}`) }),
  });
  mock.method(adminDb, 'collection', (name) => name === 'policyAcceptances'
    ? currentPolicyAcceptanceCollection()
    : { doc: (id = `generated-${++generatedId}`) => makeRef(`${name}/${id}`) });

  let queue = Promise.resolve();
  mock.method(adminDb, 'runTransaction', (callback) => {
    const run = queue.then(async () => {
      const writes = [];
      const tx = {
        get: async (ref) => ({ id: ref.id, exists: docs.has(ref.path), data: () => docs.get(ref.path) }),
        create: (ref, data) => writes.push({ ref, data }),
      };
      const result = await callback(tx);
      for (const { ref } of writes) if (docs.has(ref.path)) throw new Error('already exists');
      for (const { ref, data } of writes) docs.set(ref.path, data);
      return result;
    });
    queue = run.catch(() => undefined);
    return run;
  });

  try {
    const body = { orderId: 'order-1', itemIds: ['item-1'] };
    const results = await Promise.all([POST(request(body)), POST(request(body))]);
    assert.deepEqual(results.map((response) => response.status).sort(), [201, 409]);
    assert.equal([...docs.keys()].filter((path) => path.startsWith('shipmentItemClaims/')).length, 3);
    const shipment = [...docs.entries()].find(([path]) => path.startsWith('shipments/') && path.split('/').length === 2)?.[1];
    assert.equal(shipment.parcels.length, 2);
    assert.deepEqual(shipment.parcels.map((parcel) => parcel.unitIndex), [0, 1]);
    assert.equal(shipment.parcels[0].packageSnapshot.source, 'product_package_details');
    assert.equal(shipment.parcels[0].packageSnapshot.packageDimensions.weightKg, 0.4);
    assert.equal(shipment.itemPackageSnapshots[0].packageDetailsUpdatedAt, '2026-12-10T10:00:00.000Z');
    assert.equal([...docs.keys()].filter((path) => path.startsWith('shipments/') && path.split('/').length === 2).length, 1);
    assert.equal(shipment.pickupMappingVersion, 1);
    assert.equal(shipment.pickupAddressSnapshot.postalCode, '110001');
  } finally { mock.restoreAll(); }
});
