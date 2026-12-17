import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { POST } from '@/app/api/admin/shipments/[id]/reconcile/route';

const shipmentPath = 'shipments/shipment-1';
const sessionOwners = new Map([
  ['admin-session', { uid: 'admin-1', email: 'admin@example.test' }],
  ['supplier-session', { uid: 'supplier-1', email: 'supplier@example.test' }],
]);

function request(session, body) {
  return {
    cookies: { get: (name) => name === 'casaio_session' && session ? { value: session } : undefined },
    json: async () => body,
  };
}

test('only an authorized admin can clear reconciliation and the action records prior state and reason', async () => {
  mock.restoreAll();
  const docs = new Map([
    ['users/admin-1', { role: 'admin', status: 'active' }],
    ['users/supplier-1', { role: 'seller', status: 'active' }],
    [shipmentPath, {
      status: 'return_to_origin', reconciliationRequired: true,
      updatedAt: '2026-12-05T00:00:00.000Z',
      carrierConfirmedDeliveredAt: '2026-12-04T00:00:00.000Z',
      latestProviderEventAt: '2026-12-05T00:00:00.000Z',
    }],
  ]);
  const makeRef = (path) => ({
    path, id: path.split('/').at(-1),
    get: async () => ({
      id: path.split('/').at(-1),
      exists: docs.has(path) || path.startsWith('policyAcceptances/'),
      data: () => docs.get(path) || (path.startsWith('policyAcceptances/')
        ? { termsVersion: '2026-12-02', privacyVersion: '2026-12-02' }
        : undefined),
    }),
    collection: (name) => ({ doc: (id) => makeRef(`${path}/${name}/${id}`) }),
  });
  mock.method(adminAuth, 'verifySessionCookie', async (session) => {
    const owner = sessionOwners.get(session);
    if (!owner) throw new Error('Invalid test session');
    return owner;
  });
  mock.method(adminDb, 'collection', (name) => ({
    doc: (id) => makeRef(`${name}/${id}`),
  }));
  mock.method(adminDb, 'runTransaction', async (callback) => {
    const writes = [];
    const tx = {
      get: async (ref) => ({ exists: docs.has(ref.path), data: () => docs.get(ref.path) }),
      update: (ref, data) => writes.push({ kind: 'update', ref, data }),
      create: (ref, data) => writes.push({ kind: 'create', ref, data }),
    };
    const result = await callback(tx);
    for (const write of writes) {
      if (write.kind === 'update') docs.set(write.ref.path, { ...docs.get(write.ref.path), ...write.data });
      else docs.set(write.ref.path, write.data);
    }
    return result;
  });
  try {
    const params = { params: Promise.resolve({ id: 'shipment-1' }) };
    const body = { reason: 'Carrier correction reviewed against order evidence.', expectedUpdatedAt: '2026-12-05T00:00:00.000Z' };
    const denied = await POST(request('supplier-session', body), params);
    assert.equal(denied.status, 403);
    assert.equal(docs.get(shipmentPath).reconciliationRequired, true);

    const result = await POST(request('admin-session', body), params);
    assert.equal(result.status, 200);
    assert.equal(docs.get(shipmentPath).reconciliationRequired, false);
    assert.equal(docs.get(shipmentPath).reconciliationResolvedBy, 'admin-1');
    const history = [...docs.entries()].find(([path]) => path.startsWith(`${shipmentPath}/history/`))?.[1];
    assert.equal(history.action, 'reconciliation_cleared');
    assert.equal(history.actorId, 'admin-1');
    assert.equal(history.reason, body.reason);
    assert.equal(history.previousState.reconciliationRequired, true);
    assert.equal(history.previousState.status, 'return_to_origin');
    assert.equal(history.previousState.carrierConfirmedDeliveredAt, '2026-12-04T00:00:00.000Z');
    assert.equal(typeof history.timestamp, 'string');
  } finally { mock.restoreAll(); }
});
