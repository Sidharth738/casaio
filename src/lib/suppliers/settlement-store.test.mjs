import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import Module from 'node:module';

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const {
  listSupplierEarningCandidates, recordManualSupplierSettlement, recordSupplierEarning,
} = await import('@/lib/suppliers/settlement-store');
const { supplierEarningId, supplierFinanceSnapshotId, supplierSettlementId } = await import('@/lib/suppliers/settlement-model');
const { deterministicReturnUnitClaimId } = await import('@/lib/returns/domain');
Module._resolveFilename = originalResolveFilename;

const orderId = 'supplier-order-1';
const itemId = 'supplier-item-1';
const supplierId = 'supplier-one';
const now = new Date('2026-12-09T12:00:00.000Z');
const baseOrder = () => ({
  id: orderId, supplierEarningsPolicyVersion: 1, orderNumber: 'CSO-001', orderStatus: 'processing', cancellationStatus: 'none',
  payment: { method: 'razorpay', status: 'captured', reconciliationRequired: false, refundedAmountPaise: 0 },
  items: [{ itemId, productId: 'product-one', title: 'Lamp', sellerId: supplierId, quantity: 2 }],
});

function clone(value) { try { return structuredClone(value); } catch { return value; } }

function makeDb(seed = {}) {
  const records = new Map(Object.entries(seed).map(([key, value]) => [key, clone(value)]));
  let queue = Promise.resolve();
  function ref(path) {
    return { id: path.split('/').at(-1), path,
      collection: (name) => collection(`${path}/${name}`),
      get: async () => { const data = records.get(path); return { exists: data !== undefined, id: path.split('/').at(-1), ref: ref(path), data: () => clone(data) }; },
    };
  }
  function query(path, field, value, max, orderField) {
    const shaped = { path, field, value, max, orderField,
      limit(count) { return query(path, field, value, count, orderField); },
      orderBy(name) { return query(path, field, value, max, name); },
      async get() { return querySnapshot(shaped); },
    };
    return shaped;
  }
  function collection(path) {
    return { path,
      doc: (id) => ref(`${path}/${id}`),
      where: (field, _op, value) => query(path, field, value, 1000),
      orderBy: (field) => query(path, undefined, undefined, 1000, field),
      limit: (max) => query(path, undefined, undefined, max),
      async get() { return querySnapshot(query(path, undefined, undefined, 1000)); },
    };
  }
  function querySnapshot(q) {
    let docs = [...records.entries()]
      .filter(([path, value]) => path.startsWith(`${q.path}/`) && path.split('/').length === q.path.split('/').length + 1 &&
        (q.field === undefined || value?.[q.field] === q.value))
      .map(([path, value]) => ({ id: path.split('/').at(-1), ref: ref(path), data: () => clone(value) }));
    if (q.orderField) docs = docs.sort((a, b) => String(b.data()?.[q.orderField] || '').localeCompare(String(a.data()?.[q.orderField] || '')));
    return { docs: docs.slice(0, q.max), size: Math.min(docs.length, q.max), empty: docs.length === 0 };
  }
  const db = {
    collection,
    doc: (path) => ref(path),
    runTransaction(callback) {
      const run = queue.then(async () => {
        const writes = []; let wrote = false;
        const tx = {
          async get(target) {
            assert.equal(wrote, false, 'transaction performed a read after a write');
            if ('path' in target && 'field' in target) return querySnapshot(target);
            const data = records.get(target.path);
            return { exists: data !== undefined, id: target.id, ref: target, data: () => clone(data) };
          },
          create(target, value) { wrote = true; writes.push(() => { assert.equal(records.has(target.path), false, `duplicate create ${target.path}`); records.set(target.path, clone(value)); }); },
          update(target, value) { wrote = true; writes.push(() => { assert.ok(records.has(target.path), `missing update ${target.path}`); records.set(target.path, { ...records.get(target.path), ...clone(value) }); }); },
        };
        const result = await callback(tx); writes.forEach((write) => write()); return result;
      });
      queue = run.then(() => undefined, () => undefined);
      return run;
    },
    seed(path, value) { records.set(path, clone(value)); },
    get(path) { return clone(records.get(path)); },
    entries() { return [...records.entries()].map(([path, value]) => [path, clone(value)]); },
  };
  return db;
}

