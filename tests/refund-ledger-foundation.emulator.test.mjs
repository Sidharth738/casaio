import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import Module from 'node:module';
import { randomUUID } from 'node:crypto';
import { FakeRefundProvider } from './fixtures/fake-refund-provider.mjs';

const PROJECT_ID = 'demo-casaio-rules';
const FIRESTORE_HOST = process.env.CASAIO_REFUND_LEDGER_TEST_FIRESTORE_HOST || '127.0.0.1:18080';
const APPROVED_FIRESTORE_HOSTS = ['127.0.0.1:18080', '127.0.0.1:28080'];
const LEDGER_COLLECTIONS = [
  'capturedPayments', 'refundAccounts', 'refundOperations', 'refundAllocations',
  'refundAllocationManifests', 'refundOrderAllocationManifests', 'refundOrderCancellationGuards',
  'refundReservations', 'refundUnitGuards', 'refundUnitClaimGenerations', 'refundUnitClaimLifecycles',
  'refundAttempts', 'providerRefunds', 'unallocatedProviderRefunds', 'refundFinancialEvents', 'refundWebhookDeliveries',
];

function assertSafeInheritedEnvironment() {
  if (process.env.NODE_ENV === 'production' || process.env.RAZORPAY_MODE === 'live' ||
      process.env.RAZORPAY_LIVE_PAYMENTS_ENABLED === 'true') {
    throw new Error('Refund ledger emulator tests refuse production or live-payment configuration.');
  }
  const projectIds = [process.env.FIREBASE_PROJECT_ID, process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
    process.env.GCLOUD_PROJECT, process.env.GOOGLE_CLOUD_PROJECT].filter(Boolean);
  if (projectIds.some((projectId) => projectId !== PROJECT_ID) || !APPROVED_FIRESTORE_HOSTS.includes(FIRESTORE_HOST)) {
    throw new Error('Refund ledger emulator tests require the explicit demo project ID.');
  }
  if (process.env.FIRESTORE_EMULATOR_HOST && process.env.FIRESTORE_EMULATOR_HOST !== FIRESTORE_HOST) {
    throw new Error('Refund ledger emulator tests require the configured loopback Firestore endpoint.');
  }
}

assertSafeInheritedEnvironment();
Object.assign(process.env, {
  NODE_ENV: 'test',
  NEXT_PUBLIC_CASAIO_FIREBASE_EMULATORS: 'true',
  FIREBASE_PROJECT_ID: PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: PROJECT_ID,
  GCLOUD_PROJECT: PROJECT_ID,
  GOOGLE_CLOUD_PROJECT: PROJECT_ID,
  CASAIO_REFUND_LEDGER_TEST_FIRESTORE_HOST: FIRESTORE_HOST,
  FIRESTORE_EMULATOR_HOST: FIRESTORE_HOST,
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
  STORAGE_EMULATOR_HOST: 'http://127.0.0.1:9199',
});
delete process.env.FIREBASE_CONFIG;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
delete process.env.FIREBASE_CLIENT_EMAIL;
delete process.env.FIREBASE_PRIVATE_KEY;

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'server-only') return undefined;
  return originalLoad.call(this, request, ...args);
};
const [emulatorDbModule, store, model] = await Promise.all([
  import('../src/lib/refunds/ledger-emulator-db.ts'),
  import('../src/lib/refunds/ledger-store.ts'),
  import('../src/lib/refunds/ledger-model.ts'),
]);
Module._load = originalLoad;
const db = emulatorDbModule.getRefundLedgerEmulatorDb();

const { applyFakeProviderOutcome, reserveFakeChildSet, seedFakeCapturedPayment } = store;
const { allocationBundleId, providerRefundKey, unitGuardId, unitGenerationId, childReservationId, sha256Canonical } = model;

function fixture({ capturedAmountPaise = 50000 } = {}) {
  const suffix = randomUUID().replaceAll('-', '');
  const scope = {
    provider: 'fake_test',
    environment: 'test',
    merchantAccountNamespace: `casaio_fake_${suffix}`,
    paymentId: `fake_pay_${suffix}`,
  };
  const casaioOrderId = `fake-order-${suffix}`;
  const actor = {
    actorId: `test_harness_${suffix}`,
    role: 'ledger_test',
    active: true,
    capabilities: ['ledger:test-seed', 'ledger:test-reserve', 'ledger:test-provider-outcome'],
  };
  return { scope, casaioOrderId, actor, capturedAmountPaise };
}

function allocation(orderItemId, unitIndex, refundPaise = 9000) {
  const merchandise = refundPaise + 1000;
  return {
    orderItemId,
    unitIndex,
    sourceSnapshotHash: sha256Canonical(['synthetic-order-snapshot', orderItemId, unitIndex]),
    components: {
      merchandiseGross: { amountPaise: merchandise, refundDeltaPaise: merchandise },
      couponDiscount: { amountPaise: 1000, refundDeltaPaise: -1000 },
      taxBreakdown: { amountPaise: 0, refundDeltaPaise: 0 },
    },
  };
}

async function seed(fx) {
  return seedFakeCapturedPayment({
    scope: fx.scope,
    casaioOrderId: fx.casaioOrderId,
    amountPaise: fx.capturedAmountPaise,
    evidenceRef: 'fixture:synthetic-capture',
    actor: fx.actor,
  }, db);
}

async function reserve(fx, { units = [allocation('item-a', 0)], orderUnits = units,
  orderLevelTotals: suppliedOrderLevelTotals, idempotencyIdentity = `request-${randomUUID()}`, operationType,
  testOnlyFailAfterQueuedWrites, testOnlyAfterTransactionReads, actor = fx.actor } = {}) {
  const orderLevelTotals = suppliedOrderLevelTotals || {
    couponDiscountPaise: orderUnits.reduce((sum, unit) => sum + (unit.components.couponDiscount?.amountPaise || 0), 0),
    outboundShippingPaise: orderUnits.reduce((sum, unit) => sum + (unit.components.outboundShipping?.amountPaise || 0), 0),
  };
  return reserveFakeChildSet({
    scope: fx.scope,
    casaioOrderId: fx.casaioOrderId,
    idempotencyIdentity,
    operationType,
    units,
    orderUnits,
    orderLevelTotals,
    ...(testOnlyFailAfterQueuedWrites ? { testOnlyFailAfterQueuedWrites } : {}),
    ...(testOnlyAfterTransactionReads ? { testOnlyAfterTransactionReads } : {}),
    actor,
  }, db);
}

function makeReadBarrier(parties) {
  let arrived = 0;
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return {
    wait: async (attempt) => {
      calls++;
      if (attempt !== 1) return;
      arrived++;
      if (arrived === parties) release();
      await gate;
    },
    arrivals: () => arrived,
    invocations: () => calls,
  };
}

async function read(collection, id) {
  const snapshot = await db.collection(collection).doc(id).get();
  return snapshot.exists ? snapshot.data() : undefined;
}

async function snapshotLedgerCollections(collections = LEDGER_COLLECTIONS) {
  const entries = await Promise.all(collections.map(async (collection) => {
    const snapshot = await db.collection(collection).get();
    const documents = snapshot.docs.map((document) => [document.id, JSON.parse(JSON.stringify(document.data()))])
      .sort(([left], [right]) => String(left).localeCompare(String(right)));
    return [collection, documents];
  }));
  return Object.fromEntries(entries);
}

before(() => {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, FIRESTORE_HOST);
  assert.equal(process.env.FIREBASE_PROJECT_ID, PROJECT_ID);
  assert.equal(process.env.NEXT_PUBLIC_CASAIO_FIREBASE_EMULATORS, 'true');
});

test('capture seed is fake-only and a multi-unit child set commits atomically with aggregate equality', async (context) => {
  const fx = fixture();
  const captureResult = await seed(fx);
  const result = await reserve(fx, { units: [allocation('item-b', 0), allocation('item-a', 0)] });
  assert.equal(result.kind, 'reserved');
  assert.equal(result.amountPaise, 18000);
  assert.equal(result.childReservationCount, 2);
  assert.ok(result.metrics.transactionAttempts >= 1);
  assert.equal(result.metrics.reads > 0, true);
  const operation = await read('refundOperations', result.operationId);
  const manifest = await read('refundAllocationManifests', operation.allocationManifestId);
  assert.equal(operation.reservationMode, 'child_set');
  assert.equal(operation.authorizedAmountPaise, manifest.amountPaise);
  assert.equal(manifest.entries.reduce((sum, child) => sum + child.amountPaise, 0), operation.authorizedAmountPaise);
  assert.equal(manifest.childReservationSetHash, operation.childReservationSetHash);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, 18000);
  assert.equal(account.refundSubmissionsBlocked, true);
  const childRecords = await Promise.all(manifest.entries.map((entry) => read('refundReservations', entry.reservationId)));
  assert.equal(childRecords.length, operation.childReservationCount);
  assert.ok(childRecords.every((child) => child.state === 'reserved' && child.remainingExposurePaise === child.amountPaise));
  context.diagnostic(`emulator transaction measurement (N=2): capture=${JSON.stringify(captureResult.metrics)} reserve=${JSON.stringify(result.metrics)}; payload bytes are JSON write-value estimates, not Firestore RPC wire sizes`);
});

