import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';
import { adminDb } from '@/lib/firebase/admin';

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const { POST } = await import('@/app/api/delivery/tracking-webhook/route');
Module._resolveFilename = originalResolveFilename;

const payload = {
  awb: 'MASTER12345', courier_name: 'Carrier', current_status: 'Delivered', current_status_id: 7,
  shipment_status: 'Delivered', shipment_status_id: 7, current_timestamp: 'provider-time',
};
const request = (body = payload) => ({ headers: new Headers({ 'x-api-key': 'test-webhook-key' }), body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify(body))); controller.close(); } }) });

function setup(initialShipment, afterLookup) {
  const docs = new Map([['shipments/shipment-1', initialShipment]]);
  const makeRef = (path) => ({
    path, id: path.split('/').at(-1),
    collection: (name) => ({ doc: (id) => makeRef(`${path}/${name}/${id}`) }),
  });
  mock.method(adminDb, 'collection', (name) => {
    if (name === 'shipments') return { where: () => ({ limit: () => ({ get: async () => {
      const entries = [...docs.entries()].filter(([path, data]) => path.startsWith('shipments/') && path.split('/').length === 2 && data.awbNumber === payload.awb);
      const result = { size: entries.length, docs: entries.map(([path, data]) => ({ ref: makeRef(path), id: path.split('/').at(-1), data: () => data })) };
      afterLookup?.(docs);
      return result;
    } }) }) };
    if (name === 'returnRequests') return { where: (field, operator, expected) => ({ limit: (limit) => ({ isQuery: true, collectionName: name, field, operator, expected, limit }) }) };
    throw new Error(`Unexpected collection ${name}`);
  });
  mock.method(adminDb, 'runTransaction', async (callback) => {
    const writes = [];
    const tx = {
      get: async (ref) => {
        if (ref.isQuery) {
          const entries = [...docs.entries()].filter(([path, data]) => path.startsWith(`${ref.collectionName}/`) && path.split('/').length === 2 &&
            ref.operator === 'array-contains' && Array.isArray(data[ref.field]) && data[ref.field].includes(ref.expected)).slice(0, ref.limit);
          return { docs: entries.map(([path, data]) => ({ id: path.split('/').at(-1), ref: makeRef(path), data: () => data })) };
        }
        return { exists: docs.has(ref.path), data: () => docs.get(ref.path) };
      },
      create: (ref, data) => writes.push({ kind: 'create', ref, data }),
      update: (ref, data) => writes.push({ kind: 'update', ref, data }),
    };
    const result = await callback(tx);
    for (const write of writes) docs.set(write.ref.path, write.kind === 'update' ? { ...docs.get(write.ref.path), ...write.data } : write.data);
    return result;
  });
  return docs;
}

test('unknown master AWB is rejected and a duplicate carrier webhook event is idempotent at shipment level', async () => {
  mock.restoreAll();
  const oldToken = process.env.SHIPROCKET_WEBHOOK_TOKEN;
  process.env.SHIPROCKET_WEBHOOK_TOKEN = 'test-webhook-key';
  try {
    setup({ id: 'shipment-1', awbNumber: 'DIFFERENT123' });
    const unknown = await POST(request());
    assert.equal(unknown.status, 404);

    mock.restoreAll();
    const docs = setup({ id: 'shipment-1', awbNumber: payload.awb, status: 'in_transit', parcels: [{ id: 'p1', status: 'measured' }] });
    const first = await POST(request());
    const second = await POST(request());
    assert.equal(first.status, 200);
    assert.equal((await second.json()).duplicate, true);
    assert.equal(docs.get('shipments/shipment-1').status, 'delivered');
    assert.equal(docs.get('shipments/shipment-1').parcels[0].status, 'measured');
    assert.equal([...docs.keys()].filter((path) => path.includes('/events/')).length, 1);
  } finally {
    if (oldToken === undefined) delete process.env.SHIPROCKET_WEBHOOK_TOKEN;
    else process.env.SHIPROCKET_WEBHOOK_TOKEN = oldToken;
    mock.restoreAll();
  }
});

