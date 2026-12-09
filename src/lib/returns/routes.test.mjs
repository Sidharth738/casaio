import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { currentPolicyAcceptanceCollection } from '@/lib/firebase/policy-acceptance-test-fixture.mjs';
import { resolve } from 'node:path';
import Module from 'node:module';

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const [{ POST: submitPost }, { GET: customerListGet }, { GET: detailGet }, { GET: adminListGet }, { POST: adminDecisionPost }, { GET: adminDetailGet }] = await Promise.all([
  import('@/app/api/orders/[orderId]/returns/route'),
  import('@/app/api/returns/route'),
  import('@/app/api/returns/[returnId]/route'),
  import('@/app/api/admin/returns/route'),
  import('@/app/api/admin/returns/[returnId]/decision/route'),
  import('@/app/api/admin/returns/[returnId]/route'),
]);
Module._resolveFilename = originalResolveFilename;

let identity = { uid: 'customer-1', role: 'customer', status: 'active' };
let queryReadCount = 0;
function configureAuth(returnData = { customerId: 'other-customer', state: 'requested', stateVersion: 1 }) {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: identity.uid }));
  const makeQuery = () => {
    const builder = {
      where: () => builder,
      orderBy: () => builder,
      startAfter: () => builder,
      limit: () => builder,
      count: () => ({ get: async () => { queryReadCount += 1; return { data: () => ({ count: 0 }) }; } }),
      get: async () => { queryReadCount += 1; return { docs: [], empty: true, size: 0 }; },
    };
    return builder;
  };
  mock.method(adminDb, 'collection', (name) => {
    if (name === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (name === 'users') return { doc: () => ({ get: async () => ({ exists: true, data: () => identity }) }) };
    if (name === 'orders') return { doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }) };
    if (name === 'shipments') return { doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }) };
    if (name === 'returnRequests') return {
      doc: (id) => ({
        id,
        get: async () => ({ exists: Boolean(returnData), id, data: () => returnData }),
        collection: (child) => ({
          get: async () => ({ docs: child === 'items' ? [{ id: 'unit', data: () => ({ title: 'Lamp', unitIndex: 0 }) }] : [{ id: 'v1', data: () => ({ nextState: 'requested', reason: 'customer_submitted:damaged' }) }] }),
          orderBy: () => ({ get: async () => ({ docs: [{ id: 'v1', data: () => ({ nextState: 'requested', reason: 'customer_submitted:damaged' }) }] }) }),
        }),
      }),
      where: () => makeQuery(),
      orderBy: () => makeQuery(),
    };
    throw new Error(`Unexpected read collection: ${name}`);
  });
}

afterEach(() => {
  mock.restoreAll();
  identity = { uid: 'customer-1', role: 'customer', status: 'active' };
  queryReadCount = 0;
});

test('return submission and customer reads require an authenticated, policy-accepted account', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => { throw new Error('invalid session'); });
  const request = new NextRequest('http://casaio.test/api/returns', { headers: { cookie: 'casaio_session=invalid' } });
  assert.equal((await submitPost(request, { params: Promise.resolve({ orderId: 'order-1' }) })).status, 401);
  assert.equal((await customerListGet(request)).status, 401);
});

test('customer list and administrator queue APIs return scoped results when authorized', async () => {
  configureAuth({ customerId: 'customer-1', state: 'requested', stateVersion: 1 });
  let request = new NextRequest('http://casaio.test/api/returns', { headers: { cookie: 'casaio_session=valid' } });
  const customerResponse = await customerListGet(request);
  assert.equal(customerResponse.status, 200);
  assert.deepEqual((await customerResponse.json()).returns, []);
  mock.restoreAll();
  queryReadCount = 0;

  identity = { uid: 'admin-list', role: 'admin', status: 'active' };
  configureAuth();
  request = new NextRequest('http://casaio.test/api/admin/returns', { headers: { cookie: 'casaio_session=valid' } });
  const response = await adminListGet(request);
  assert.equal(response.status, 200);
  assert.equal(queryReadCount, 7);
});

test('a customer cannot read a different customer’s return details', async () => {
  configureAuth({ customerId: 'other-customer', state: 'requested', stateVersion: 1 });
  const request = new NextRequest(`http://casaio.test/api/returns/${'a'.repeat(64)}`, { headers: { cookie: 'casaio_session=valid' } });
  const response = await detailGet(request, { params: Promise.resolve({ returnId: 'a'.repeat(64) }) });
  assert.equal(response.status, 404);
});