test('simultaneous same-unit return and cancellation claims serialize to one winner', async (context) => {
  const fx = fixture();
  await seed(fx);
  const attempts = await Promise.allSettled([
    reserve(fx, { operationType: 'cancellation_full', idempotencyIdentity: 'cancel-one' }),
    reserve(fx, { operationType: 'return_partial', idempotencyIdentity: 'return-one' }),
  ]);
  assert.equal(attempts.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter((item) => item.status === 'rejected').length, 1);
  assert.match(String(attempts.find((item) => item.status === 'rejected').reason), /PHYSICAL_UNIT_ALREADY_CLAIMED|FULL_CANCELLATION_EXCLUDES_PARTIAL_RETURN|ORDER_ALREADY_HAS_REFUND_CLAIM/);
  const winner = attempts.find((item) => item.status === 'fulfilled').value;
  context.diagnostic(`same-unit contention: one committed operation, one rejected claim; winning transaction metrics=${JSON.stringify(winner.metrics)}`);
});

test('barrier-controlled cancellation and partial claim both read the same fence before one wins', async () => {
  const fx = fixture();
  await seed(fx);
  const units = [allocation('barrier-full-a', 0), allocation('barrier-full-b', 0)];
  const barrier = makeReadBarrier(2);
  const attempts = await Promise.allSettled([
    reserve(fx, { operationType: 'cancellation_full', units, orderUnits: units,
      idempotencyIdentity: 'barrier-cancel', testOnlyAfterTransactionReads: barrier.wait }),
    reserve(fx, { units: [units[0]], orderUnits: units,
      idempotencyIdentity: 'barrier-return', testOnlyAfterTransactionReads: barrier.wait }),
  ]);
  assert.equal(barrier.arrivals(), 2, 'both transactions reached the post-read barrier from the same initial state');
  assert.ok(barrier.invocations() >= 3, 'the losing transaction retried after the serialized conflict');
  assert.equal(attempts.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter((item) => item.status === 'rejected').length, 1);
  const orderGuard = await read('refundOrderCancellationGuards', model.orderCancellationGuardId(fx.casaioOrderId));
  assert.ok(orderGuard.activeFullCancellationOperationId || orderGuard.activePartialClaimCount === 1);
  assert.ok(!(orderGuard.activeFullCancellationOperationId && orderGuard.activePartialClaimCount > 0));
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.ok(account.reservedAmountPaise > 0 && account.reservedAmountPaise <= account.capturedAmountPaise);
  const activeUnits = await db.collection('refundUnitGuards').where('casaioOrderId', '==', fx.casaioOrderId).get();
  assert.ok(activeUnits.docs.length > 0);
  assert.ok(activeUnits.docs.every((doc) => doc.data().activeGenerationId === doc.data().currentGenerationId));
});

test('full cancellation and a return for different units serialize on the order-scoped fence', async () => {
  const fx = fixture();
  await seed(fx);
  const allUnits = [allocation('item-a', 0), allocation('item-b', 0)];
  const attempts = await Promise.allSettled([
    reserve(fx, { operationType: 'cancellation_full', idempotencyIdentity: 'full-order-cancel', units: allUnits, orderUnits: allUnits }),
    reserve(fx, { operationType: 'return_partial', idempotencyIdentity: 'different-unit-return', units: [allUnits[1]], orderUnits: allUnits }),
  ]);
  assert.equal(attempts.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter((item) => item.status === 'rejected').length, 1);
});

test('full cancellation rejects an incomplete order unit manifest', async () => {
  const fx = fixture();
  await seed(fx);
  const allUnits = [allocation('item-a', 0), allocation('item-b', 0)];
  await assert.rejects(reserve(fx, {
    operationType: 'cancellation_full', units: [allUnits[0]], orderUnits: allUnits,
  }), /FULL_CANCELLATION_MUST_CLAIM_COMPLETE_ORDER_UNIT_SET/);
});

test('order cancellation and partial return exclusion holds in either sequential arrival order', async () => {
  const partialFirst = fixture();
  await seed(partialFirst);
  const unitsA = [allocation('item-a', 0), allocation('item-b', 0)];
  await reserve(partialFirst, { units: [unitsA[0]], orderUnits: unitsA, idempotencyIdentity: 'partial-before-full' });
  await assert.rejects(reserve(partialFirst, {
    units: unitsA, orderUnits: unitsA, operationType: 'cancellation_full', idempotencyIdentity: 'full-after-partial',
  }), /ORDER_ALREADY_HAS_REFUND_CLAIM/);

  const cancellationFirst = fixture();
  await seed(cancellationFirst);
  const unitsB = [allocation('item-a', 0), allocation('item-b', 0)];
  await reserve(cancellationFirst, {
    units: unitsB, orderUnits: unitsB, operationType: 'cancellation_full', idempotencyIdentity: 'full-before-partial',
  });
  await assert.rejects(reserve(cancellationFirst, {
    units: [unitsB[1]], orderUnits: unitsB, idempotencyIdentity: 'partial-after-full',
  }), /FULL_CANCELLATION_EXCLUDES_PARTIAL_RETURN/);
});

test('full-cancellation terminal release atomically releases every child and permits a later partial request', async () => {
  const fx = fixture();
  await seed(fx);
  const units = [allocation('full-item-a', 0), allocation('full-item-b', 0)];
  const full = await reserve(fx, {
    operationType: 'cancellation_full', units, orderUnits: units, idempotencyIdentity: 'full-release-lifecycle',
  });
  const released = await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: full.operationId,
    eventId: 'fake_evt_full_release', outcome: 'failed', refundId: 'fake_rfnd_full_release',
    amountPaise: full.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor,
  }, db);
  assert.equal(released.kind, 'released_terminal_failure');
  const operation = await read('refundOperations', full.operationId);
  const manifest = await read('refundAllocationManifests', operation.allocationManifestId);
  const children = await Promise.all(manifest.entries.map(async (entry) => ({
    reservation: await read('refundReservations', entry.reservationId),
    lifecycle: await read('refundUnitClaimLifecycles', entry.generationId),
    guard: await read('refundUnitGuards', entry.guardId),
  })));
  assert.ok(children.every(({ reservation, lifecycle, guard }) =>
    reservation.state === 'released' && reservation.remainingExposurePaise === 0 &&
    lifecycle.state === 'released' && guard.activeGenerationId === null));
  const orderGuard = await read('refundOrderCancellationGuards', model.orderCancellationGuardId(fx.casaioOrderId));
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(operation.state, 'released');
  assert.equal(orderGuard.state, 'released');
  assert.equal(orderGuard.activeFullCancellationOperationId, null);
  assert.equal(account.reservedAmountPaise, 0);
  const partial = await reserve(fx, {
    units: [units[0]], orderUnits: units, idempotencyIdentity: 'partial-after-full-safe-release',
  });
  assert.equal(partial.kind, 'reserved');
});

test('concurrent full-cancellation release and partial request never overlap order authority', async () => {
  const fx = fixture();
  await seed(fx);
  const units = [allocation('race-full-a', 0), allocation('race-full-b', 0)];
  const full = await reserve(fx, {
    operationType: 'cancellation_full', units, orderUnits: units, idempotencyIdentity: 'full-release-race',
  });
  const results = await Promise.allSettled([
    applyFakeProviderOutcome({
      scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: full.operationId,
      eventId: 'fake_evt_full_release_race', outcome: 'failed', refundId: 'fake_rfnd_full_release_race',
      amountPaise: full.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor,
    }, db),
    reserve(fx, { units: [units[0]], orderUnits: units, idempotencyIdentity: 'partial-full-release-race' }),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[0].value.kind, 'released_terminal_failure');
  const partialResult = results[1];
  const orderGuard = await read('refundOrderCancellationGuards', model.orderCancellationGuardId(fx.casaioOrderId));
  assert.equal(orderGuard.activeFullCancellationOperationId, null);
  if (partialResult.status === 'fulfilled') {
    assert.equal(orderGuard.activePartialClaimCount, 1);
    assert.equal(orderGuard.state, 'partial_active');
  } else {
    assert.equal(orderGuard.activePartialClaimCount, 0);
    assert.equal(orderGuard.state, 'released');
    const later = await reserve(fx, {
      units: [units[0]], orderUnits: units, idempotencyIdentity: 'partial-after-race-release',
    });
    assert.equal(later.kind, 'reserved');
  }
});

test('barrier-controlled competing processed refunds serialize to one unit posting plus one unallocated movement', async () => {
  const fx = fixture();
  await seed(fx);
  const units = [allocation('barrier-refund-a', 0), allocation('barrier-refund-b', 0)];
  const reserved = await reserve(fx, { units: [units[0]], orderUnits: units, idempotencyIdentity: 'barrier-refund-op' });
  const barrier = makeReadBarrier(2);
  const base = { scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: reserved.operationId,
    outcome: 'processed', amountPaise: reserved.amountPaise, currency: 'INR', actor: fx.actor,
    testOnlyAfterTransactionReads: barrier.wait };
  const outcomes = await Promise.all([
    applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_barrier_processed_a', refundId: 'fake_rfnd_barrier_a' }, db),
    applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_barrier_processed_b', refundId: 'fake_rfnd_barrier_b' }, db),
  ]);
  assert.equal(barrier.arrivals(), 2, 'both provider observations read the same reserved operation/account before writes');
  assert.ok(outcomes.reduce((sum, result) => sum + result.metrics.transactionAttempts, 0) > 2,
    'Firestore retried a transaction after the forced shared-read conflict');
  assert.equal(outcomes.filter((result) => result.kind === 'processed').length, 1);
  assert.equal(outcomes.filter((result) => result.kind === 'unallocated_provider_refund_recorded').length, 1);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.processedAmountPaise, reserved.amountPaise * 2);
  assert.equal(account.reservedAmountPaise, 0);
  assert.equal(account.reconciliationRequired, true);
  assert.equal(account.refundSubmissionsBlocked, true);
  const candidateRefundKeys = ['fake_rfnd_barrier_a', 'fake_rfnd_barrier_b']
    .map((refundId) => providerRefundKey(fx.scope, refundId));
  const mappedPostings = await Promise.all(candidateRefundKeys.map((key) =>
    read('refundFinancialEvents', sha256Canonical(['casaio-refund-posting-v1', key]))));
  const unallocatedPostings = await Promise.all(candidateRefundKeys.map((key) =>
    read('refundFinancialEvents', sha256Canonical(['casaio-unallocated-provider-refund-posting-v1', key]))));
  assert.equal(mappedPostings.filter((event) => event?.eventType === 'refund_processed_posted').length, 1);
  assert.equal(unallocatedPostings.filter((event) => event?.eventType === 'unallocated_provider_refund_posted').length, 1);
  const guard = await read('refundUnitGuards', unitGuardId(fx.casaioOrderId, units[0].orderItemId, 0));
  assert.equal(guard.activeGenerationId, guard.currentGenerationId,
    'processed physical unit remains bound to its consumed generation');
  const unallocated = (await db.collection('unallocatedProviderRefunds')
    .where('paymentScopeKey', '==', model.paymentScopeKey(fx.scope)).get()).docs;
  assert.equal(unallocated.length, 1);
  assert.equal('unitIndex' in unallocated[0].data(), false);
  assert.equal('reservationId' in unallocated[0].data(), false);
});

