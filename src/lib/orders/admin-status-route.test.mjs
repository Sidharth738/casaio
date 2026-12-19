import test, { afterEach, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';
import { CURRENT_POLICY_VERSIONS, getPolicyAcceptanceDocumentId } from '@/lib/auth/policy-acceptance';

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
const { PATCH } = await import('@/app/api/admin/orders/[orderId]/route');
Module._resolveFilename = originalResolveFilename;

let user;
let records;
let transactionError;

function ref(path) { return { path, id: path.split('/').at(-1) }; }
function collection(path) {
  return {
    doc: (id) => ({ ...ref(`${path}/${id}`), get: async () => {
      const value = path === 'users' ? user : undefined;
      return { exists: Boolean(value), data: () => value };
    } }),
  };
}

function request(payload, session = 'session') {
  return new NextRequest('http://example.test/api/admin/orders/order-1', {
    method: 'PATCH',
    headers: { cookie: `casaio_session=${session}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

beforeEach(() => {
  mock.restoreAll();
  user = { uid: 'admin-1', role: 'admin', status: 'active' };
  transactionError = null;
  records = new Map([['orders/order-1', {
    orderStatus: 'confirmed',
    cancellationStatus: 'none',
    statusTimeline: [],
    items: [
      { fulfillmentStatus: 'dispatched', sellerId: 'seller-a' },
      { fulfillmentStatus: 'dispatched', sellerId: 'seller-b' },
    ],
  }]]);
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: user.uid, email: 'admin@example.invalid' }));
  mock.method(adminDb, 'collection', (path) => path === 'policyAcceptances'
    ? { doc: (id) => ({ get: async () => ({
        exists: Boolean(user) && id === getPolicyAcceptanceDocumentId(user.uid),
        data: () => ({ termsVersion: CURRENT_POLICY_VERSIONS.terms, privacyVersion: CURRENT_POLICY_VERSIONS.privacy }),
      }) }) }
    : collection(path));
  mock.method(adminDb, 'runTransaction', async (callback) => {
    if (transactionError) throw transactionError;
    const writes = [];
    const tx = {
      get: async (documentRef) => {
        const value = records.get(documentRef.path);
        return { exists: value !== undefined, data: () => structuredClone(value) };
      },
      update: (documentRef, changes) => writes.push([documentRef.path, changes]),
    };
    const result = await callback(tx);
    for (const [path, changes] of writes) records.set(path, { ...records.get(path), ...changes });
    return result;
  });
});

afterEach(() => mock.restoreAll());

test('generic admin status route rejects unauthenticated and non-admin callers', async () => {
  user = null;
  assert.equal((await PATCH(request({ orderStatus: 'processing' }), { params: Promise.resolve({ orderId: 'order-1' }) })).status, 403);
  user = { uid: 'customer-1', role: 'customer', status: 'active' };
  assert.equal((await PATCH(request({ orderStatus: 'processing' }), { params: Promise.resolve({ orderId: 'order-1' }) })).status, 403);
  user = { uid: 'seller-1', role: 'seller', status: 'active' };
  assert.equal((await PATCH(request({ orderStatus: 'processing' }), { params: Promise.resolve({ orderId: 'order-1' }) })).status, 403);
});

test('generic admin status route blocks cancellation and unverified delivery', async () => {
  for (const orderStatus of ['cancelled', 'delivered']) {
    const response = await PATCH(request({ orderStatus }), { params: Promise.resolve({ orderId: 'order-1' }) });
    assert.equal(response.status, 409);
    assert.equal(records.get('orders/order-1').orderStatus, 'confirmed');
  }
});

test('generic admin status route allows safe nonterminal correction and validates multi-supplier state', async () => {
  const safe = await PATCH(request({ orderStatus: 'processing', note: 'Admin correction' }), { params: Promise.resolve({ orderId: 'order-1' }) });
  assert.equal(safe.status, 200);
  assert.equal(records.get('orders/order-1').orderStatus, 'processing');

  records.set('orders/order-1', { ...records.get('orders/order-1'), items: [
    { fulfillmentStatus: 'dispatched', sellerId: 'seller-a' },
    { fulfillmentStatus: 'processing', sellerId: 'seller-b' },
  ] });
  const invalidShipmentState = await PATCH(request({ orderStatus: 'shipped' }), { params: Promise.resolve({ orderId: 'order-1' }) });
  assert.equal(invalidShipmentState.status, 409);
  assert.equal(records.get('orders/order-1').orderStatus, 'processing');
});

test('generic admin status route hides unexpected server error details from the browser', async () => {
  transactionError = Object.assign(
    new Error('database connection failed; private-key=do-not-return'),
    { code: 'unavailable' },
  );
  const serverLogs = [];
  mock.method(console, 'error', (...args) => serverLogs.push(args));

  const response = await PATCH(
    request({ orderStatus: 'processing' }),
    { params: Promise.resolve({ orderId: 'order-1' }) },
  );
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.deepEqual(body, { error: 'Unable to update order status. Please try again.' });
  assert.doesNotMatch(JSON.stringify(body), /database connection|private-key|do-not-return/);
  assert.equal(serverLogs.length, 1);
  assert.equal(serverLogs[0][0], 'Admin order status update failed');
  assert.deepEqual(serverLogs[0][1], { errorType: 'unexpected_server_error', errorCode: 'unavailable' });
  assert.doesNotMatch(JSON.stringify(serverLogs), /database connection|private-key|do-not-return/);
});
