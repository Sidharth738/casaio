import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'server-only') return undefined;
  return originalLoad.call(this, request, ...args);
};
const repository = await import('@/lib/returns/repository');
const domain = await import('@/lib/returns/domain');
Module._load = originalLoad;

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clone(entry)]));
}

function memoryFirestore(seed = {}, options = {}) {
  const records = new Map(Object.entries(seed).map(([key, value]) => [key, clone(value)]));
  let tail = Promise.resolve();
  let failNextCommit = options.failNextCommit === true;
  class Snapshot {
    constructor(id, data) { this.id = id; this._data = data; this.exists = data !== undefined; }
    data() { return clone(this._data); }
  }
  class Ref {
    constructor(path) { this.path = path; this.id = path.split('/').at(-1); }
    collection(name) { return new Collection(`${this.path}/${name}`); }
  }
  class Query {
    constructor(path, filters = []) { this.path = path; this.filters = filters; }
    where(field, op, value) { return new Query(this.path, [...this.filters, [field, op, value]]); }
    orderBy() { return this; }
    limit() { return this; }
  }
  class Collection extends Query {
    doc(id) { return new Ref(`${this.path}/${id}`); }
  }
  const db = {
    collection(name) { return new Collection(name); },
    seed(path, value) { records.set(path, clone(value)); },
    get(path) { return clone(records.get(path)); },
    paths() { return [...records.keys()]; },
    runTransaction(callback) {
      const execution = tail.then(async () => {
        const writes = [];
        const tx = {
          async get(target) {
            if (target instanceof Query) {
              const prefix = `${target.path}/`;
              const docs = [...records.entries()].filter(([path, value]) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/') &&
                target.filters.every(([field, op, expected]) => op === '==' && value?.[field] === expected))
                .map(([path, value]) => new Snapshot(path.split('/').at(-1), value));
              return { docs, size: docs.length, empty: docs.length === 0 };
            }
            return new Snapshot(target.id, records.get(target.path));
          },
          create(ref, value) {
            if (records.has(ref.path) || writes.some((write) => write.ref.path === ref.path)) throw new Error('already exists');
            writes.push({ type: 'create', ref, value: clone(value) });
          },
          set(ref, value) { writes.push({ type: 'set', ref, value: clone(value) }); },
          update(ref, value) {
            const prior = records.get(ref.path);
            if (prior === undefined) throw new Error('missing');
            writes.push({ type: 'update', ref, value: { ...clone(prior), ...clone(value) } });
          },
        };
        const result = await callback(tx);
        if (failNextCommit) { failNextCommit = false; throw new Error('simulated transaction commit failure'); }
        for (const write of writes) records.set(write.ref.path, write.value);
        return result;
      });
      tail = execution.then(() => undefined, () => undefined);
      return execution;
    },
  };
  return db;
}

function fixture() {
  return memoryFirestore({
    'orders/order-return-1': {
      customerId: 'customer-1', orderNumber: 'CASA-1', orderStatus: 'delivered',
      payment: { method: 'razorpay', status: 'captured' },
      items: [{ itemId: 'order-item_0001', productId: 'product-1', variantSku: 'sku-1', title: 'Lamp',
        sellerId: 'supplier-1', quantity: 2, unitPrice: 100, totalPrice: 200 }],
    },
    'shipments/shipment-1': {
      orderId: 'order-return-1', itemIds: ['order-item_0001'], status: 'delivered',
      carrierConfirmedDeliveredAt: '2026-12-01T12:00:00.000Z', reconciliationRequired: false,
      parcels: [{ id: 'parcel-0', orderItemId: 'order-item_0001', unitIndex: 0 }, { id: 'parcel-1', orderItemId: 'order-item_0001', unitIndex: 1 }],
    },
  });
}

function request(unitIndexes = [0], reasonCode = 'damaged') {
  return domain.parseReturnRequest({ reasonCode, items: [{ itemId: 'order-item_0001', unitIndexes }] });
}

const submit = (db, key, unitIndexes = [0]) => repository.submitReturnRequest(db, {
  orderId: 'order-return-1', customerId: 'customer-1', idempotencyKey: key,
  request: request(unitIndexes), now: new Date('2026-12-03T12:00:00.000Z'),
});

test('return case, unit records, deterministic unit claim, and immutable creation event are committed together', async () => {
  const db = fixture();
  const result = await submit(db, 'return_request_key_0001', [0, 1]);
  assert.equal(result.kind, 'created');
  assert.equal(result.state, 'evidence_review');
  assert.equal(db.paths().filter((path) => path.startsWith(`returnRequests/${result.returnId}/items/`)).length, 2);
  assert.equal(db.paths().filter((path) => path.startsWith(`returnRequests/${result.returnId}/events/`)).length, 1);
  assert.equal(db.paths().filter((path) => path.startsWith('returnUnitClaims/')).length, 2);
  assert.equal(db.get(`returnRequests/${result.returnId}`).eligibility[0].reason, 'provider_delivery_time_semantics_unverified');
  assert.equal(db.get('orders/order-return-1').payment.status, 'captured');
  assert.equal(db.paths().some((path) => path.includes('refundAttempts') || path.startsWith('products/')), false);
});

test('same idempotency key replays the existing return case without duplicate units', async () => {
  const db = fixture();
  const first = await submit(db, 'return_request_key_0002');
  const second = await submit(db, 'return_request_key_0002');
  assert.equal(second.kind, 'duplicate');
  assert.equal(second.returnId, first.returnId);
  assert.equal(db.paths().filter((path) => path.startsWith('returnRequests/')).length, 3);
});