test('full-cancellation processed amount is absorbing against a later failed observation', async () => {
  const fx = fixture();
  await seed(fx);
  const units = [allocation('full-processed-a', 0), allocation('full-processed-b', 0)];
  const full = await reserve(fx, {
    operationType: 'cancellation_full', units, orderUnits: units, idempotencyIdentity: 'full-processed-lifecycle',
  });
  const processed = await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: full.operationId,
    eventId: 'fake_evt_full_processed', outcome: 'processed', refundId: 'fake_rfnd_full_processed',
    amountPaise: full.amountPaise, currency: 'INR', actor: fx.actor,
  }, db);
  assert.equal(processed.kind, 'processed');
  const failed = await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: full.operationId,
    eventId: 'fake_evt_full_failed_late', outcome: 'failed', refundId: 'fake_rfnd_full_processed',
    amountPaise: full.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor,
  }, db);
  assert.equal(failed.kind, 'conflicting_after_processed');
  const operation = await read('refundOperations', full.operationId);
  const guard = await read('refundOrderCancellationGuards', model.orderCancellationGuardId(fx.casaioOrderId));
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  const manifest = await read('refundAllocationManifests', operation.allocationManifestId);
  const children = await Promise.all(manifest.entries.map(async (entry) => read('refundReservations', entry.reservationId)));
  assert.equal(operation.state, 'processed');
  assert.equal(guard.state, 'reconciliation_required');
  assert.equal(guard.activeFullCancellationOperationId, full.operationId);
  assert.equal(account.processedAmountPaise, full.amountPaise);
  assert.equal(account.reservedAmountPaise, 0);
  assert.equal(account.refundSubmissionsBlocked, true);
  assert.ok(children.every((child) => child.state === 'consumed' && child.remainingExposurePaise === 0));
  await assert.rejects(reserve(fx, {
    units: [units[0]], orderUnits: units, idempotencyIdentity: 'partial-after-processed-full-cancellation',
  }), /FULL_CANCELLATION_EXCLUDES_PARTIAL_RETURN|ORDER_ALREADY_HAS_REFUND_CLAIM|ACCOUNT_RECONCILIATION_BLOCKED/);
});

test('failed full-cancellation transaction leaves every child, account, guard and event unchanged', async () => {
  const fx = fixture();
  await seed(fx);
  const units = [allocation('full-rollback-a', 0), allocation('full-rollback-b', 0)];
  const full = await reserve(fx, {
    operationType: 'cancellation_full', units, orderUnits: units, idempotencyIdentity: 'full-release-rollback',
  });
  const before = await snapshotLedgerCollections();
  await assert.rejects(applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: full.operationId,
    eventId: 'fake_evt_full_release_rollback', outcome: 'failed', refundId: 'fake_rfnd_full_release_rollback',
    amountPaise: full.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true,
    testOnlyFailAfterQueuedWrites: 4, actor: fx.actor,
  }, db), /INJECTED_TEST_TRANSACTION_FAILURE/);
  assert.deepEqual(await snapshotLedgerCollections(), before,
    'provider release rollback preserves all collections, not just the error response');
});

test('stable physical-unit guard rejects the same unit across payment scopes', async () => {
  const first = fixture();
  await seed(first);
  await reserve(first);
  const secondScope = { ...first.scope, paymentId: `fake_pay_${randomUUID().replaceAll('-', '')}` };
  const second = { ...first, scope: secondScope };
  await seed(second);
  const before = await snapshotLedgerCollections();
  await assert.rejects(reserve(second), /ORDER_CANCELLATION_GUARD_IDENTITY_MISMATCH|IMMUTABLE_ORDER_ALLOCATION_MANIFEST_CONFLICT|UNIT_GUARD_IDENTITY_MISMATCH/);
  const after = await snapshotLedgerCollections();
  assert.deepEqual(after, before, 'rejected cross-payment claim leaves every ledger collection field-for-field unchanged');
  assert.equal(unitGuardId(first.casaioOrderId, 'item-a', 0), unitGuardId(second.casaioOrderId, 'item-a', 0));
});

test('cross-payment claim with a missing order fence still rejects before mutating the unit guard or destinations', async () => {
  const first = fixture();
  await seed(first);
  await reserve(first);
  await db.collection('refundOrderCancellationGuards')
    .doc(model.orderCancellationGuardId(first.casaioOrderId)).delete();
  const second = { ...first, scope: { ...first.scope, paymentId: `fake_pay_${randomUUID().replaceAll('-', '')}` } };
  await seed(second);
  const before = await snapshotLedgerCollections();
  await assert.rejects(reserve(second), /UNIT_GUARD_IDENTITY_MISMATCH/);
  assert.deepEqual(await snapshotLedgerCollections(), before,
    'missing order fence plus mismatched unit-guard payment cannot create partial operation state');
});

test('different units and different orders do not share stable physical-unit claims', async () => {
  const first = fixture();
  await seed(first);
  const sameOrderUnits = [allocation('item-a', 0), allocation('item-b', 0)];
  const firstResult = await reserve(first, { units: [sameOrderUnits[0]], orderUnits: sameOrderUnits });
  const secondResult = await reserve(first, { units: [sameOrderUnits[1]], orderUnits: sameOrderUnits });
  assert.notEqual(firstResult.operationId, secondResult.operationId);

  const second = fixture();
  await seed(second);
  const otherOrder = await reserve(second, { units: [allocation('item-a', 0)] });
  assert.notEqual(firstResult.operationId, otherOrder.operationId);
});

test('idempotent operation retry returns the same operation without a second hold', async () => {
  const fx = fixture();
  await seed(fx);
  const idempotencyIdentity = 'stable-retry-key';
  const first = await reserve(fx, { idempotencyIdentity });
  const duplicate = await reserve(fx, { idempotencyIdentity });
  assert.equal(duplicate.kind, 'duplicate_operation');
  assert.equal(duplicate.operationId, first.operationId);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, first.amountPaise);
});

test('duplicate operation response fails closed when its immutable child manifest was tampered', async () => {
  const fx = fixture();
  await seed(fx);
  const idempotencyIdentity = 'tamper-child-manifest';
  const first = await reserve(fx, { idempotencyIdentity });
  const operation = await read('refundOperations', first.operationId);
  await db.collection('refundAllocationManifests').doc(operation.allocationManifestId).update({ childReservationSetHash: 'f'.repeat(64) });
  await assert.rejects(reserve(fx, { idempotencyIdentity }), /EXISTING_OPERATION_REQUIRES_RECONCILIATION/);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, first.amountPaise);
});

test('order-level coupon and shipping source totals must exactly reconcile', async () => {
  const fx = fixture();
  await seed(fx);
  const unit = allocation('item-a', 0);
  await assert.rejects(reserve(fx, { units: [unit], orderUnits: [unit], orderLevelTotals: {
    couponDiscountPaise: 999, outboundShippingPaise: 0,
  } }), /ORDER_LEVEL_ALLOCATION_TOTAL_MISMATCH/);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, 0);
});

