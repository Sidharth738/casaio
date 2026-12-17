import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { GET } from '@/app/api/admin/shipments/[id]/events/route';

const sessionOwners = new Map([
  ['admin-session', { uid: 'admin-1', email: 'admin@example.test' }],
  ['supplier-session', { uid: 'supplier-1', email: 'supplier@example.test' }],
]);

function request(session) {
  return {
    cookies: { get: (name) => name === 'casaio_session' && session ? { value: session } : undefined },
  };
}

test('admin history projection exposes reconciliation audit details without internal payloads', async () => {
  mock.restoreAll();
  const documents = new Map([
    ['users/admin-1', { role: 'admin', status: 'active' }],
    ['users/supplier-1', { role: 'seller', status: 'active' }],
    ['shipments/shipment-1', { status: 'return_to_origin' }],
    ['policyAcceptances/admin-1', { termsVersion: '2026-12-02', privacyVersion: '2026-12-02' }],
  ]);
  const history = [{
    id: 'audit-1',
    action: 'reconciliation_cleared',
    actorId: 'admin-1',
    timestamp: '2026-12-05T00:00:00.000Z',
    reason: 'Reviewed the carrier correction.',
    previousState: {
      status: 'delivery_review_required',
      reconciliationRequired: true,
      latestProviderEventAt: '2026-12-04T00:00:00.000Z',
      rawPayload: { private: true },
    },
    rawPayload: { private: true },
  }];
  const makeRef = (path) => ({
    path,
    id: path.split('/').at(-1),
    get: async () => ({
      id: path.split('/').at(-1),
      exists: documents.has(path) || path.startsWith('policyAcceptances/'),
      data: () => documents.get(path) || (path.startsWith('policyAcceptances/')
        ? { termsVersion: '2026-12-02', privacyVersion: '2026-12-02' }
        : undefined),
      ref: makeRef(path),
    }),
    collection: (name) => ({
      doc: (id) => makeRef(`${path}/${name}/${id}`),
      orderBy: () => ({
        limit: () => ({
          get: async () => ({
            docs: (name === 'history' ? history : []).map((entry) => ({
              id: entry.id,
              data: () => entry,
            })),
          }),
        }),
      }),
    }),
  });
  mock.method(adminAuth, 'verifySessionCookie', async (session) => {
    const owner = sessionOwners.get(session);
    if (!owner) throw new Error('Invalid test session');
    return owner;
  });
  mock.method(adminDb, 'collection', (name) => ({
    doc: (id) => makeRef(`${name}/${id}`),
  }));
  try {
    const params = { params: Promise.resolve({ id: 'shipment-1' }) };
    const denied = await GET(request('supplier-session'), params);
    assert.equal(denied.status, 403);

    const response = await GET(request('admin-session'), params);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(data.history[0], {
      id: 'audit-1',
      action: 'reconciliation_cleared',
      actorId: 'admin-1',
      timestamp: '2026-12-05T00:00:00.000Z',
      reason: 'Reviewed the carrier correction.',
      previousState: {
        status: 'delivery_review_required',
        reconciliationRequired: true,
        latestProviderEventAt: '2026-12-04T00:00:00.000Z',
      },
    });
  } finally {
    mock.restoreAll();
  }
});