test('reusing an idempotency key with a different request is rejected', async () => {
  const db = fixture();
  await submit(db, 'return_request_key_0010', [0]);
  const changed = await repository.submitReturnRequest(db, {
    orderId: 'order-return-1', customerId: 'customer-1', idempotencyKey: 'return_request_key_0010',
    request: request([1], 'defective'), now: new Date('2026-12-03T12:00:00.000Z'),
  });
  assert.equal(changed.kind, 'conflict');
});

test('different concurrent requests cannot claim the same physical unit', async () => {
  const db = fixture();
  const results = await Promise.all([
    submit(db, 'return_request_key_0003'),
    submit(db, 'return_request_key_0004'),
  ]);
  assert.deepEqual(results.map((result) => result.kind).sort(), ['conflict', 'created']);
  assert.equal(db.paths().filter((path) => path.startsWith('returnUnitClaims/')).length, 1);
});

test('a conflicting unit in a multi-unit request leaves no partial case or claims', async () => {
  const db = fixture();
  const first = await submit(db, 'return_request_key_0005', [1]);
  assert.equal(first.kind, 'created');
  const pathsBefore = db.paths().length;
  const second = await submit(db, 'return_request_key_0006', [0, 1]);
  assert.equal(second.kind, 'conflict');
  assert.equal(db.paths().length, pathsBefore);
});

test('failed transaction commit leaves no case, event, item, or claim writes', async () => {
  const db = memoryFirestore({
    'orders/order-return-1': fixture().get('orders/order-return-1'),
    'shipments/shipment-1': fixture().get('shipments/shipment-1'),
  }, { failNextCommit: true });
  await assert.rejects(submit(db, 'return_request_key_0007'));
  assert.equal(db.paths().some((path) => path.startsWith('returnRequests/') || path.startsWith('returnUnitClaims/')), false);
});

test('only an admin can reject and release active claims; stale decisions conflict', async () => {
  const db = fixture();
  const created = await submit(db, 'return_request_key_0008');
  const claimPath = db.paths().find((path) => path.startsWith('returnUnitClaims/'));
  const customerResult = await repository.transitionReturnRequest(db, {
    returnId: created.returnId, expectedVersion: 1, nextState: 'rejected',
    actor: { uid: 'customer-1', role: 'customer' }, reason: 'Customer cannot make admin decisions',
  });
  assert.equal(customerResult.kind, 'invalid_transition');
  const rejected = await repository.transitionReturnRequest(db, {
    returnId: created.returnId, expectedVersion: 1, nextState: 'rejected',
    actor: { uid: 'admin-1', role: 'admin' }, reason: 'Reviewed evidence and rejected request',
  });
  assert.equal(rejected.kind, 'transitioned');
  assert.equal(db.get(claimPath).state, 'released');
  const stale = await repository.transitionReturnRequest(db, {
    returnId: created.returnId, expectedVersion: 1, nextState: 'closed',
    actor: { uid: 'admin-2', role: 'admin' }, reason: 'Second administrator attempts stale transition',
  });
  assert.equal(stale.kind, 'conflict');
});

test('concurrent administrator decisions serialize through the expected state version', async () => {
  const db = fixture();
  const created = await submit(db, 'return_request_key_0010');
  const outcomes = await Promise.all([
    repository.transitionReturnRequest(db, {
      returnId: created.returnId, expectedVersion: 1, nextState: 'under_review',
      actor: { uid: 'admin-1', role: 'admin' }, reason: 'Reviewed the shipment source documentation', evidenceReference: 'evidence-doc-001',
    }),
    repository.transitionReturnRequest(db, {
      returnId: created.returnId, expectedVersion: 1, nextState: 'rejected',
      actor: { uid: 'admin-2', role: 'admin' }, reason: 'Reviewed the request and determined it cannot proceed',
    }),
  ]);
  assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ['conflict', 'transitioned']);
  assert.equal(db.get(`returnRequests/${created.returnId}`).stateVersion, 2);
  assert.equal(db.paths().filter((path) => path.startsWith(`returnRequests/${created.returnId}/events/`)).length, 2);
});

test('approval leaves unit claims active and does not create refund or inventory writes', async () => {
  const db = fixture();
  const created = await submit(db, 'return_request_key_0011');
  const claimPath = db.paths().find((path) => path.startsWith('returnUnitClaims/'));
  assert.equal((await repository.transitionReturnRequest(db, {
    returnId: created.returnId, expectedVersion: 1, nextState: 'under_review',
    actor: { uid: 'admin-1', role: 'admin' }, reason: 'Reviewed source records for this item', evidenceReference: 'evidence-doc-002',
  })).kind, 'transitioned');
  assert.equal((await repository.transitionReturnRequest(db, {
    returnId: created.returnId, expectedVersion: 2, nextState: 'approved',
    actor: { uid: 'admin-1', role: 'admin' }, reason: 'Approved after reviewing the request evidence',
  })).kind, 'transitioned');
  assert.equal(db.get(claimPath).state, 'active');
  assert.equal(db.get('orders/order-return-1').payment.status, 'captured');
  assert.equal(db.paths().some((path) => path.includes('refundAttempts') || path.startsWith('products/')), false);
});

test('legacy items without stable IDs require manual support and are not guessed', async () => {
  const db = fixture();
  const order = db.get('orders/order-return-1');
  delete order.items[0].itemId;
  db.seed('orders/order-return-1', order);
  const result = await submit(db, 'return_request_key_0009');
  assert.equal(result.kind, 'manual_review_required');
  assert.equal(db.paths().some((path) => path.startsWith('returnRequests/') || path.startsWith('returnUnitClaims/')), false);
});