function seedReadyUnit(db, overrides = {}) {
  const order = { ...baseOrder(), ...(overrides.order || {}) };
  const deliveredAt = overrides.deliveredAt || '2026-12-01T00:00:00.000Z';
  const shipment = {
    orderId, supplierId, status: 'delivered', statusSource: 'shiprocket', carrierConfirmedDeliveredAt: deliveredAt,
    reconciliationRequired: false, manualOperations: false,
    parcels: [{ id: 'parcel-one', orderItemId: itemId, unitIndex: 0, supplierId }, { id: 'parcel-two', orderItemId: itemId, unitIndex: 1, supplierId }],
  };
  db.seed(`orders/${orderId}`, order);
  db.seed(`orderItemFinanceSnapshots/${supplierFinanceSnapshotId(orderId, itemId)}`, {
    schemaVersion: 1, orderId, itemId, productId: 'product-one', supplierId, quantity: 2, wholesaleUnitAmountPaise: 5000, currency: 'INR',
  });
  db.seed('shipments/shipment-one', shipment);
  if (overrides.claimState) db.seed(`returnUnitClaims/${deterministicReturnUnitClaimId(orderId, itemId, 0)}`, { state: overrides.claimState });
  if (overrides.returnState) {
    db.seed('returnRequests/return-one', { orderId, state: overrides.returnState });
    db.seed('returnRequests/return-one/items/unit', { orderItemId: itemId, unitIndex: 0 });
  }
  if (overrides.refundAttempt) db.seed(`orders/${orderId}/refundAttempts/attempt-one`, { state: overrides.refundAttempt });
  return { order, shipment };
}

const earningInput = (unitIndex = 0, amountPaise = 4200) => ({
  orderId, itemId, unitIndex, amountPaise, reason: 'Verified against approved supplier settlement evidence.',
  evidenceReference: 'finance-file-settlement-001', accountingEvidenceReference: 'accountant-note-settlement-001',
});

test('historical orders and missing wholesale snapshots are review-only and never create an earning', async () => {
  const historical = makeDb(); seedReadyUnit(historical, { order: { supplierEarningsPolicyVersion: undefined } });
  const historicalList = await listSupplierEarningCandidates({ db: historical, now });
  assert.equal(historicalList.candidates[0].state, 'historical_excluded');
  assert.equal((await recordSupplierEarning(earningInput(), 'owner-uid', historical, now)).kind, 'blocked');
  assert.equal(historical.entries().some(([path]) => path.startsWith('supplierEarnings/')), false);

  const missing = makeDb(); seedReadyUnit(missing);
  missing.seed(`orderItemFinanceSnapshots/${supplierFinanceSnapshotId(orderId, itemId)}`, { schemaVersion: 1, orderId, itemId, productId: 'product-one', supplierId, quantity: 2, currency: 'INR' });
  const result = await listSupplierEarningCandidates({ db: missing, now });
  assert.equal(result.candidates[0].state, 'financial_review_required');
  assert.equal((await recordSupplierEarning(earningInput(), 'owner-uid', missing, now)).kind, 'blocked');
});

test('delivery, return-window, return claim, refund and payment reconciliation gates fail closed', async () => {
  const early = makeDb(); seedReadyUnit(early, { deliveredAt: '2026-12-05T00:00:00.000Z' });
  assert.equal((await listSupplierEarningCandidates({ db: early, now })).candidates[0].state, 'return_window_open');

  for (const overrides of [
    { claimState: 'active' }, { returnState: 'under_review' }, { refundAttempt: 'failed' },
    { order: { payment: { method: 'razorpay', status: 'captured', reconciliationRequired: true } } },
    { order: { payment: { method: 'razorpay', status: 'captured', refundedAmountPaise: 1 } } },
  ]) {
    const db = makeDb(); seedReadyUnit(db, overrides);
    assert.equal((await recordSupplierEarning(earningInput(), 'owner-uid', db, now)).kind, 'blocked', JSON.stringify(overrides));
    assert.equal(db.entries().some(([path]) => path.startsWith('supplierEarnings/')), false);
  }
});

