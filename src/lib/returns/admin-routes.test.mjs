import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { FieldPath } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { currentPolicyAcceptanceCollection } from '@/lib/firebase/policy-acceptance-test-fixture.mjs';
import Module from 'node:module';
import { resolve } from 'node:path';

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const [{ GET: listGet }, { GET: detailGet }, adminView] = await Promise.all([
  import('@/app/api/admin/returns/route'),
  import('@/app/api/admin/returns/[returnId]/route'),
  import('@/lib/returns/admin-view'),
]);
Module._resolveFilename = originalResolveFilename;

const idA = 'a'.repeat(64);
const idB = 'b'.repeat(64);
const ts = (ms) => ({ toMillis: () => ms, toDate: () => new Date(ms) });
let identity = { uid: 'admin-1', role: 'admin', status: 'active' };
let records = [];
let caseItems = [];
let auditEvents = [];
let orderRecord = null;
let shipmentRecord = null;

function makeSnapshot(id, record) {
  return {
    id,
    data: () => record,
    get: (key) => record[key],
    ref: { collection: () => ({ get: async () => ({ docs: [] }) }) },
  };
}

function matchesFilters(record, filters) {
  return filters.every(({ field, op, value }) => {
    const actual = record[field];
    if (op === '==') return actual === value;
    const left = typeof actual?.toMillis === 'function' ? actual.toMillis() : 0;
    const right = typeof value?.toMillis === 'function' ? value.toMillis() : 0;
    return op === '>=' ? left >= right : op === '<' ? left < right : true;
  });
}

function makeQuery(initialFilters = []) {
  const filters = [...initialFilters];
  let cursor = null;
  let maximum = 100;
  const builder = {
    where(field, op, value) { filters.push({ field, op, value }); return builder; },
    orderBy() { return builder; },
    startAfter(...values) {
      if (values.length === 1 && values[0]?.id) cursor = { id: values[0].id, millis: values[0].get('createdAt').toMillis() };
      else cursor = { millis: values[0].toMillis(), id: values[1] };
      return builder;
    },
    limit(value) { maximum = value; return builder; },
    count() { return { get: async () => ({ data: () => ({ count: records.filter((record) => matchesFilters(record.data, filters)).length }) }) }; },
    async get() {
      const ordered = records.filter((record) => matchesFilters(record.data, filters)).sort((a, b) => {
        const timeDelta = b.data.createdAt.toMillis() - a.data.createdAt.toMillis();
        return timeDelta || b.id.localeCompare(a.id);
      }).filter((record) => !cursor || record.data.createdAt.toMillis() < cursor.millis ||
        (record.data.createdAt.toMillis() === cursor.millis && record.id < cursor.id));
      const docs = ordered.slice(0, maximum).map((record) => makeSnapshot(record.id, record.data));
      return { docs, size: docs.length, empty: docs.length === 0 };
    },
  };
  return builder;
}

function collection(name) {
  if (name === 'policyAcceptances') return currentPolicyAcceptanceCollection();
  if (name === 'users') return { doc: () => ({ get: async () => ({ exists: true, data: () => identity }) }) };
  if (name === 'returnRequests') return {
    where: (field, op, value) => makeQuery([{ field, op, value }]),
    orderBy: () => makeQuery(),
    doc: (id) => ({
      id,
      get: async () => ({ exists: id === idA, id, data: () => records.find((record) => record.id === id)?.data }),
      collection: (child) => child === 'items'
        ? ({ get: async () => ({ docs: caseItems.map((item, index) => makeSnapshot(`private-allocation-${index}`, item)) }) })
        : ({ orderBy: () => ({ get: async () => ({ docs: auditEvents.map((event, index) => makeSnapshot(`v${index + 1}`, event)) }) }) }),
    }),
  };
  if (name === 'orders') return { doc: () => ({ get: async () => ({ exists: Boolean(orderRecord), data: () => orderRecord }) }) };
  if (name === 'shipments') return { doc: () => ({ get: async () => ({ exists: Boolean(shipmentRecord), data: () => shipmentRecord }) }) };
  throw new Error(`Unexpected collection ${name}`);
}