test('deterministic integer-paise remainder shares reconcile to the order shipping total', async () => {
  const fx = fixture();
  await seed(fx);
  const shippingShares = [34, 33, 33];
  const orderUnits = shippingShares.map((shippingPaise, index) => ({
    orderItemId: `rounded-item-${index}`,
    unitIndex: 0,
    sourceSnapshotHash: sha256Canonical(['rounding-fixture', index]),
    components: {
      merchandiseGross: { amountPaise: 10000, refundDeltaPaise: 10000 },
      couponDiscount: { amountPaise: 1000, refundDeltaPaise: -1000 },
      outboundShipping: { amountPaise: shippingPaise, refundDeltaPaise: shippingPaise },
      taxBreakdown: { amountPaise: 0, refundDeltaPaise: 0 },
    },
  }));
  const reserved = await reserve(fx, { units: orderUnits, orderUnits,
    orderLevelTotals: { couponDiscountPaise: 3000, outboundShippingPaise: 100 } });
  assert.equal(reserved.amountPaise, 27100);
  const operation = await read('refundOperations', reserved.operationId);
  const manifest = await read('refundAllocationManifests', operation.allocationManifestId);
  const allocatedShipping = await Promise.all(manifest.entries.map(async (entry) =>
    (await read('refundAllocations', entry.allocationId)).components.outboundShipping.amountPaise));
  assert.deepEqual(allocatedShipping, shippingShares);
  assert.equal(allocatedShipping.reduce((sum, amount) => sum + amount, 0), 100);
});

test('tampered immutable order allocation source is rejected before provider outcome mutates balances', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const operation = await read('refundOperations', result.operationId);
  const sourceRef = db.collection('refundOrderAllocationManifests').doc(operation.orderAllocationManifestId);
  const source = await sourceRef.get();
  const data = source.data();
  const entries = [...data.entries];
  entries[0] = { ...entries[0], amountPaise: entries[0].amountPaise + 1 };
  await sourceRef.update({ entries });
  await assert.rejects(applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    eventId: 'fake_evt_tampered_source', outcome: 'unknown', actor: fx.actor,
  }, db), /ORDER_ALLOCATION_SOURCE_TAMPERED/);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, result.amountPaise);
  assert.equal(account.processedAmountPaise, 0);
});

test('injected transaction failure rolls back the complete child set and all account/guard writes', async () => {
  const fx = fixture();
  await seed(fx);
  const before = await snapshotLedgerCollections();
  await assert.rejects(reserve(fx, {
    units: [allocation('item-a', 0), allocation('item-b', 0)],
    testOnlyFailAfterQueuedWrites: 3,
  }), /INJECTED_TEST_TRANSACTION_FAILURE/);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, 0);
  const after = await snapshotLedgerCollections();
  for (const collection of [
    'refundOperations', 'refundAllocations', 'refundAllocationManifests', 'refundReservations',
    'refundUnitGuards', 'refundUnitClaimGenerations', 'refundUnitClaimLifecycles',
    'refundOrderCancellationGuards', 'refundFinancialEvents',
  ]) {
    assert.deepEqual(after[collection], before[collection], `${collection} unchanged after aborted reserve transaction`);
  }
  assert.deepEqual(after.refundAccounts, before.refundAccounts);
});

test('bounded emulator measurements record reserve and processed transactions through sixty children', async (context) => {
  const measurements = [];
  for (const childCount of [10, 30, 60]) {
    const fx = fixture({ capturedAmountPaise: childCount * 9000 + 1000 });
    await seed(fx);
    const units = Array.from({ length: childCount }, (_, index) =>
      allocation(`measure-item-${String(index).padStart(3, '0')}`, 0));
    const reservation = await reserve(fx, { units, orderUnits: units, idempotencyIdentity: `measure-${childCount}` });
    const processed = await applyFakeProviderOutcome({
      scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: reservation.operationId,
      eventId: `fake_evt_measure_${childCount}`, outcome: 'processed',
      refundId: `fake_rfnd_measure_${childCount}`, amountPaise: reservation.amountPaise,
      currency: 'INR', actor: fx.actor,
    }, db);
    measurements.push({ childCount, reserve: reservation.metrics, processed: processed.metrics });
    assert.ok(reservation.metrics.writes <= 500);
    assert.ok(processed.metrics.writes <= 500);
  }
  context.diagnostic(`local emulator transaction counts (not RPC bytes or production limits): ${JSON.stringify(measurements)}`);
});

test('store rejects a caller-injected Firestore object outside its authorized client identity', async () => {
  await assert.rejects(seedFakeCapturedPayment({
    scope: {
      provider: 'fake_test', environment: 'test', merchantAccountNamespace: 'casaio_fake_untrusted',
      paymentId: 'fake_pay_untrusted',
    },
    casaioOrderId: 'untrusted-order', amountPaise: 100, evidenceRef: 'fixture:untrusted',
    actor: { actorId: 'test_harness_untrusted', role: 'ledger_test', active: true, capabilities: ['ledger:test-seed'] },
  }, { collection: () => { throw new Error('must-not-be-used'); } }), /DATABASE_CLIENT_NOT_AUTHORIZED/);
});

test('store rejects environment identity drift even when the caller holds its authorized emulator object', async () => {
  const previous = process.env.FIREBASE_PROJECT_ID;
  process.env.FIREBASE_PROJECT_ID = 'casaio-production-project';
  try {
    const fx = fixture();
    await assert.rejects(seed(fx), /Local Firebase emulator mode requires the explicit demo project ID|REFUND_LEDGER_REQUIRES_EXPLICIT_DEMO_FIRESTORE_CONFIGURATION/);
  } finally {
    process.env.FIREBASE_PROJECT_ID = previous;
  }
});

test('test-only transaction barrier cannot run for a non-test actor', async () => {
  const fx = fixture();
  await seed(fx);
  let barrierInvoked = false;
  await assert.rejects(reserve(fx, {
    actor: { ...fx.actor, role: 'admin' },
    testOnlyAfterTransactionReads: async () => { barrierInvoked = true; },
  }), /LEDGER_TEST_AUTHORIZATION_DENIED/);
  assert.equal(barrierInvoked, false);
  assert.equal((await read('refundAccounts', model.paymentScopeKey(fx.scope))).reservedAmountPaise, 0);
});

test('unknown outcome retains every child reservation and aggregate hold', async (context) => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx, { units: [allocation('item-a', 0), allocation('item-b', 0)] });
  const event = {
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    eventId: 'fake_evt_unknown', outcome: 'unknown', actor: fx.actor,
  };
  const provider = new FakeRefundProvider((outcome) => applyFakeProviderOutcome({ ...event, ...outcome }, db));
  const unknown = await provider.emit({ ...event, eventId: 'fake_evt_unknown' });
  assert.equal(unknown.kind, 'held_unknown');
  assert.equal(unknown.remainingExposurePaise, result.amountPaise);
  const operation = await read('refundOperations', result.operationId);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(operation.state, 'submission_unknown');
  assert.equal(account.reservedAmountPaise, result.amountPaise);
  context.diagnostic(`unknown outcome transaction metrics=${JSON.stringify(unknown.metrics)}; childCount=2 holdPaise=${result.amountPaise}`);
});

test('processed outcome posts once; duplicate delivery cannot double-count', async (context) => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const base = {
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    outcome: 'processed', refundId: 'fake_rfnd_fixed', amountPaise: result.amountPaise,
    currency: 'INR', actor: fx.actor,
  };
  const provider = new FakeRefundProvider((outcome) => applyFakeProviderOutcome({ ...base, ...outcome }, db));
  const duplicate = await provider.emitDuplicate({ ...base, eventId: 'fake_evt_same' });
  assert.equal(duplicate.first.kind, 'processed');
  assert.equal(duplicate.duplicate.kind, 'duplicate_observation');
  const repeatedEffect = await provider.emit({ ...base, eventId: 'fake_evt_redelivery', refundId: base.refundId });
  assert.equal(repeatedEffect.kind, 'duplicate_financial_effect');
  context.diagnostic(`processed outcome transaction metrics=${JSON.stringify(duplicate.first.metrics)}; duplicate event results are idempotent`);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.processedAmountPaise, result.amountPaise);
  assert.equal(account.reservedAmountPaise, 0);
});

test('same event ID with different evidence is retained as a conflict and freezes submissions', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const handler = (outcome) => applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    refundId: 'fake_rfnd_conflict', amountPaise: result.amountPaise, currency: 'INR', actor: fx.actor, ...outcome,
  }, db);
  const conflict = await new FakeRefundProvider(handler).emitConflict(
    { eventId: 'fake_evt_conflict', outcome: 'unknown' },
    { outcome: 'processed' },
  );
  assert.equal(conflict.first.kind, 'held_unknown');
  assert.equal(conflict.conflict.kind, 'conflicting_event_id');
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reconciliationRequired, true);
  assert.equal(account.refundSubmissionsBlocked, true);
});