test('owner records an exact paise earning once and a repeated unit cannot create a second balance', async () => {
  const db = makeDb(); seedReadyUnit(db);
  assert.equal((await recordSupplierEarning(earningInput(0, 5001), 'owner-uid', db, now)).kind, 'blocked');
  assert.equal((await recordSupplierEarning(earningInput(0), 'owner-uid', db, now)).kind, 'recorded');
  assert.equal((await recordSupplierEarning(earningInput(0), 'owner-uid', db, now)).kind, 'duplicate');
  const id = supplierEarningId(orderId, itemId, 0);
  assert.equal(db.get(`supplierEarnings/${id}`).amountPaise, 4200);
  assert.equal(db.get(`supplierEarnings/${id}`).wholesaleUnitAmountPaise, 5000);
  assert.equal(db.entries().filter(([path]) => path === `supplierEarnings/${id}`).length, 1);
  assert.equal(db.get(`supplierEarnings/${id}/events/recorded`).actorUid, 'owner-uid');
});

test('supplier-specific commission is not guessed; owner evidence records distinct final amounts', async () => {
  const db = makeDb();
  const { order } = seedReadyUnit(db);
  const secondItemId = 'supplier-item-two';
  const secondSupplierId = 'supplier-two';
  order.items.push({ itemId: secondItemId, productId: 'product-two', title: 'Table', sellerId: secondSupplierId, quantity: 1 });
  db.seed(`orders/${orderId}`, order);
  db.seed(`orderItemFinanceSnapshots/${supplierFinanceSnapshotId(orderId, secondItemId)}`, {
    schemaVersion: 1, orderId, itemId: secondItemId, productId: 'product-two', supplierId: secondSupplierId,
    quantity: 1, wholesaleUnitAmountPaise: 5000, currency: 'INR',
  });
  db.seed('shipments/shipment-two', {
    orderId, supplierId: secondSupplierId, status: 'delivered', statusSource: 'shiprocket',
    carrierConfirmedDeliveredAt: '2026-12-01T00:00:00.000Z', reconciliationRequired: false, manualOperations: false,
    parcels: [{ id: 'parcel-three', orderItemId: secondItemId, unitIndex: 0, supplierId: secondSupplierId }],
  });

  const first = await recordSupplierEarning(earningInput(0, 4200), 'owner-uid', db, now);
  const second = await recordSupplierEarning({ ...earningInput(0, 3900), itemId: secondItemId }, 'owner-uid', db, now);
  assert.equal(first.kind, 'recorded');
  assert.equal(second.kind, 'recorded');
  const firstRecord = db.get(`supplierEarnings/${supplierEarningId(orderId, itemId, 0)}`);
  const secondRecord = db.get(`supplierEarnings/${supplierEarningId(orderId, secondItemId, 0)}`);
  assert.equal(firstRecord.supplierId, supplierId);
  assert.equal(secondRecord.supplierId, secondSupplierId);
  assert.equal(firstRecord.amountPaise, 4200);
  assert.equal(secondRecord.amountPaise, 3900);
  assert.equal('commissionRate' in firstRecord, false);
  assert.equal('commissionRate' in secondRecord, false);
});

test('concurrent unit earning attempts converge on one immutable amount record', async () => {
  const db = makeDb(); seedReadyUnit(db);
  const results = await Promise.all([
    recordSupplierEarning(earningInput(), 'owner-uid', db, now),
    recordSupplierEarning(earningInput(), 'owner-uid', db, now),
  ]);
  assert.deepEqual(results.map((result) => result.kind).sort(), ['duplicate', 'recorded']);
  assert.equal(db.entries().filter(([path]) => path.startsWith('supplierEarnings/') && path.split('/').length === 2).length, 1);
});

