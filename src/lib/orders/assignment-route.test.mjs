import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { currentPolicyAcceptanceCollection } from '../firebase/policy-acceptance-test-fixture.mjs';
import { POST } from '@/app/api/admin/orders/[orderId]/assignments/route';

const request = (body) => ({ cookies: { get: (name) => name === 'casaio_session' ? { value: 'admin-session' } : undefined }, json: async () => body });

async function withFixture({ paymentStatus = 'captured', reconciliationRequired = false, sellerStatus = 'approved', actorRole = 'admin', orderItems, body }) {
  const order = {
    customerId: 'customer-1', orderStatus: 'confirmed', cancellationStatus: 'none',
    payment: { method: 'razorpay', status: paymentStatus, reconciliationRequired },
    items: orderItems || [{ itemId: 'item-1', productId: 'p-1', sellerId: 'old-seller', sellerStoreName: 'Old Store', fulfillmentStatus: 'awaiting_assignment' }],
    sellerIds: ['old-seller'], statusTimeline: [],
  };
  let updated;
  let historyEvent;
  const dataByPath = new Map([
    ['orders/order-1', order],
    ['sellers/new-seller', { status: sellerStatus, storeName: 'New Store' }],
    ['users/new-seller', { status: 'active', role: 'seller' }],
    ['users/admin-1', { status: 'active', role: 'admin' }],
    ['users/seller-actor', { status: 'active', role: 'seller' }],
  ]);
  const ref = (path) => ({
    path,
    get: async () => ({ exists: dataByPath.has(path), data: () => dataByPath.get(path) }),
    collection: (name) => ({ doc: (id) => ref(`${path}/${name}/${id}`) }),
  });
  const actorId = actorRole === 'admin' ? 'admin-1' : 'seller-actor';
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: actorId, email: `${actorRole}@example.invalid` }));
  mock.method(adminDb, 'collection', (name) => name === 'policyAcceptances'
    ? currentPolicyAcceptanceCollection()
    : { doc: (id) => ref(`${name}/${id}`) });
  mock.method(adminDb, 'runTransaction', async (callback) => callback({
    get: async (documentRef) => ({ exists: dataByPath.has(documentRef.path), data: () => dataByPath.get(documentRef.path) }),
    update: (_documentRef, values) => { updated = values; },
    set: (_documentRef, values) => { historyEvent = values; },
  }));
  try {
    const response = await POST(request(body), { params: Promise.resolve({ orderId: 'order-1' }) });
    return { response, updated, historyEvent, order };
  } finally { mock.restoreAll(); }
}

test('admin assignment is atomic, creates an ID for a selected legacy item, and records history', async () => {
  const { response, updated, historyEvent } = await withFixture({
    orderItems: [{ productId: 'p-1', variantSku: 'BLUE', sellerId: 'old-seller', sellerStoreName: 'Old Store', fulfillmentStatus: 'pending' }],
    body: { legacyItemIndex: 0, expectedProductId: 'p-1', expectedVariantSku: 'BLUE', supplierId: 'new-seller', reason: 'Supplier changed' },
  });
  assert.equal(response.status, 200);
  const assigned = updated.items[0];
  assert.ok(assigned.itemId);
  assert.equal(assigned.sellerId, 'new-seller');
  assert.equal(assigned.fulfillmentStatus, 'assigned');
  assert.equal('assignmentHistory' in assigned, false, 'private audit events are not embedded in customer-readable orders');
  assert.equal(historyEvent.previousSupplierId, 'old-seller');
  assert.equal(historyEvent.newSupplierId, 'new-seller');
  assert.equal(historyEvent.actorId, 'admin-1');
  assert.equal(historyEvent.reason, 'Supplier changed');
  assert.equal(updated.sellerIds.includes('new-seller'), true);
});

test('assignment rejects an unpaid or uncertain order without writing', async () => {
  const { response, updated } = await withFixture({ paymentStatus: 'authorized', body: { itemId: 'item-1', supplierId: 'new-seller' } });
  assert.equal(response.status, 409);
  assert.equal(updated, undefined);
});

test('assignment rejects a captured payment that is still under reconciliation', async () => {
  const { response, updated } = await withFixture({
    reconciliationRequired: true,
    body: { itemId: 'item-1', supplierId: 'new-seller' },
  });
  assert.equal(response.status, 409);
  assert.equal(updated, undefined);
});

test('supplier accounts cannot use the admin assignment endpoint', async () => {
  const { response, updated } = await withFixture({ actorRole: 'seller', body: { itemId: 'item-1', supplierId: 'new-seller' } });
  assert.equal(response.status, 403);
  assert.equal(updated, undefined);
});

test('assignment rejects a supplier who is not approved and active', async () => {
  const { response, updated } = await withFixture({ sellerStatus: 'suspended', body: { itemId: 'item-1', supplierId: 'new-seller' } });
  assert.equal(response.status, 400);
  assert.equal(updated, undefined);
});

test('reassignment requires a reason and preserves the reason in the audit record', async () => {
  const existing = [{ itemId: 'item-1', productId: 'p-1', sellerId: 'old-seller', sellerStoreName: 'Old Store', fulfillmentStatus: 'assigned' }];
  const denied = await withFixture({ orderItems: existing, body: { itemId: 'item-1', supplierId: 'new-seller' } });
  assert.equal(denied.response.status, 400);
  assert.equal(denied.updated, undefined);
  const accepted = await withFixture({ orderItems: existing, body: { itemId: 'item-1', supplierId: 'new-seller', reason: 'Supplier capacity unavailable' } });
  assert.equal(accepted.response.status, 200);
  assert.equal(accepted.historyEvent.reason, 'Supplier capacity unavailable');
});