test('a customer can read their own return detail through the server projection', async () => {
  configureAuth({ id: 'a'.repeat(64), customerId: 'customer-1', orderId: 'order-1', orderNumber: 'CASA-1',
    state: 'evidence_review', stateVersion: 1, reasonCode: 'damaged', requestFingerprint: 'private',
    decision: { state: 'rejected', actorUid: 'private-admin-id', reason: 'internal-only note', decidedAt: '2026-12-01T00:00:00Z' },
    adminNotes: 'do not expose' });
  const request = new NextRequest(`http://casaio.test/api/returns/${'a'.repeat(64)}`, { headers: { cookie: 'casaio_session=valid' } });
  const response = await detailGet(request, { params: Promise.resolve({ returnId: 'a'.repeat(64) }) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.returnRequest.state, 'evidence_review');
  assert.equal('requestFingerprint' in body.returnRequest, false);
  assert.equal('reason' in body.history[0], false);
  assert.equal(body.history[0].state, 'requested');
  assert.equal('actorUid' in body.returnRequest.decision, false);
  assert.equal('reason' in body.returnRequest.decision, false);
  assert.equal('adminNotes' in body.returnRequest, false);
});

test('customer and supplier cannot access the admin return queue or decision API', async () => {
  for (const role of ['customer', 'seller']) {
    identity = { uid: `${role}-1`, role, status: 'active' };
    configureAuth();
    const request = new NextRequest('http://casaio.test/api/admin/returns', {
      method: 'POST', headers: { cookie: 'casaio_session=valid', 'Content-Type': 'application/json' },
      body: JSON.stringify({ nextState: 'approved', expectedVersion: 1, reason: 'Unauthorized approval attempt' }),
    });
    assert.equal((await adminListGet(request)).status, 403);
    assert.equal((await adminDecisionPost(request, { params: Promise.resolve({ returnId: 'a'.repeat(64) }) })).status, 403);
    assert.equal(queryReadCount, 0);
    mock.restoreAll();
  }
});

test('inactive admin session is denied the return queue', async () => {
  identity = { uid: 'admin-2', role: 'admin', status: 'suspended' };
  configureAuth();
  const request = new NextRequest('http://casaio.test/api/admin/returns', { headers: { cookie: 'casaio_session=valid' } });
  assert.equal((await adminListGet(request)).status, 403);
  assert.equal(queryReadCount, 0);
});

test('only an active admin can load return decision history', async () => {
  identity = { uid: 'customer-3', role: 'customer', status: 'active' };
  configureAuth({ customerId: identity.uid, state: 'requested', stateVersion: 1 });
  let request = new NextRequest(`http://casaio.test/api/admin/returns/${'b'.repeat(64)}`, { headers: { cookie: 'casaio_session=valid' } });
  assert.equal((await adminDetailGet(request, { params: Promise.resolve({ returnId: 'b'.repeat(64) }) })).status, 403);
  mock.restoreAll();

  identity = { uid: 'admin-3', role: 'admin', status: 'active' };
  configureAuth({ customerId: 'customer-3', state: 'requested', stateVersion: 1, requestFingerprint: 'internal' });
  request = new NextRequest(`http://casaio.test/api/admin/returns/${'b'.repeat(64)}`, { headers: { cookie: 'casaio_session=valid' } });
  const response = await adminDetailGet(request, { params: Promise.resolve({ returnId: 'b'.repeat(64) }) });
  assert.equal(response.status, 200);
  assert.equal('requestFingerprint' in (await response.json()).returnRequest, false);
});

test('admin decision input requires a reason before accessing return data', async () => {
  identity = { uid: 'admin-1', role: 'admin', status: 'active' };
  configureAuth();
  const request = new NextRequest(`http://casaio.test/api/admin/returns/${'a'.repeat(64)}/decision`, {
    method: 'POST', headers: { cookie: 'casaio_session=valid', 'Content-Type': 'application/json' },
    body: JSON.stringify({ nextState: 'approved', expectedVersion: 1, reason: 'short' }),
  });
  assert.equal((await adminDecisionPost(request, { params: Promise.resolve({ returnId: 'a'.repeat(64) }) })).status, 400);
});