function authenticate() {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: identity.uid }));
  mock.method(adminDb, 'collection', collection);
}

function request(url, init = {}) {
  return new NextRequest(`http://casaio.test${url}`, { ...init, headers: { cookie: 'casaio_session=valid', ...(init.headers || {}) } });
}

afterEach(() => {
  mock.restoreAll();
  identity = { uid: 'admin-1', role: 'admin', status: 'active' };
  records = []; caseItems = []; auditEvents = []; orderRecord = null; shipmentRecord = null;
});

test('admin queue returns accurate state counts and stable cursor pagination', async () => {
  authenticate();
  records = [
    { id: idA, data: { orderId: 'order-old', orderNumber: 'CASA-OLD', state: 'requested', stateVersion: 1, reasonCode: 'damaged', createdAt: ts(1000) } },
    { id: idB, data: { orderId: 'order-new', orderNumber: 'CASA-NEW', state: 'evidence_review', stateVersion: 2, reasonCode: 'wrong_item', createdAt: ts(2000) } },
  ];
  const firstResponse = await listGet(request('/api/admin/returns?state=all&pageSize=1'));
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json();
  assert.equal(first.returns[0].id, idB);
  assert.equal(first.counts.requested, 1);
  assert.equal(first.counts.evidence_review, 1);
  assert.ok(first.nextCursor);

  const secondResponse = await listGet(request(`/api/admin/returns?state=all&pageSize=1&cursor=${encodeURIComponent(first.nextCursor)}`));
  const second = await secondResponse.json();
  assert.equal(second.returns[0].id, idA);
  assert.equal(second.nextCursor, null);
});

test('admin queue validates filters and applies date, reason and reference searches', async () => {
  authenticate();
  records = [
    { id: idA, data: { orderId: 'order-1', orderNumber: 'CASA-100', state: 'requested', stateVersion: 1, reasonCode: 'damaged', createdAt: ts(Date.parse('2026-12-03T12:00:00Z')) } },
    { id: idB, data: { orderId: 'order-2', orderNumber: 'CASA-200', state: 'requested', stateVersion: 1, reasonCode: 'wrong_item', createdAt: ts(Date.parse('2026-12-05T12:00:00Z')) } },
  ];
  assert.equal((await listGet(request('/api/admin/returns?from=2026-12-04&to=2026-12-06&reason=wrong_item&orderReference=CASA-200'))).status, 200);
  const result = await (await listGet(request(`/api/admin/returns?state=all&reason=damaged&returnReference=${idA.slice(0, 8)}`))).json();
  assert.deepEqual(result.returns.map((entry) => entry.id), [idA]);
  assert.equal((await listGet(request('/api/admin/returns?pageSize=500'))).status, 400);
  assert.equal((await listGet(request('/api/admin/returns?from=2026-99-99'))).status, 400);
  assert.equal((await listGet(request('/api/admin/returns?reason=not-a-reason'))).status, 400);
  assert.equal(FieldPath.documentId().toString(), '__name__');
});