test('verified no-submission failure releases holds; a later processed fact is posted and freezes the account', async () => {
  const fx = fixture();
  await seed(fx, { capturedAmountPaise: 9000 });
  const result = await reserve(fx);
  const base = {
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    refundId: 'fake_rfnd_late', amountPaise: result.amountPaise, currency: 'INR', actor: fx.actor,
  };
  const provider = new FakeRefundProvider((outcome) => applyFakeProviderOutcome({ ...base, ...outcome }, db));
  const released = await provider.emit({
    eventId: 'fake_evt_failed', refundId: base.refundId, amountPaise: base.amountPaise,
    currency: 'INR', outcome: 'failed', terminalNoFundsMoved: true, completeHistory: true,
  });
  assert.equal(released.kind, 'released_terminal_failure');
  const late = await provider.emitLateProcessed({
    eventId: 'fake_evt_late_processed', refundId: base.refundId,
    amountPaise: base.amountPaise, currency: 'INR',
  });
  assert.equal(late.kind, 'processed_reconciliation_required');
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.processedAmountPaise, result.amountPaise);
  assert.equal(account.reconciliationRequired, true);
  assert.equal(account.refundSubmissionsBlocked, true);
  const manifest = await read('refundAllocationManifests', (await read('refundOperations', result.operationId)).allocationManifestId);
  const lateChild = await read('refundReservations', manifest.entries[0].reservationId);
  assert.equal(lateChild.state, 'reconciliation_required');
  assert.equal(lateChild.remainingExposurePaise, 0);
  await assert.rejects(reserve(fx, { idempotencyIdentity: 'reclaim-after-late-processed' }), /ACCOUNT_RECONCILIATION_BLOCKED|FULL_CANCELLATION_EXCLUDES_PARTIAL_RETURN/);
});

test('uncertain evidence after a safe release freezes the order but still permits later processed reconciliation', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const base = { scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId, actor: fx.actor };
  await applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_release_then_uncertain', outcome: 'failed',
    refundId: 'fake_rfnd_release_then_uncertain', amountPaise: result.amountPaise, currency: 'INR',
    terminalNoFundsMoved: true, completeHistory: true }, db);
  const uncertain = await applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_after_release_unknown', outcome: 'unknown',
    refundId: 'fake_rfnd_release_then_uncertain' }, db);
  assert.equal(uncertain.kind, 'conflicting_after_safe_release');
  const processed = await applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_after_release_processed', outcome: 'processed',
    refundId: 'fake_rfnd_release_then_uncertain', amountPaise: result.amountPaise, currency: 'INR' }, db);
  assert.equal(processed.kind, 'processed_reconciliation_required');
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.processedAmountPaise, result.amountPaise);
  assert.equal(account.reservedAmountPaise, 0);
  assert.equal(account.reconciliationRequired, true);
});

test('processed is absorbing: a later terminal failed event is retained but cannot release or reassign the unit', async () => {
  const fx = fixture();
  await seed(fx, { capturedAmountPaise: 9000 });
  const result = await reserve(fx);
  const processed = await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    eventId: 'fake_evt_processed_first', outcome: 'processed', refundId: 'fake_rfnd_absorbing',
    amountPaise: result.amountPaise, currency: 'INR', actor: fx.actor,
  }, db);
  assert.equal(processed.kind, 'processed');
  const lateFailed = await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    eventId: 'fake_evt_failed_after_processed', outcome: 'failed', refundId: 'fake_rfnd_absorbing',
    amountPaise: result.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor,
  }, db);
  assert.equal(lateFailed.kind, 'conflicting_after_processed');
  const operation = await read('refundOperations', result.operationId);
  assert.equal(operation.state, 'processed');
  const manifest = await read('refundAllocationManifests', operation.allocationManifestId);
  const child = await read('refundReservations', manifest.entries[0].reservationId);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(child.state, 'consumed');
  assert.equal(child.remainingExposurePaise, 0);
  assert.equal(account.processedAmountPaise, result.amountPaise);
  assert.equal(account.reservedAmountPaise, 0);
  assert.equal(account.reconciliationRequired, true);
  assert.equal((await db.collection('refundFinancialEvents').where('operationId', '==', result.operationId).get()).size >= 3, true);
  await assert.rejects(reserve(fx, { idempotencyIdentity: 'second-claim-after-processed' }));
});

test('concurrent processed and terminal-failed observations preserve the processed fact and freeze the account', async () => {
  const fx = fixture();
  await seed(fx, { capturedAmountPaise: 9000 });
  const result = await reserve(fx);
  const outcomes = await Promise.all([
    applyFakeProviderOutcome({
      scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
      eventId: 'fake_evt_race_processed', outcome: 'processed', refundId: 'fake_rfnd_race',
      amountPaise: result.amountPaise, currency: 'INR', actor: fx.actor,
    }, db),
    applyFakeProviderOutcome({
      scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
      eventId: 'fake_evt_race_failed', outcome: 'failed', refundId: 'fake_rfnd_race',
      amountPaise: result.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor,
    }, db),
  ]);
  assert.ok(outcomes.some((item) => item.kind === 'processed' || item.kind === 'processed_reconciliation_required'));
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.processedAmountPaise, result.amountPaise);
  assert.equal(account.reservedAmountPaise, 0);
  assert.equal(account.reconciliationRequired, true);
  assert.equal(account.refundSubmissionsBlocked, true);
  await assert.rejects(reserve(fx, { idempotencyIdentity: 'reclaim-after-concurrent-events' }));
});

test('verified pre-submission release permits a fresh immutable unit generation', async () => {
  const fx = fixture();
  await seed(fx);
  const first = await reserve(fx);
  const failure = await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: first.operationId,
    eventId: 'fake_evt_release_for_reclaim', outcome: 'failed', refundId: 'fake_rfnd_release_for_reclaim',
    amountPaise: first.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true,
    actor: fx.actor,
  }, db);
  assert.equal(failure.kind, 'released_terminal_failure');
  const second = await reserve(fx, { idempotencyIdentity: 'new-generation-after-safe-release' });
  assert.equal(second.kind, 'reserved');
  const guardId = unitGuardId(fx.casaioOrderId, 'item-a', 0);
  const guard = await read('refundUnitGuards', guardId);
  assert.equal(guard.generationCounter, 2);
  assert.equal(guard.activeGenerationId, unitGenerationId(guardId, 2));
});

test('two concurrent reclaims after a valid release serialize to one new generation', async () => {
  const fx = fixture();
  await seed(fx);
  const first = await reserve(fx);
  await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: first.operationId,
    eventId: 'fake_evt_release_before_reclaim_race', outcome: 'failed', refundId: 'fake_rfnd_reclaim_race',
    amountPaise: first.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor,
  }, db);
  const claims = await Promise.allSettled([
    reserve(fx, { idempotencyIdentity: 'reclaim-race-a' }),
    reserve(fx, { idempotencyIdentity: 'reclaim-race-b' }),
  ]);
  assert.equal(claims.filter((claim) => claim.status === 'fulfilled').length, 1);
  assert.equal(claims.filter((claim) => claim.status === 'rejected').length, 1);
  const guard = await read('refundUnitGuards', unitGuardId(fx.casaioOrderId, 'item-a', 0));
  assert.equal(guard.generationCounter, 2);
  assert.ok(guard.activeGenerationId);
});

test('barrier-controlled generation reclaims produce one generation-two reservation and one loser', async () => {
  const fx = fixture();
  await seed(fx);
  const first = await reserve(fx);
  await applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: first.operationId,
    eventId: 'fake_evt_barrier_generation_release', outcome: 'failed', refundId: 'fake_rfnd_barrier_generation',
    amountPaise: first.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor }, db);
  const barrier = makeReadBarrier(2);
  const claims = await Promise.allSettled([
    reserve(fx, { idempotencyIdentity: 'barrier-generation-a', testOnlyAfterTransactionReads: barrier.wait }),
    reserve(fx, { idempotencyIdentity: 'barrier-generation-b', testOnlyAfterTransactionReads: barrier.wait }),
  ]);
  assert.equal(barrier.arrivals(), 2, 'both reclaimers read the same released generation before either writes');
  assert.ok(barrier.invocations() >= 3, 'one transaction retried against the committed generation fence');
  assert.equal(claims.filter((claim) => claim.status === 'fulfilled').length, 1);
  assert.equal(claims.filter((claim) => claim.status === 'rejected').length, 1);
  const guardId = unitGuardId(fx.casaioOrderId, 'item-a', 0);
  const guard = await read('refundUnitGuards', guardId);
  assert.equal(guard.generationCounter, 2);
  assert.equal(guard.activeGenerationId, unitGenerationId(guardId, 2));
  assert.equal((await read('refundAccounts', model.paymentScopeKey(fx.scope))).reservedAmountPaise, first.amountPaise);
  const generations = await db.collection('refundUnitClaimGenerations').where('guardId', '==', guardId).get();
  assert.equal(generations.size, 2);
});

test('stale-generation late processing freezes the account without moving the newer unit guard', async () => {
  const fx = fixture();
  await seed(fx);
  const first = await reserve(fx);
  await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: first.operationId,
    eventId: 'fake_evt_stale_safe_release', outcome: 'failed', refundId: 'fake_rfnd_stale_generation',
    amountPaise: first.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor,
  }, db);
  const second = await reserve(fx, { idempotencyIdentity: 'second-generation' });
  const guardId = unitGuardId(fx.casaioOrderId, 'item-a', 0);
  const generationTwo = unitGenerationId(guardId, 2);
  const staleProcessed = await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: first.operationId,
    eventId: 'fake_evt_stale_processed', outcome: 'processed', refundId: 'fake_rfnd_stale_generation',
    amountPaise: first.amountPaise, currency: 'INR', actor: fx.actor,
  }, db);
  assert.equal(staleProcessed.kind, 'processed_reconciliation_required');
  const guard = await read('refundUnitGuards', guardId);
  assert.equal(guard.currentGenerationId, generationTwo);
  assert.equal(guard.activeGenerationId, generationTwo);
  assert.equal(guard.currentOperationId, second.operationId);
});

