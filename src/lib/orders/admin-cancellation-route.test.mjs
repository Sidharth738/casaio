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
const { POST } = await import('@/app/api/admin/orders/[orderId]/cancel/route');
const { GET: cancellationQueueGet } = await import('@/app/api/admin/orders/cancellations/route');
const { GET: refundReviewGet, POST: refundReviewPost } = await import('@/app/api/admin/refund-webhook-review/route');
Module._resolveFilename = originalResolveFilename;
let identity = { uid: 'admin-1', role: 'admin', status: 'active' };

function configureAuth() {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: identity.uid }));
  mock.method(adminDb, 'collection', (name) => {
    if (name === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    return { doc: (id) => ({ get: async () => ({
      exists: true,
      data: () => name === 'users' ? identity : { uid: id },
    }) }) };
  });
}

afterEach(() => mock.restoreAll());

test('admin cancellation API denies customer and seller before reading order data', async () => {
  for (const role of ['customer', 'seller']) {
    identity = { uid: `${role}-1`, role, status: 'active' };
    configureAuth();
    const request = new NextRequest('http://casaio.test/api/admin/orders/order-1/cancel', {
      method: 'POST', headers: { cookie: 'casaio_session=test', 'Idempotency-Key': 'admin_cancel_test_12345', 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Approved support cancellation reason' }),
    });
    const response = await POST(request, { params: Promise.resolve({ orderId: 'order-1' }) });
    assert.equal(response.status, 403);
    mock.restoreAll();
  }
});

test('admin cancellation requires a reason before touching order records', async () => {
  identity = { uid: 'admin-1', role: 'admin', status: 'active' };
  configureAuth();
  const request = new NextRequest('http://casaio.test/api/admin/orders/order-1/cancel', {
    method: 'POST', headers: { cookie: 'casaio_session=test', 'Idempotency-Key': 'admin_cancel_test_12345', 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: '  ' }),
  });
  const response = await POST(request, { params: Promise.resolve({ orderId: 'order-1' }) });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.includes('reason'), true);
});

test('customer and seller cannot read or write the legacy refund-review API or cancellation queue', async () => {
  for (const role of ['customer', 'seller']) {
    identity = { uid: `${role}-2`, role, status: 'active' };
    configureAuth();
    const request = new NextRequest('http://casaio.test/api/admin/refund-webhook-review', {
      method: 'POST', headers: { cookie: 'casaio_session=test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: 'a'.repeat(64), expectedVersion: 0, note: 'forged review note' }),
    });
    assert.equal((await refundReviewGet(request)).status, 403);
    assert.equal((await refundReviewPost(request)).status, 403);
    assert.equal((await cancellationQueueGet(request)).status, 403);
    mock.restoreAll();
  }
});