test('admin detail projects necessary evidence and history without private allocation/provider payloads', async () => {
  authenticate();
  records = [{ id: idA, data: {
    orderId: 'order-1', orderNumber: 'CASA-100', customerId: 'customer-secret-id', state: 'evidence_review', stateVersion: 1,
    reasonCode: 'damaged', description: 'Box arrived damaged', createdAt: ts(1000), updatedAt: ts(1000), requestFingerprint: 'private-fingerprint',
    eligibility: [{ outcome: 'manual_review', reason: 'provider_delivery_time_semantics_unverified', timestampSource: 'unverified_webhook_receipt', deliveryTimestamp: '2026-12-01T12:00:00Z', shipmentId: 'shipment-1', parcelId: 'parcel-1' }],
    shipmentIds: ['shipment-1'],
  } }];
  caseItems = [{ allocationId: 'private-allocation-id', orderItemId: 'order-item-1', unitIndex: 0, title: 'Lamp', variantSku: 'L-1', supplierId: 'supplier-snapshot', unitPrice: 1234, deliveryEvidence: { outcome: 'manual_review', reason: 'provider_delivery_time_semantics_unverified', timestampSource: 'unverified_webhook_receipt' }, shipmentId: 'shipment-1', parcelId: 'parcel-1' }];
  auditEvents = [{ actorUid: 'admin-1', actorRole: 'admin', previousState: 'requested', nextState: 'evidence_review', previousVersion: 1, nextVersion: 2, reason: 'Reviewed delivery evidence', evidenceReference: 'provider-event-1', createdAt: ts(1500), rawPayload: { secret: 'excluded' } }];
  orderRecord = { customerDetails: { name: 'Customer', email: 'c@example.test', phone: '9999999999' }, items: [{ itemId: 'order-item-1', sellerId: 'seller-1', sellerStoreName: 'Seller Store', trackingDetails: { deliveredAt: '2026-12-01T14:00:00Z' } }] };
  shipmentRecord = { status: 'delivered', reconciliationRequired: true, carrierConfirmedDeliveredAt: '2026-12-01T12:00:00Z', providerDeliveryTimestamp: 'provider-local-time', awbNumber: 'awb-1', courierName: 'Carrier', parcels: [{ id: 'parcel-1', orderItemId: 'order-item-1', unitIndex: 0, status: 'measured', secretField: 'excluded' }], rawPayload: { token: 'excluded' } };
  const response = await detailGet(request(`/api/admin/returns/${idA}`), { params: Promise.resolve({ returnId: idA }) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.customer.email, 'c@example.test');
  assert.equal(body.items[0].supplierName, 'Seller Store');
  assert.equal(body.items[0].supplierReportedDeliveredAt, '2026-12-01T14:00:00.000Z');
  assert.equal(body.shipments[0].reconciliationRequired, true);
  assert.equal(body.shipments[0].carrierConfirmedDeliveredAt, '2026-12-01T12:00:00.000Z');
  assert.equal(body.events[0].reason, 'Reviewed delivery evidence');
  assert.equal('requestFingerprint' in body.returnRequest, false);
  assert.equal('allocationId' in body.items[0], false);
  assert.equal('unitPrice' in body.items[0], false);
  assert.equal('rawPayload' in body.shipments[0], false);
  assert.equal('rawPayload' in body.events[0], false);
});

test('customer and inactive admin cannot access the admin return APIs', async () => {
  for (const role of ['customer', 'seller']) {
    identity = { uid: `${role}-1`, role, status: 'active' };
    authenticate();
    assert.equal((await listGet(request('/api/admin/returns'))).status, 403);
    assert.equal((await detailGet(request(`/api/admin/returns/${idA}`), { params: Promise.resolve({ returnId: idA }) })).status, 403);
    mock.restoreAll();
  }
  identity = { uid: 'admin-paused', role: 'admin', status: 'suspended' };
  authenticate();
  assert.equal((await listGet(request('/api/admin/returns'))).status, 403);
});

test('evidence and state projections keep uncertain delivery and approval distinct', () => {
  const response = adminView.projectAdminEligibility([{ reason: 'legacy_item_identity_missing', timestampSource: 'missing' }]);
  assert.match(response[0].reason, /stable item identity/);
  assert.equal('actorUid' in response[0], false);
  assert.match(adminView.projectAdminEligibility([])[0].reason, /missing or malformed/);
  assert.equal(adminView.returnStateLabel('approved'), 'Approved');
  assert.deepEqual(adminView.RETURN_TRANSITIONS.approved, []);
  assert.equal(adminView.APPROVED_RETURN_WARNING, 'Return approved. This does not mean a refund has been issued.');
  assert.equal(adminView.eligibilityReasonLabel('unknown-internal-value'), 'The recorded eligibility reason is not recognized and needs manual review.');
});