test('stale-generation terminal failure cannot release a newer generation or reduce its hold', async () => {
  const fx = fixture();
  await seed(fx);
  const first = await reserve(fx);
  await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: first.operationId,
    eventId: 'fake_evt_stale_release_first', outcome: 'failed', refundId: 'fake_rfnd_stale_release',
    amountPaise: first.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor,
  }, db);
  const second = await reserve(fx, { idempotencyIdentity: 'stale-failure-new-generation' });
  const guardId = unitGuardId(fx.casaioOrderId, 'item-a', 0);
  const beforeReservation = await read('refundReservations', childReservationId(second.operationId, 0));
  const beforeAccount = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  const beforeGeneration = await read('refundUnitClaimGenerations', beforeReservation.generationId);
  const beforeLifecycle = await read('refundUnitClaimLifecycles', beforeReservation.generationId);
  const beforeGuard = await read('refundUnitGuards', guardId);
  const stale = await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: first.operationId,
    eventId: 'fake_evt_stale_terminal_failure', outcome: 'failed', refundId: 'fake_rfnd_stale_release',
    amountPaise: first.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor,
  }, db);
  assert.equal(stale.kind, 'stale_generation_conflict');
  const guard = await read('refundUnitGuards', guardId);
  const afterReservation = await read('refundReservations', childReservationId(second.operationId, 0));
  const afterAccount = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(guard.currentOperationId, second.operationId);
  assert.equal(guard.activeGenerationId, beforeReservation.generationId);
  assert.deepEqual(afterReservation, beforeReservation);
  assert.deepEqual(await read('refundUnitClaimGenerations', beforeReservation.generationId), beforeGeneration);
  assert.deepEqual(await read('refundUnitClaimLifecycles', beforeReservation.generationId), beforeLifecycle);
  assert.deepEqual(guard, beforeGuard, 'stale prior-generation event does not alter the current unit guard');
  assert.equal(afterAccount.reservedAmountPaise, beforeAccount.reservedAmountPaise);
  assert.equal(afterAccount.reconciliationRequired, true);
  assert.equal(afterAccount.refundSubmissionsBlocked, true);
});

test('terminal failure evidence cannot release a reservation after submission intent', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  await db.collection('refundOperations').doc(result.operationId).update({
    submissionStartedAt: new Date(), state: 'submission_unknown',
  });
  await assert.rejects(applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    eventId: 'fake_evt_terminal_but_submitted', outcome: 'failed',
    refundId: 'fake_rfnd_terminal_but_submitted', amountPaise: result.amountPaise,
    currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor,
  }, db), /FAKE_TERMINAL_FAILURE_CANNOT_RELEASE_SUBMITTED_ATTEMPT/);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, result.amountPaise);
});

test('terminal failure evidence with a missing or mismatched amount cannot release a hold', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const outcome = await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    eventId: 'fake_evt_terminal_amount_mismatch', outcome: 'failed',
    refundId: 'fake_rfnd_terminal_amount_mismatch', amountPaise: result.amountPaise - 1,
    currency: 'INR', terminalNoFundsMoved: true, completeHistory: true, actor: fx.actor,
  }, db);
  assert.equal(outcome.kind, 'conflicting_nonprocessed_amount');
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, result.amountPaise);
  assert.equal(account.reconciliationRequired, true);
});

test('unknown outcomes and any prior attempt marker prevent unit reclaim', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    eventId: 'fake_evt_still_unknown', outcome: 'unknown', actor: fx.actor,
  }, db);
  await assert.rejects(reserve(fx, { idempotencyIdentity: 'blocked-during-unknown' }), /PHYSICAL_UNIT_ALREADY_CLAIMED/);

  const releasedFx = fixture();
  await seed(releasedFx);
  const released = await reserve(releasedFx);
  await applyFakeProviderOutcome({
    scope: releasedFx.scope, casaioOrderId: releasedFx.casaioOrderId, operationId: released.operationId,
    eventId: 'fake_evt_safe_release_before_attempt', outcome: 'failed', refundId: 'fake_rfnd_safe_release_before_attempt',
    amountPaise: released.amountPaise, currency: 'INR', terminalNoFundsMoved: true, completeHistory: true,
    actor: releasedFx.actor,
  }, db);
  const attemptId = sha256Canonical(['casaio-refund-attempt-v1', released.operationId]);
  await db.collection('refundAttempts').doc(attemptId).create({
    schemaVersion: 1, operationId: released.operationId, state: 'prepared', source: 'fake_test_fixture',
  });
  await assert.rejects(reserve(releasedFx, { idempotencyIdentity: 'blocked-by-existing-attempt' }), /PRIOR_GENERATION_NOT_SAFELY_RELEASED/);
});

test('a distinct processed refund ID is preserved once as unallocated provider movement and freezes the account', async () => {
  const fx = fixture();
  await seed(fx);
  const units = [allocation('unallocated-main-a', 0), allocation('unallocated-main-b', 0)];
  const result = await reserve(fx, { units: [units[0]], orderUnits: units });
  const base = {
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    outcome: 'processed', amountPaise: result.amountPaise, currency: 'INR', actor: fx.actor,
  };
  await applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_primary_refund', refundId: 'fake_rfnd_primary' }, db);
  const secondAmount = 2500;
  const secondInput = { ...base, eventId: 'fake_evt_second_refund', refundId: 'fake_rfnd_second', amountPaise: secondAmount };
  const observed = await applyFakeProviderOutcome(secondInput, db);
  assert.equal(observed.kind, 'unallocated_provider_refund_recorded');
  assert.equal(observed.amountPaise, secondAmount);
  const key = providerRefundKey(fx.scope, secondInput.refundId);
  const unallocated = await read('unallocatedProviderRefunds', key);
  assert.deepEqual({
    providerRefundKey: unallocated.providerRefundKey,
    provider: unallocated.provider,
    merchantAccountNamespace: unallocated.merchantAccountNamespace,
    environment: unallocated.environment,
    paymentScopeKey: unallocated.paymentScopeKey,
    paymentId: unallocated.paymentId,
    casaioOrderId: unallocated.casaioOrderId,
    refundId: unallocated.refundId,
    providerStatus: unallocated.providerStatus,
    amountPaise: unallocated.amountPaise,
    currency: unallocated.currency,
    allocationStatus: unallocated.allocationStatus,
    reconciliationState: unallocated.reconciliationState,
    sourceEventId: unallocated.sourceEventId,
    source: unallocated.source,
  }, {
    providerRefundKey: key,
    provider: 'fake_test',
    merchantAccountNamespace: fx.scope.merchantAccountNamespace,
    environment: 'test',
    paymentScopeKey: model.paymentScopeKey(fx.scope),
    paymentId: fx.scope.paymentId,
    casaioOrderId: fx.casaioOrderId,
    refundId: secondInput.refundId,
    providerStatus: 'processed',
    amountPaise: secondAmount,
    currency: 'INR',
    allocationStatus: 'unallocated',
    reconciliationState: 'open',
    sourceEventId: model.sha256Canonical([
      'casaio-fake-provider-observation-v1', model.paymentScopeKey(fx.scope), secondInput.eventId,
    ]),
    source: 'fake_test_fixture',
  });
  assert.equal('allocationId' in unallocated, false);
  assert.equal('unitIndex' in unallocated, false);
  assert.equal('reservationId' in unallocated, false);
  assert.equal('orderItemId' in unallocated, false);
  const postingId = model.sha256Canonical(['casaio-unallocated-provider-refund-posting-v1', key]);
  const posting = await read('refundFinancialEvents', postingId);
  assert.equal(posting.eventType, 'unallocated_provider_refund_posted');
  assert.equal(posting.providerRefundKey, key);
  assert.equal(posting.amountPaise, secondAmount);
  assert.equal(posting.allocationStatus, 'unallocated');
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reconciliationRequired, true);
  assert.equal(account.refundSubmissionsBlocked, true);
  assert.equal(account.invariantStatus, 'unallocated_provider_movement');
  assert.equal(account.processedAmountPaise, result.amountPaise + secondAmount);
  assert.equal(account.reservedAmountPaise, 0);
  const operation = await read('refundOperations', result.operationId);
  const manifest = await read('refundAllocationManifests', operation.allocationManifestId);
  const unitReservation = await read('refundReservations', manifest.entries[0].reservationId);
  assert.equal(operation.state, 'processed', 'the original unit refund history remains intact');
  assert.equal(unitReservation.state, 'consumed');
  await assert.rejects(reserve(fx, { units: [units[1]], orderUnits: units,
    idempotencyIdentity: 'blocked-after-unallocated-provider-refund' }),
  /ACCOUNT_RECONCILIATION_BLOCKED|FULL_CANCELLATION_EXCLUDES_PARTIAL_RETURN/);
});