test('master AWB is rechecked transactionally after the initial unique-match lookup', async () => {
  mock.restoreAll();
  const oldToken = process.env.SHIPROCKET_WEBHOOK_TOKEN;
  process.env.SHIPROCKET_WEBHOOK_TOKEN = 'test-webhook-key';
  try {
    const docs = setup({ id: 'shipment-1', awbNumber: payload.awb, status: 'in_transit' }, (current) => {
      current.set('shipments/shipment-1', { ...current.get('shipments/shipment-1'), awbNumber: 'CHANGED12345' });
    });
    const result = await POST(request());
    assert.equal(result.status, 404);
    assert.equal([...docs.keys()].filter((path) => path.includes('/events/')).length, 0);
  } finally {
    if (oldToken === undefined) delete process.env.SHIPROCKET_WEBHOOK_TOKEN;
    else process.env.SHIPROCKET_WEBHOOK_TOKEN = oldToken;
    mock.restoreAll();
  }
});

test('ambiguous duplicate master AWB matches are rejected', async () => {
  mock.restoreAll();
  const oldToken = process.env.SHIPROCKET_WEBHOOK_TOKEN;
  process.env.SHIPROCKET_WEBHOOK_TOKEN = 'test-webhook-key';
  try {
    const docs = setup({ id: 'shipment-1', awbNumber: payload.awb, status: 'in_transit' });
    docs.set('shipments/shipment-2', { id: 'shipment-2', awbNumber: payload.awb, status: 'in_transit' });
    const result = await POST(request());
    assert.equal(result.status, 404);
    assert.equal([...docs.keys()].filter((path) => path.includes('/events/')).length, 0);
  } finally {
    if (oldToken === undefined) delete process.env.SHIPROCKET_WEBHOOK_TOKEN;
    else process.env.SHIPROCKET_WEBHOOK_TOKEN = oldToken;
    mock.restoreAll();
  }
});

test('carrier tracking correction moves associated return cases into evidence review', async () => {
  mock.restoreAll();
  const oldToken = process.env.SHIPROCKET_WEBHOOK_TOKEN;
  process.env.SHIPROCKET_WEBHOOK_TOKEN = 'test-webhook-key';
  try {
    const returnId = 'a'.repeat(64);
    const docs = setup({ id: 'shipment-1', awbNumber: payload.awb, status: 'delivered',
      carrierConfirmedDeliveredAt: '2026-12-01T00:00:00.000Z', reconciliationRequired: false }, () => {});
    docs.set(`returnRequests/${returnId}`, {
      id: returnId, orderId: 'order-1', customerId: 'customer-1', shipmentIds: ['shipment-1'],
      state: 'under_review', stateVersion: 2,
      eligibility: [{ shipmentId: 'shipment-1', outcome: 'eligible', timestampSource: 'verified_provider_delivery_time' }],
    });
    const correction = { ...payload, current_status: 'RTO Initiated', current_status_id: 9, shipment_status: 'RTO Initiated', shipment_status_id: 9 };
    const response = await POST(request(correction));
    assert.equal(response.status, 200);
    const held = docs.get(`returnRequests/${returnId}`);
    assert.equal(held.state, 'evidence_review');
    assert.equal(held.stateVersion, 3);
    assert.equal(held.eligibility[0].outcome, 'manual_review');
    assert.equal(held.eligibility[0].reason, 'carrier_tracking_correction_requires_review');
    assert.equal(docs.get('shipments/shipment-1').reconciliationRequired, true);
    assert.equal([...docs.keys()].some((path) => path === `returnRequests/${returnId}/events/v3`), true);
  } finally {
    if (oldToken === undefined) delete process.env.SHIPROCKET_WEBHOOK_TOKEN;
    else process.env.SHIPROCKET_WEBHOOK_TOKEN = oldToken;
    mock.restoreAll();
  }
});
