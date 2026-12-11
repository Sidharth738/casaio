import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';
import { currentPolicyAcceptanceCollection } from '../src/lib/firebase/policy-acceptance-test-fixture.mjs';

Object.assign(process.env, { NODE_ENV: 'test', FIREBASE_PROJECT_ID: 'demo-casaio-rules', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-casaio-rules' });
const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const { adminAuth, adminDb } = await import('@/lib/firebase/admin');
const { POST: createManualShipment } = await import('@/app/api/admin/shipments/manual/route');
const { PATCH: updateManualShipment } = await import('@/app/api/admin/shipments/[id]/manual/route');
const { GET: getCustomerShipments } = await import('@/app/api/orders/[orderId]/shipments/route');
Module._resolveFilename = originalResolveFilename;

const sessions = new Map([
  ['admin-session', { uid: 'admin-1' }],
  ['customer-session', { uid: 'customer-1' }],
  ['other-session', { uid: 'customer-2' }],
]);
const request = (session, body) => ({
  cookies: { get: (name) => name === 'casaio_session' && session ? { value: session } : undefined },
  json: async () => body,
});

let docs;
let nextId;
function makeRef(path) {
  const id = path.split('/').at(-1);
  return {
    id, path,
    get: async () => ({ id, ref: makeRef(path), exists: docs.has(path), data: () => docs.get(path) }),
    collection: (name) => ({
      doc: (childId) => makeRef(`${path}/${name}/${childId}`),
      orderBy: () => ({ limit: () => ({ get: async () => queryDocs(`${path}/${name}/`) }) }),
    }),
  };
}
function queryDocs(prefix) {
  const entries = [...docs.entries()].filter(([path]) => path.startsWith(prefix) && path.split('/').length === prefix.split('/').filter(Boolean).length + 1);
  return { docs: entries.map(([path, data]) => ({ id: path.split('/').at(-1), ref: makeRef(path), data: () => data })), size: entries.length };
}
function collection(name) {
  return {
    doc: (id) => makeRef(`${name}/${id ?? `generated-${++nextId}`}`),
    where: (field, _op, value) => ({ get: async () => {
      const entries = [...docs.entries()].filter(([path, data]) => path.startsWith(`${name}/`) && path.split('/').length === 2 && data?.[field] === value);
      return { docs: entries.map(([path, data]) => ({ id: path.split('/').at(-1), ref: makeRef(path), data: () => data })), size: entries.length };
    } }),
  };
}
function setup(initial = {}) {
  docs = new Map(Object.entries(initial)); nextId = 0;
  mock.restoreAll();
  mock.method(adminAuth, 'verifySessionCookie', async (token) => {
    const user = sessions.get(token); if (!user) throw new Error('invalid session'); return user;
  });
  mock.method(adminDb, 'collection', (name) => name === 'policyAcceptances' ? currentPolicyAcceptanceCollection() : collection(name));
  mock.method(adminDb, 'runTransaction', async (callback) => {
    const writes = [];
    const tx = {
      get: async (ref) => ({ id: ref.id, ref, exists: docs.has(ref.path), data: () => docs.get(ref.path) }),
      create: (ref, data) => writes.push({ type: 'create', ref, data }),
      update: (ref, data) => writes.push({ type: 'update', ref, data }),
    };
    const result = await callback(tx);
    for (const write of writes) {
      if (write.type === 'create') {
        if (docs.has(write.ref.path)) throw new Error('already exists');
        docs.set(write.ref.path, write.data);
      } else docs.set(write.ref.path, { ...docs.get(write.ref.path), ...write.data });
    }
    return result;
  });
}

afterEach(() => mock.restoreAll());

test('manual shipment creation requires admin, captured order, one supplier and unclaimed packed items', async () => {
  setup({
    'users/admin-1': { role: 'admin', status: 'active' },
    'orders/order-1': { orderNumber: 'CS-1', payment: { method: 'razorpay', status: 'captured' }, items: [
      { itemId: 'item-one', sellerId: 'supplier-1', quantity: 1, fulfillmentStatus: 'packed' },
      { itemId: 'item-two', sellerId: 'supplier-2', quantity: 1, fulfillmentStatus: 'packed' },
    ] },
    'sellers/supplier-1': { status: 'approved' }, 'users/supplier-1': { role: 'seller', status: 'active' },
  });
  assert.equal((await createManualShipment(request('customer-session', { orderId: 'order-1', itemIds: ['item-one'] }))).status, 403);
  assert.equal((await createManualShipment(request('admin-session', { orderId: 'order-1', itemIds: ['item-one', 'item-two'] }))).status, 400);
  assert.equal((await createManualShipment(request('admin-session', { orderId: 'order-1', itemIds: ['item-one'] }))).status, 201);
  const shipment = [...docs.entries()].find(([path]) => path.startsWith('shipments/') && path.split('/').length === 2)?.[1];
  assert.equal(shipment.manualOperations, true);
  assert.equal(shipment.status, 'draft');
  assert.equal('parcels' in shipment, false);
  assert.equal([...docs.keys()].filter((path) => path.startsWith('shipmentItemClaims/')).length, 2);
  assert.equal([...docs.entries()].some(([path, value]) => path.includes('/history/') && value.actorId === 'admin-1'), true);
});

test('manual shipment creation fails closed for unpaid/COD orders and does not create a partial claim', async () => {
  setup({
    'users/admin-1': { role: 'admin', status: 'active' },
    'orders/order-cod': { payment: { method: 'cod', status: 'pending' }, items: [{ itemId: 'item-one', sellerId: 'supplier-1', quantity: 1, fulfillmentStatus: 'packed' }] },
    'sellers/supplier-1': { status: 'approved' }, 'users/supplier-1': { role: 'seller', status: 'active' },
  });
  const response = await createManualShipment(request('admin-session', { orderId: 'order-cod', itemIds: ['item-one'] }));
  assert.equal(response.status, 409);
  assert.equal([...docs.keys()].some((path) => path.startsWith('shipmentItemClaims/')), false);
  assert.equal([...docs.keys()].some((path) => path.startsWith('shipments/')), false);
});

test('manual update uses optimistic versioning and never writes delivered evidence', async () => {
  const shipment = { id: 'ship-1', orderId: 'order-1', itemIds: ['item-one'], supplierId: 'supplier-1', status: 'draft', manualOperations: true, updatedAt: 'v1' };
  const lineClaim = `shipmentItemClaims/${(await import('node:crypto')).createHash('sha256').update('order-1\0item-one').digest('hex')}`;
  const unitClaim = `shipmentItemClaims/${(await import('node:crypto')).createHash('sha256').update(['order-1', 'item-one', '0'].join('\u0000')).digest('hex')}`;
  setup({
    'users/admin-1': { role: 'admin', status: 'active' },
    'shipments/ship-1': shipment,
    'orders/order-1': { payment: { method: 'razorpay', status: 'captured' }, items: [{ itemId: 'item-one', sellerId: 'supplier-1', quantity: 1, fulfillmentStatus: 'packed' }] },
    [lineClaim]: { orderId: 'order-1', itemId: 'item-one', shipmentId: 'ship-1' },
    [unitClaim]: { orderId: 'order-1', itemId: 'item-one', unitIndex: 0, shipmentId: 'ship-1' },
  });
  const base = { expectedUpdatedAt: 'v1', courierName: 'Local Carrier', awbNumber: 'TRACK123456', bookedAt: '2026-12-09T00:00:00.000Z', dispatchAt: '2026-12-09T01:00:00.000Z' };
  assert.equal((await updateManualShipment(request('customer-session', { ...base, status: 'awb_assigned' }), { params: Promise.resolve({ id: 'ship-1' }) })).status, 403);
  const invalid = await updateManualShipment(request('admin-session', { ...base, status: 'delivered' }), { params: Promise.resolve({ id: 'ship-1' }) });
  assert.equal(invalid.status, 400);
  const stale = await updateManualShipment(request('admin-session', { ...base, dispatchAt: '', status: 'awb_assigned', expectedUpdatedAt: 'stale' }), { params: Promise.resolve({ id: 'ship-1' }) });
  assert.equal(stale.status, 409);
  const response = await updateManualShipment(request('admin-session', { ...base, dispatchAt: '', status: 'awb_assigned', internalNote: 'Internal only' }), { params: Promise.resolve({ id: 'ship-1' }) });
  assert.equal(response.status, 200);
  const saved = docs.get('shipments/ship-1');
  const dispatched = await updateManualShipment(request('admin-session', { ...base, expectedUpdatedAt: saved.updatedAt, status: 'in_transit' }), { params: Promise.resolve({ id: 'ship-1' }) });
  assert.equal(dispatched.status, 200);
  const final = docs.get('shipments/ship-1');
  assert.equal(final.status, 'in_transit');
  assert.equal(final.statusSource, 'manual_admin');
  assert.equal(final.manualInternalNote, 'Internal only');
  assert.equal('carrierConfirmedDeliveredAt' in final, false);
  assert.equal('providerDeliveryTimestamp' in final, false);
  assert.equal([...docs.entries()].some(([path, value]) => path.includes('/history/') && value.actorId === 'admin-1' && value.timestamp), true);
});

test('customer shipment route enforces order ownership and omits internal admin notes', async () => {
  setup({
    'users/customer-1': { role: 'customer', status: 'active' },
    'users/customer-2': { role: 'customer', status: 'active' },
    'orders/order-1': { customerId: 'customer-1', items: [{ itemId: 'item-one', title: 'Lamp', quantity: 1 }] },
    'shipments/ship-1': { id: 'ship-1', orderId: 'order-1', orderNumber: 'CS-1', itemIds: ['item-one'], supplierId: 'private-supplier', status: 'in_transit', manualOperations: true, statusSource: 'manual_admin', courierName: 'Local Carrier', awbNumber: 'TRACK123456', bookedAt: '2026-12-08T00:00:00.000Z', dispatchAt: '2026-12-09T00:00:00.000Z', manualInternalNote: 'secret note' },
  });
  assert.equal((await getCustomerShipments(request('other-session'), { params: Promise.resolve({ orderId: 'order-1' }) })).status, 404);
  const response = await getCustomerShipments(request('customer-session'), { params: Promise.resolve({ orderId: 'order-1' }) });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.shipments[0].statusSource, 'manual_admin');
  assert.equal(payload.shipments[0].awbNumber, 'TRACK123456');
  assert.equal('manualInternalNote' in payload.shipments[0], false);
  assert.equal('supplierId' in payload.shipments[0], false);
  assert.equal('carrierConfirmedDeliveredAt' in payload.shipments[0], false);
});

test('orders without a recorded shipment return an empty customer tracking state', async () => {
  setup({
    'users/customer-1': { role: 'customer', status: 'active' },
    'orders/order-1': { customerId: 'customer-1', items: [{ itemId: 'item-one', title: 'Lamp', quantity: 1 }] },
  });
  const response = await getCustomerShipments(request('customer-session'), { params: Promise.resolve({ orderId: 'order-1' }) });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).shipments, []);
});