test('repeated and conflicting observations of one unallocated refund are idempotent and preserve the first amount', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const primary = { scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    outcome: 'processed', refundId: 'fake_rfnd_repeat_primary', amountPaise: result.amountPaise,
    currency: 'INR', actor: fx.actor };
  await applyFakeProviderOutcome({ ...primary, eventId: 'fake_evt_repeat_primary' }, db);
  const external = { ...primary, eventId: 'fake_evt_external_unallocated', refundId: 'fake_rfnd_external_unallocated', amountPaise: 1200 };
  const first = await applyFakeProviderOutcome(external, db);
  assert.equal(first.kind, 'unallocated_provider_refund_recorded');
  const key = providerRefundKey(fx.scope, external.refundId);
  const firstRecord = await read('unallocatedProviderRefunds', key);
  const firstAccount = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal((await applyFakeProviderOutcome(external, db)).kind, 'duplicate_observation');
  assert.equal((await read('refundAccounts', model.paymentScopeKey(fx.scope))).processedAmountPaise,
    firstAccount.processedAmountPaise, 'same event ID replay is a no-op for the financial balance');
  const replay = await applyFakeProviderOutcome({ ...external, eventId: 'fake_evt_external_unallocated_replay' }, db);
  assert.equal(replay.kind, 'unallocated_provider_refund_still_unallocated');
  assert.deepEqual(await read('unallocatedProviderRefunds', key), firstRecord);
  assert.equal((await read('refundAccounts', model.paymentScopeKey(fx.scope))).processedAmountPaise,
    firstAccount.processedAmountPaise, 'same provider refund ID never increases processed balance twice');

  const conflicting = await applyFakeProviderOutcome({ ...external, eventId: 'fake_evt_external_unallocated_amount_conflict', amountPaise: 1300 }, db);
  assert.equal(conflicting.kind, 'unallocated_provider_refund_conflict');
  assert.deepEqual(await read('unallocatedProviderRefunds', key), firstRecord, 'original verified evidence is immutable');
  const afterConflict = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(afterConflict.processedAmountPaise, firstAccount.processedAmountPaise);
  assert.equal(afterConflict.reconciliationRequired, true);
  assert.equal(afterConflict.refundSubmissionsBlocked, true);
  const delayedFailure = await applyFakeProviderOutcome({ ...external, eventId: 'fake_evt_external_unallocated_late_failure',
    outcome: 'failed', terminalNoFundsMoved: true, completeHistory: true }, db);
  assert.equal(delayedFailure.kind, 'unallocated_provider_refund_conflict');
  assert.deepEqual(await read('unallocatedProviderRefunds', key), firstRecord,
    'a later failure observation cannot erase a processed provider movement');
  assert.equal((await read('refundAccounts', model.paymentScopeKey(fx.scope))).processedAmountPaise,
    firstAccount.processedAmountPaise, 'a later failure cannot release or reverse the recorded movement');
  const conflictEvents = await db.collection('refundFinancialEvents')
    .where('eventType', '==', 'unallocated_provider_refund_conflict').get();
  assert.ok(conflictEvents.docs.some((doc) => doc.data().amountPaise === 1300 && doc.data().refundId === external.refundId));
});

test('same event ID with conflicting processed-refund identity is quarantined without a second posting', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const base = { scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    outcome: 'processed', amountPaise: result.amountPaise, currency: 'INR', actor: fx.actor };
  await applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_same_id_primary', refundId: 'fake_rfnd_same_id_primary' }, db);
  const unallocatedInput = { ...base, eventId: 'fake_evt_shared_external', refundId: 'fake_rfnd_shared_external', amountPaise: 1500 };
  assert.equal((await applyFakeProviderOutcome(unallocatedInput, db)).kind, 'unallocated_provider_refund_recorded');
  const key = providerRefundKey(fx.scope, unallocatedInput.refundId);
  const recordBefore = await read('unallocatedProviderRefunds', key);
  const accountBefore = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  const conflicting = await applyFakeProviderOutcome({ ...unallocatedInput, refundId: 'fake_rfnd_alternate_same_event', amountPaise: 1600 }, db);
  assert.equal(conflicting.kind, 'conflicting_event_id');
  assert.deepEqual(await read('unallocatedProviderRefunds', key), recordBefore);
  assert.equal((await read('refundAccounts', model.paymentScopeKey(fx.scope))).processedAmountPaise,
    accountBefore.processedAmountPaise);
  assert.equal(await read('unallocatedProviderRefunds', providerRefundKey(fx.scope, 'fake_rfnd_alternate_same_event')), undefined,
    'the altered refund identity does not create another provider fact');
  const evidence = await db.collection('refundFinancialEvents').where('eventType', '==', 'provider_observation_conflict').get();
  assert.ok(evidence.docs.some((doc) => doc.data().refundId === 'fake_rfnd_alternate_same_event' && doc.data().amountPaise === 1600));
});

test('exact duplicate of an unallocated refund with a missing posting marker is quarantined without reposting', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const base = { scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    outcome: 'processed', amountPaise: result.amountPaise, currency: 'INR', actor: fx.actor };
  await applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_marker_integrity_primary', refundId: 'fake_rfnd_marker_primary' }, db);
  const external = { ...base, eventId: 'fake_evt_marker_integrity_external', refundId: 'fake_rfnd_marker_external', amountPaise: 600 };
  assert.equal((await applyFakeProviderOutcome(external, db)).kind, 'unallocated_provider_refund_recorded');
  const key = providerRefundKey(fx.scope, external.refundId);
  const postingId = model.sha256Canonical(['casaio-unallocated-provider-refund-posting-v1', key]);
  await db.collection('refundFinancialEvents').doc(postingId).delete();
  const priorFact = await read('unallocatedProviderRefunds', key);
  const beforeAccount = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  const before = await snapshotLedgerCollections();
  await assert.rejects(applyFakeProviderOutcome({ ...external, testOnlyFailAfterQueuedWrites: 1 }, db),
    /INJECTED_TEST_TRANSACTION_FAILURE/);
  assert.deepEqual(await snapshotLedgerCollections(), before,
    'failed quarantine transaction preserves the post-deletion state and does not create a second posting');
  const replay = await applyFakeProviderOutcome(external, db);
  assert.equal(replay.kind, 'duplicate_processed_effect_conflict',
    'the original event ID and exact digest cannot bypass missing-marker validation');
  assert.deepEqual(await read('unallocatedProviderRefunds', key), priorFact);
  const afterAccount = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(afterAccount.processedAmountPaise, beforeAccount.processedAmountPaise,
    'quarantine preserves the original amount without double posting or discarding it');
  assert.equal(afterAccount.reconciliationRequired, true);
  assert.equal(afterAccount.refundSubmissionsBlocked, true);
  assert.equal((await db.collection('refundFinancialEvents').doc(postingId).get()).exists, false,
    'quarantine never fabricates a replacement posting marker');
  const repeated = await applyFakeProviderOutcome(external, db);
  assert.equal(repeated.kind, 'duplicate_processed_effect_conflict');
  assert.equal((await read('refundAccounts', model.paymentScopeKey(fx.scope))).processedAmountPaise,
    beforeAccount.processedAmountPaise);
});

test('exact duplicate of a mapped processed refund with a mismatched posting marker is quarantined', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const original = { scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    eventId: 'fake_evt_mapped_marker_mismatch', outcome: 'processed', refundId: 'fake_rfnd_mapped_marker_mismatch',
    amountPaise: result.amountPaise, currency: 'INR', actor: fx.actor };
  assert.equal((await applyFakeProviderOutcome(original, db)).kind, 'processed');
  const postingId = model.sha256Canonical(['casaio-refund-posting-v1', providerRefundKey(fx.scope, original.refundId)]);
  await db.collection('refundFinancialEvents').doc(postingId).update({ amountPaise: original.amountPaise + 1 });
  const beforeAccount = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  const replay = await applyFakeProviderOutcome(original, db);
  assert.equal(replay.kind, 'duplicate_processed_effect_conflict');
  const afterAccount = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(afterAccount.processedAmountPaise, beforeAccount.processedAmountPaise);
  assert.equal(afterAccount.reservedAmountPaise, 0);
  assert.equal(afterAccount.reconciliationRequired, true);
  assert.equal(afterAccount.refundSubmissionsBlocked, true);
  assert.equal((await db.collection('refundFinancialEvents').doc(postingId).get()).data().amountPaise,
    original.amountPaise + 1, 'quarantine preserves inconsistent evidence for review');
  assert.equal((await db.collection('refundFinancialEvents').where('eventType', '==', 'refund_processed_posted')
    .where('providerRefundKey', '==', providerRefundKey(fx.scope, original.refundId)).get()).size, 1,
  'no replacement financial posting is created for this provider refund');
});

test('concurrent distinct processed refund IDs produce one unit posting and one unallocated frozen movement', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const base = { scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    outcome: 'processed', amountPaise: result.amountPaise, currency: 'INR', actor: fx.actor };
  const outcomes = await Promise.all([
    applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_concurrent_refund_a', refundId: 'fake_rfnd_concurrent_a' }, db),
    applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_concurrent_refund_b', refundId: 'fake_rfnd_concurrent_b' }, db),
  ]);
  assert.equal(outcomes.filter((outcome) => outcome.kind === 'processed').length, 1);
  assert.equal(outcomes.filter((outcome) => outcome.kind === 'unallocated_provider_refund_recorded').length, 1);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.processedAmountPaise, result.amountPaise * 2);
  assert.equal(account.reservedAmountPaise, 0);
  assert.equal(account.reconciliationRequired, true);
  assert.equal(account.refundSubmissionsBlocked, true);
  assert.equal((await db.collection('providerRefunds').where('paymentScopeKey', '==', model.paymentScopeKey(fx.scope)).get()).size, 1);
  assert.equal((await db.collection('unallocatedProviderRefunds').where('paymentScopeKey', '==', model.paymentScopeKey(fx.scope)).get()).size, 1);
  const unitGuard = await read('refundUnitGuards', unitGuardId(fx.casaioOrderId, 'item-a', 0));
  assert.equal(unitGuard.currentOperationId, result.operationId);
  const unallocatedKey = (await db.collection('unallocatedProviderRefunds')
    .where('paymentScopeKey', '==', model.paymentScopeKey(fx.scope)).get()).docs[0].id;
  const unallocated = await read('unallocatedProviderRefunds', unallocatedKey);
  assert.equal('allocationId' in unallocated, false);
  assert.equal('orderItemId' in unallocated, false);
  assert.equal('unitIndex' in unallocated, false, 'the second provider movement has no physical-unit assignment');
});

