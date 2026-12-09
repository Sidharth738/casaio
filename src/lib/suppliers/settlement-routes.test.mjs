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
const { POST: adminSettlementPost } = await import('@/app/api/admin/supplier-settlements/route');
const { GET: sellerSettlementGet } = await import('@/app/api/seller/settlements/route');
Module._resolveFilename = originalResolveFilename;

afterEach(() => mock.restoreAll());

function request(url, { method = 'GET', body } = {}) {
  return {
    cookies: { get: (name) => name === 'casaio_session' ? { value: 'valid-session' } : undefined },
    headers: { get: () => null },
    nextUrl: new URL(url),
    method,
    json: async () => body,
  };
}

function setIdentity(uid, role = 'admin') {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid }));
  const records = {
    supplierEarnings: [
      { id: 'earning-own', supplierId: 'supplier-one', state: 'eligible', amountPaise: 4200, currency: 'INR', orderId: 'order-one', itemId: 'item-one', unitIndex: 0 },
      { id: 'earning-other', supplierId: 'supplier-two', state: 'eligible', amountPaise: 9800, currency: 'INR', orderId: 'order-two', itemId: 'item-two', unitIndex: 0 },
    ],
    supplierSettlements: [
      { id: 'settlement-own', supplierId: 'supplier-one', state: 'recorded', amountPaise: 4200, currency: 'INR', periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2026-12-15T00:00:00.000Z', settlementReference: 'external-ref-one', earningIds: ['earning-own'] },
      { id: 'settlement-other', supplierId: 'supplier-two', state: 'recorded', amountPaise: 9800, currency: 'INR', periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2026-12-15T00:00:00.000Z', settlementReference: 'external-ref-two', earningIds: ['earning-other'] },
    ],
  };
  mock.method(adminDb, 'collection', (name) => {
    if (name === 'policyAcceptances') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({
      termsVersion: CURRENT_POLICY_VERSIONS.terms, privacyVersion: CURRENT_POLICY_VERSIONS.privacy,
    }) }) }) };
    if (name === 'users') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({ uid, role, status: 'active' }) }) }) };
    if (name === 'sellers') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({ status: 'approved' }) }) }) };
    if (name === 'orders') return { orderBy: () => ({ limit: () => ({ get: async () => ({ docs: [] }) }) }) };
    if (name === 'supplierEarnings' || name === 'supplierSettlements') {
      return {
        where: (field, _operator, value) => ({ limit: () => ({ get: async () => ({
          docs: records[name].filter((entry) => entry[field] === value).map((entry) => ({ id: entry.id, data: () => entry })),
        }) }) }),
      };
    }
    throw new Error(`unexpected collection ${name}`);
  });
}

test('a generic active admin cannot record a supplier earning or settlement', async () => {
  const previous = process.env.CASAIO_FINANCE_APPROVER_UID;
  process.env.CASAIO_FINANCE_APPROVER_UID = 'finance-owner';
  try {
    setIdentity('generic-admin');
    const response = await adminSettlementPost(request('http://casaio.test/api/admin/supplier-settlements', {
      method: 'POST', body: { action: 'record_settlement' },
    }));
    assert.equal(response.status, 403);
  } finally {
    if (previous === undefined) delete process.env.CASAIO_FINANCE_APPROVER_UID;
    else process.env.CASAIO_FINANCE_APPROVER_UID = previous;
  }
});

test('approved supplier receives only their own earning and settlement records', async () => {
  setIdentity('supplier-one', 'seller');
  const response = await sellerSettlementGet(request('http://casaio.test/api/seller/settlements'));
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(payload.earnings.map((entry) => entry.id), ['earning-own']);
  assert.deepEqual(payload.settlements.map((entry) => entry.id), ['settlement-own']);
  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes('supplier-two'), false);
  assert.equal(serialized.includes('earning-other'), false);
  assert.equal(serialized.includes('settlement-other'), false);
});

test('an admin cannot use the supplier-only settlement endpoint', async () => {
  setIdentity('admin-one', 'admin');
  const response = await sellerSettlementGet(request('http://casaio.test/api/seller/settlements'));
  assert.equal(response.status, 403);
});