test('settlement records exact selected eligible units once and never calls a transfer provider', async () => {
  const db = makeDb(); seedReadyUnit(db);
  await recordSupplierEarning(earningInput(0, 4200), 'owner-uid', db, now);
  await recordSupplierEarning(earningInput(1, 3900), 'owner-uid', db, now);
  const periodStart = '2026-12-01T00:00:00.000Z'; const periodEnd = '2026-12-15T00:00:00.000Z';
  const settlement = {
    actionId: 'supplier_settlement_request_0001', supplierId,
    earningIds: [supplierEarningId(orderId, itemId, 0), supplierEarningId(orderId, itemId, 1)],
    periodStart, periodEnd, settlementReference: 'external-bank-reference-001',
    evidenceReference: 'settlement-evidence-file-001', reason: 'Externally completed supplier settlement verified.',
  };
  const result = await recordManualSupplierSettlement(settlement, 'owner-uid', db);
  assert.equal(result.kind, 'recorded');
  assert.equal(result.amountPaise, 8100);
  const id = supplierSettlementId(settlement.actionId);
  assert.equal(db.get(`supplierSettlements/${id}`).externalTransferInitiatedByCasaio, false);
  assert.equal(db.get(`supplierSettlements/${id}`).amountPaise, 8100);
  assert.equal(db.get(`supplierEarnings/${settlement.earningIds[0]}`).state, 'settled');
  assert.equal(db.get(`supplierEarnings/${settlement.earningIds[1]}`).state, 'settled');
  assert.equal((await recordManualSupplierSettlement(settlement, 'owner-uid', db)).kind, 'duplicate');
  const second = { ...settlement, actionId: 'supplier_settlement_request_0002' };
  assert.equal((await recordManualSupplierSettlement(second, 'owner-uid', db)).kind, 'blocked');
  assert.equal(db.entries().filter(([path]) => path.startsWith('supplierSettlements/') && path.split('/').length === 2).length, 1);
});

test('settlement rejects mixed suppliers, malformed periods and stale/changed earning units without partial writes', async () => {
  const db = makeDb(); seedReadyUnit(db);
  await recordSupplierEarning(earningInput(0, 4200), 'owner-uid', db, now);
  const secondId = supplierEarningId(orderId, itemId, 1);
  db.seed(`supplierEarnings/${secondId}`, { earningId: secondId, state: 'eligible', supplierId: 'supplier-two', amountPaise: 1000, currency: 'INR', orderId, itemId, unitIndex: 1 });
  const before = db.entries();
  const result = await recordManualSupplierSettlement({
    actionId: 'supplier_settlement_request_0003', supplierId,
    earningIds: [supplierEarningId(orderId, itemId, 0), secondId],
    periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2026-12-12T00:00:00.000Z',
    settlementReference: 'external-bank-reference-002', evidenceReference: 'settlement-evidence-file-002',
    reason: 'Manual review attempted with mismatched settlement source.',
  }, 'owner-uid', db);
  assert.equal(result.kind, 'invalid');
  assert.deepEqual(db.entries(), before);
  const deliveryChanged = { ...baseOrder(), payment: { method: 'razorpay', status: 'captured', reconciliationRequired: true } };
  db.seed(`orders/${orderId}`, deliveryChanged);
  const validPeriod = { periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2026-12-15T00:00:00.000Z' };
  const blocked = await recordManualSupplierSettlement({
    actionId: 'supplier_settlement_request_0004', supplierId, earningIds: [supplierEarningId(orderId, itemId, 0)], ...validPeriod,
    settlementReference: 'external-bank-reference-003', evidenceReference: 'settlement-evidence-file-003',
    reason: 'Settlement attempted after the persisted order changed.',
  }, 'owner-uid', db);
  assert.equal(blocked.kind, 'blocked');
  assert.equal(db.get(`supplierEarnings/${supplierEarningId(orderId, itemId, 0)}`).state, 'eligible');
});