test('an unallocated provider refund cannot later be rebound to another unit operation', async () => {
  const fx = fixture();
  await seed(fx);
  const units = [allocation('unmapped-item-a', 0), allocation('unmapped-item-b', 0)];
  const first = await reserve(fx, { units: [units[0]], orderUnits: units, idempotencyIdentity: 'unmapped-source-op' });
  const second = await reserve(fx, { units: [units[1]], orderUnits: units, idempotencyIdentity: 'unmapped-target-op' });
  await applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: first.operationId,
    eventId: 'fake_evt_unmapped_primary', outcome: 'processed', refundId: 'fake_rfnd_unmapped_primary',
    amountPaise: first.amountPaise, currency: 'INR', actor: fx.actor }, db);
  const external = { scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: first.operationId,
    eventId: 'fake_evt_unmapped_external', outcome: 'processed', refundId: 'fake_rfnd_unmapped_external',
    amountPaise: 700, currency: 'INR', actor: fx.actor };
  assert.equal((await applyFakeProviderOutcome(external, db)).kind, 'unallocated_provider_refund_recorded');
  const key = providerRefundKey(fx.scope, external.refundId);
  const providerFact = await read('unallocatedProviderRefunds', key);
  const beforeAccount = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  const beforeSecondReservation = await read('refundReservations', childReservationId(second.operationId, 0));
  const rebind = await applyFakeProviderOutcome({ ...external, operationId: second.operationId,
    eventId: 'fake_evt_unmapped_rebind_attempt' }, db);
  assert.equal(rebind.kind, 'unallocated_provider_refund_still_unallocated');
  assert.deepEqual(await read('unallocatedProviderRefunds', key), providerFact);
  assert.deepEqual(await read('refundReservations', childReservationId(second.operationId, 0)), beforeSecondReservation);
  assert.equal((await read('refundAccounts', model.paymentScopeKey(fx.scope))).processedAmountPaise,
    beforeAccount.processedAmountPaise, 'reconciliation observation cannot post the same provider money twice');
  const secondOperation = await read('refundOperations', second.operationId);
  assert.ok(secondOperation.providerRefundKey == null);
});

test('unallocated provider amount crossing captured balance remains visible and freezes over-refund state', async () => {
  const fx = fixture({ capturedAmountPaise: 10000 });
  await seed(fx);
  const units = [allocation('over-refund-item-a', 0), allocation('over-refund-item-b', 0)];
  const first = await reserve(fx, { units: [units[0]], orderUnits: units });
  await applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: first.operationId,
    eventId: 'fake_evt_over_refund_primary', outcome: 'processed', refundId: 'fake_rfnd_over_refund_primary',
    amountPaise: first.amountPaise, currency: 'INR', actor: fx.actor }, db);
  const extra = await applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.casaioOrderId,
    operationId: first.operationId, eventId: 'fake_evt_over_refund_external', outcome: 'processed',
    refundId: 'fake_rfnd_over_refund_external', amountPaise: 2000, currency: 'INR', actor: fx.actor }, db);
  assert.equal(extra.kind, 'unallocated_provider_refund_recorded');
  assert.equal(extra.overRefundPaise, 1000);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.processedAmountPaise, 11000);
  assert.equal(account.overRefundPaise, 1000);
  assert.equal(account.invariantStatus, 'provider_over_refund');
  assert.equal(account.refundSubmissionsBlocked, true);
  assert.ok(await read('unallocatedProviderRefunds', providerRefundKey(fx.scope, 'fake_rfnd_over_refund_external')));
});

test('unallocated provider fact persistence and balance update roll back together on injected failure', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  await applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    eventId: 'fake_evt_unallocated_rollback_primary', outcome: 'processed', refundId: 'fake_rfnd_unallocated_rollback_primary',
    amountPaise: result.amountPaise, currency: 'INR', actor: fx.actor }, db);
  const before = await snapshotLedgerCollections();
  await assert.rejects(applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.casaioOrderId,
    operationId: result.operationId, eventId: 'fake_evt_unallocated_rollback_external', outcome: 'processed',
    refundId: 'fake_rfnd_unallocated_rollback_external', amountPaise: 1200, currency: 'INR',
    testOnlyFailAfterQueuedWrites: 3, actor: fx.actor }, db), /INJECTED_TEST_TRANSACTION_FAILURE/);
  assert.deepEqual(await snapshotLedgerCollections(), before,
    'unallocated evidence, posting marker, account balance, operation, order guard, and observation all roll back atomically');
});

test('provider refund identity or amount collision is retained as evidence and cannot post or release another unit', async () => {
  const fx = fixture();
  await seed(fx);
  const orderUnits = [allocation('item-a', 0), allocation('item-b', 0)];
  const first = await reserve(fx, { units: [orderUnits[0]], orderUnits });
  await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: first.operationId,
    eventId: 'fake_evt_provider_identity_first', outcome: 'processed', refundId: 'fake_rfnd_collision',
    amountPaise: first.amountPaise, currency: 'INR', actor: fx.actor,
  }, db);
  const second = await reserve(fx, { units: [orderUnits[1]], orderUnits, idempotencyIdentity: 'second-unit-op' });
  const conflict = await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: second.operationId,
    eventId: 'fake_evt_provider_identity_collision', outcome: 'processed', refundId: 'fake_rfnd_collision',
    amountPaise: second.amountPaise + 1, currency: 'INR', actor: fx.actor,
  }, db);
  assert.equal(conflict.kind, 'provider_refund_identity_conflict');
  assert.ok(await read('refundFinancialEvents', model.sha256Canonical([
    'casaio-fake-provider-observation-v1', model.paymentScopeKey(fx.scope), 'fake_evt_provider_identity_collision',
  ])));
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.processedAmountPaise, first.amountPaise);
  assert.equal(account.reservedAmountPaise, second.amountPaise);
  assert.equal(account.reconciliationRequired, true);
});

test('legacy_single_hold-shaped operation is rejected without financial mutation', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const operationRef = db.collection('refundOperations').doc(result.operationId);
  await operationRef.update({ reservationMode: 'legacy_single_hold', legacyReservationId: 'fake_legacy_hold' });
  await assert.rejects(applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    eventId: 'fake_evt_legacy_mode', outcome: 'unknown', actor: fx.actor,
  }, db), /CHILD_SET_OPERATION_MODE_INVALID/);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, result.amountPaise);
});

test('provider amount exceeding the verified capture is posted as evidence and freezes the account', async () => {
  const fx = fixture({ capturedAmountPaise: 9000 });
  await seed(fx);
  const result = await reserve(fx);
  const outcome = await applyFakeProviderOutcome({
    scope: fx.scope, casaioOrderId: fx.casaioOrderId, operationId: result.operationId,
    eventId: 'fake_evt_overcapture', outcome: 'processed', refundId: 'fake_rfnd_overcapture',
    amountPaise: 10000, currency: 'INR', actor: fx.actor,
  }, db);
  assert.equal(outcome.kind, 'processed_reconciliation_required');
  assert.equal(outcome.overRefundPaise, 1000);
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.invariantStatus, 'provider_over_refund');
  assert.equal(account.refundSubmissionsBlocked, true);
});

test('incomplete unit components fail before any operation or balance write', async () => {
  const fx = fixture();
  await seed(fx);
  await assert.rejects(reserve(fx, { units: [{ ...allocation('item-a', 0), components: {} }] }));
  const account = await read('refundAccounts', model.paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, 0);
  const operationDocs = await db.collection('refundOperations')
    .where('paymentScopeKey', '==', model.paymentScopeKey(fx.scope)).get();
  assert.equal(operationDocs.size, 0);
});

test('stable guard and generation identities are deterministic for the committed child', async () => {
  const fx = fixture();
  await seed(fx);
  const result = await reserve(fx);
  const scopeKey = model.paymentScopeKey(fx.scope);
  const guardId = unitGuardId(fx.casaioOrderId, 'item-a', 0);
  const guard = await read('refundUnitGuards', guardId);
  assert.equal(guard.activeGenerationId, unitGenerationId(guardId, 1));
  const expectedReservation = childReservationId(result.operationId, 0);
  assert.equal(guard.currentReservationId, expectedReservation);
  assert.equal(guard.currentOperationId, result.operationId);
  assert.equal(allocationBundleId(scopeKey, fx.casaioOrderId, result.operationId, 'item-a', 0).length, 64);
});

