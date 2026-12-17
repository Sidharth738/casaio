import test, { afterEach, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';

Object.assign(process.env, {
  NODE_ENV: 'test',
  FIREBASE_PROJECT_ID: 'demo-casaio-rules',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-casaio-rules',
});

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const { adminAuth, adminDb } = await import('@/lib/firebase/admin');
const { POST: draftPost } = await import('@/app/api/admin/shipments/route');
const { PATCH: measurementPatch } = await import('@/app/api/admin/shipments/[id]/route');
const { GET: customerShipmentsGet } = await import('@/app/api/orders/[orderId]/shipments/route');
Module._resolveFilename = originalResolveFilename;

const sessions = new Map([
  ['customer-session', { uid: 'customer-1', email: 'customer@example.test' }],
  ['supplier-session', { uid: 'supplier-1', email: 'supplier@example.test' }],
  ['other-supplier-session', { uid: 'supplier-2', email: 'other-supplier@example.test' }],
  ['suspended-session', { uid: 'suspended-1', email: 'suspended@example.test' }],
]);

function request(session, body) {
  return {
    cookies: { get: (name) => name === 'casaio_session' && session ? { value: session } : undefined },
    json: async () => body,
  };
}

beforeEach(() => {
  mock.restoreAll();
  mock.method(adminAuth, 'verifySessionCookie', async (session) => {
    const owner = sessions.get(session);
    if (!owner) throw new Error('Invalid test session');
    return owner;
  });
  mock.method(adminDb, 'collection', (name) => ({
    doc: (id) => ({
      get: async () => {
        if (name === 'policyAcceptances') return { exists: true, data: () => ({ termsVersion: '2026-12-02', privacyVersion: '2026-12-02' }) };
        if (name === 'users') {
          if (id === 'customer-1') return { exists: true, data: () => ({ role: 'customer', status: 'active' }) };
          if (id === 'supplier-1' || id === 'supplier-2') return { exists: true, data: () => ({ role: 'seller', status: 'active' }) };
          if (id === 'suspended-1') return { exists: true, data: () => ({ role: 'customer', status: 'suspended' }) };
          return { exists: false, data: () => undefined };
        }
        if (name === 'orders' && id === 'other-order') {
          return { exists: true, data: () => ({ customerId: 'someone-else', items: [] }) };
        }
        return { exists: false, data: () => undefined };
      },
    }),
  }));
});

afterEach(() => mock.restoreAll());

test('non-admin suppliers cannot create drafts or measure another supplier shipment', async () => {
  const draft = await draftPost(request('supplier-session', { orderId: 'order-1', itemIds: ['line-1'] }));
  assert.equal(draft.status, 403);
  for (const session of ['supplier-session', 'other-supplier-session']) {
    const measurement = await measurementPatch(request(session, {
      parcelId: 'parcel-1',
      measuredPackage: { weightKg: 1, lengthCm: 10, widthCm: 10, heightCm: 10, includesPackagingMaterial: true },
    }), { params: Promise.resolve({ id: 'shipment-owned-by-someone-else' }) });
    assert.equal(measurement.status, 403);
  }
});

test('missing, invalid, and suspended sessions cannot read shipment projections', async () => {
  const params = { params: Promise.resolve({ orderId: 'other-order' }) };
  assert.equal((await customerShipmentsGet(request(null), params)).status, 401);
  assert.equal((await customerShipmentsGet(request('invalid-session'), params)).status, 401);
  assert.equal((await customerShipmentsGet(request('suspended-session'), params)).status, 401);
});

test('a customer cannot read shipments for another customer order', async () => {
  const response = await customerShipmentsGet(request('customer-session'), {
    params: Promise.resolve({ orderId: 'other-order' }),
  });
  assert.equal(response.status, 404);
});
