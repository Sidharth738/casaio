import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { CURRENT_POLICY_VERSIONS } from '@/lib/auth/policy-acceptance';

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const { POST: manualRefundPost } = await import('@/app/api/admin/manual-refunds/route');
const { GET: customerRefundStatusGet } = await import('@/app/api/orders/[orderId]/manual-refund-status/route');
Module._resolveFilename = originalResolveFilename;

afterEach(() => mock.restoreAll());

function request(url, { method = 'GET', body, cookie = 'casaio_session=test', actionId } = {}) {
  return {
    cookies: { get: (name) => name === 'casaio_session' ? { value: cookie } : undefined },
    headers: { get: (name) => name.toLowerCase() === 'idempotency-key' ? actionId || null : null },
    nextUrl: new URL(url),
    json: async () => body,
    method,
  };
}

function setIdentity(uid, role = 'admin', status = 'active') {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid }));
  mock.method(adminDb, 'collection', (name) => {
    if (name === 'policyAcceptances') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({
      termsVersion: CURRENT_POLICY_VERSIONS.terms, privacyVersion: CURRENT_POLICY_VERSIONS.privacy,
    }) }) }) };
    if (name === 'users') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({ uid, role, status }) }) }) };
    if (name === 'orders') return { doc: (id) => ({ get: async () => ({ exists: true, data: () => ({ customerId: id === 'order-owned' ? uid : 'another-customer' }) }) }) };
    if (name === 'manualRefundCases') return { where: () => ({ limit: () => ({ get: async () => ({ docs: [{ data: () => ({
      state: 'provider_processed_verified', amountPaise: 5_000, currency: 'INR', updatedAt: '2026-12-09T00:00:00.000Z',
      reconciliationRequired: false, actorUid: 'owner-secret', reason: 'private', providerRefundId: 'rfnd_private', evidenceReference: 'internal-private',
    }) }] }) }) }) };
    throw new Error(`unexpected collection ${name}`);
  });
}

test('generic active admin cannot approve or reconcile finance actions', async () => {
  const previous = process.env.CASAIO_FINANCE_APPROVER_UID;
  process.env.CASAIO_FINANCE_APPROVER_UID = 'owner-uid';
  try {
    setIdentity('generic-admin');
    const postRequest = request('http://casaio.test/api/admin/manual-refunds', {
      method: 'POST', actionId: 'manual_refund_action_123456',
      body: { orderId: 'order-owned', attemptId: 'attempt-1', action: 'approve', reason: 'Owner approves this cancellation refund.', evidenceReference: 'case-ref-1' },
    });
    const response = await manualRefundPost(postRequest);
    assert.equal(response.status, 403);
  } finally {
    if (previous === undefined) delete process.env.CASAIO_FINANCE_APPROVER_UID;
    else process.env.CASAIO_FINANCE_APPROVER_UID = previous;
  }
});

test('customer refund status enforces order ownership and returns only safe projection fields', async () => {
  setIdentity('customer-1', 'customer');
  const owned = await customerRefundStatusGet(request('http://casaio.test/api/orders/order-owned/manual-refund-status'), { params: Promise.resolve({ orderId: 'order-owned' }) });
  assert.equal(owned.status, 200);
  const payload = await owned.json();
  assert.equal(payload.refunds[0].status, 'provider_processed_verified');
  const serialized = JSON.stringify(payload);
  for (const privateValue of ['owner-secret', 'internal-private', 'rfnd_private', 'private']) assert.equal(serialized.includes(privateValue), false);

  const other = await customerRefundStatusGet(request('http://casaio.test/api/orders/order-other/manual-refund-status'), { params: Promise.resolve({ orderId: 'order-other' }) });
  assert.equal(other.status, 404);
});
