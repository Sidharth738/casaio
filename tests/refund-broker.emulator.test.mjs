import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import Module from 'node:module';
import { randomUUID } from 'node:crypto';

const PROJECT_ID = 'demo-casaio-rules';
const FIRESTORE_HOST = process.env.CASAIO_REFUND_LEDGER_TEST_FIRESTORE_HOST || '127.0.0.1:18080';
const APPROVED_FIRESTORE_HOSTS = ['127.0.0.1:18080', '127.0.0.1:28080'];
function assertSafeEnvironment() {
  if (process.env.NODE_ENV === 'production' || process.env.RAZORPAY_MODE === 'live' ||
      process.env.RAZORPAY_LIVE_PAYMENTS_ENABLED === 'true') throw new Error('Fake broker tests refuse live configuration.');
  const ids = [process.env.FIREBASE_PROJECT_ID, process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
    process.env.GCLOUD_PROJECT, process.env.GOOGLE_CLOUD_PROJECT].filter(Boolean);
  if (ids.some((id) => id !== PROJECT_ID) ||
      !APPROVED_FIRESTORE_HOSTS.includes(FIRESTORE_HOST) ||
      (process.env.FIRESTORE_EMULATOR_HOST && process.env.FIRESTORE_EMULATOR_HOST !== FIRESTORE_HOST)) {
    throw new Error('Fake broker tests require only the explicit demo emulator.');
  }
}
assertSafeEnvironment();
Object.assign(process.env, {
  NODE_ENV: 'test', NEXT_PUBLIC_CASAIO_FIREBASE_EMULATORS: 'true',
  FIREBASE_PROJECT_ID: PROJECT_ID, NEXT_PUBLIC_FIREBASE_PROJECT_ID: PROJECT_ID,
  GCLOUD_PROJECT: PROJECT_ID, GOOGLE_CLOUD_PROJECT: PROJECT_ID,
  CASAIO_REFUND_LEDGER_TEST_FIRESTORE_HOST: FIRESTORE_HOST,
  FIRESTORE_EMULATOR_HOST: FIRESTORE_HOST, FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199', STORAGE_EMULATOR_HOST: 'http://127.0.0.1:9199',
});
for (const key of ['FIREBASE_CONFIG', 'GOOGLE_APPLICATION_CREDENTIALS', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY']) delete process.env[key];

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'server-only') return undefined;
  return originalLoad.call(this, request, ...args);
};
const [dbModule, store, model, broker] = await Promise.all([
  import('../src/lib/refunds/ledger-emulator-db.ts'),
  import('../src/lib/refunds/ledger-store.ts'),
  import('../src/lib/refunds/ledger-model.ts'),
  import('../src/lib/refunds/fake-refund-broker.ts'),
]);
Module._load = originalLoad;
const db = dbModule.getRefundLedgerEmulatorDb();
const { seedFakeCapturedPayment, reserveFakeChildSet, applyFakeProviderOutcome } = store;
const {
  seedFakeBrokerAuthorization, mintFakeBrokerAssertionForTest,
  submitFakeRefund, freezeFakeRefundAccountForTest, reconcileFakeDispatchIntentAfterEvidence,
  installFakeBrokerPostBarrierForTest,
} = broker;
const { paymentScopeKey, providerRefundKey, sha256Canonical } = model;

function makeBarrier(parties) {
  let arrived = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return {
    wait: async (attempt) => {
      if (attempt !== 1) return;
      arrived++;
      if (arrived === parties) release();
      await gate;
    },
    arrivals: () => arrived,
  };
}

function allocation(item = 'item-one', unit = 0, amount = 9000) {
  return {
    orderItemId: item, unitIndex: unit,
    sourceSnapshotHash: sha256Canonical(['fake-broker-order-snapshot', item, unit]),
    components: {
      merchandiseGross: { amountPaise: amount + 1000, refundDeltaPaise: amount + 1000 },
      couponDiscount: { amountPaise: 1000, refundDeltaPaise: -1000 },
      taxBreakdown: { amountPaise: 0, refundDeltaPaise: 0 },
    },
  };
}

async function fixture({ operationType = 'return_partial', units = [allocation()], plan = 'accepted' } = {}) {
  const suffix = randomUUID().replaceAll('-', '');
  const scope = { provider: 'fake_test', environment: 'test',
    merchantAccountNamespace: `casaio_fake_${suffix}`, paymentId: `fake_pay_${suffix}` };
  const orderId = `fake-order-${suffix}`;
  const ownerUid = `fake_customer_${suffix}`;
  const actor = { actorId: `test_harness_${suffix}`, role: 'ledger_test', active: true,
    capabilities: ['ledger:test-seed', 'ledger:test-reserve', 'ledger:test-provider-outcome', 'ledger:test-broker-fixture'] };
  await seedFakeCapturedPayment({ scope, casaioOrderId: orderId, amountPaise: 100000,
    evidenceRef: 'fixture:fake-broker-capture', actor }, db);
  const reserved = await reserveFakeChildSet({
    scope, casaioOrderId: orderId, idempotencyIdentity: `broker-op-${suffix}`, operationType,
    units, orderUnits: units,
    orderLevelTotals: { couponDiscountPaise: units.length * 1000, outboundShippingPaise: 0 }, actor,
  }, db);
  await seedFakeBrokerAuthorization({ actor, uid: ownerUid, role: 'customer', orderId,
    operationId: reserved.operationId, scope, db });
  const assertion = await mintFakeBrokerAssertionForTest({ actor, uid: ownerUid, role: 'customer', orderId,
    operationId: reserved.operationId, scope, db });
  const intentId = sha256Canonical(['casaio-fake-refund-dispatch-intent-v1', reserved.operationId]);
  return { scope, orderId, ownerUid, actor, reserved, assertion, intentId, plan };
}

async function read(collection, id) {
  const snap = await db.collection(collection).doc(id).get();
  return snap.exists ? snap.data() : undefined;
}

async function count(collection, field, value) {
  return (await db.collection(collection).where(field, '==', value).get()).size;
}

async function countRefundPostings(refundKey) {
  return (await db.collection('refundFinancialEvents')
    .where('providerRefundKey', '==', refundKey)
    .where('eventType', '==', 'refund_processed_posted').get()).size;
}

before(() => {
  assert.equal(process.env.FIREBASE_PROJECT_ID, PROJECT_ID);
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, FIRESTORE_HOST);
});

test('customer/customer and customer/admin races authorize one intent and invoke one fake POST', async () => {
  const fx = await fixture();
  const adminUid = `fake_admin_${randomUUID().replaceAll('-', '')}`;
  await seedFakeBrokerAuthorization({ actor: fx.actor, uid: adminUid, role: 'admin', ownerUid: fx.ownerUid,
    orderId: fx.orderId, operationId: fx.reserved.operationId, scope: fx.scope, db });
  const adminAssertion = await mintFakeBrokerAssertionForTest({ actor: fx.actor, uid: adminUid, role: 'admin',
    orderId: fx.orderId, operationId: fx.reserved.operationId, scope: fx.scope, db });
  const barrier = makeBarrier(2);
  const [customer, admin] = await Promise.all([
    submitFakeRefund({ assertion: fx.assertion, db,
      testOnlyAfterTransactionReads: barrier.wait }),
    submitFakeRefund({ assertion: adminAssertion, db,
      testOnlyAfterTransactionReads: barrier.wait }),
  ]);
  assert.equal(barrier.arrivals(), 2);
  assert.equal([customer, admin].filter((r) => r.kind === 'provider_accepted').length, 1);
  assert.ok([customer, admin].some((result) => result.transactionAttempts >= 2),
    'the losing transaction callback is retried after the intent commit');
  assert.equal(customer.fakeProviderPostCount + admin.fakeProviderPostCount, 1);
  assert.equal(await count('fakeRefundDispatchIntents', 'operationId', fx.reserved.operationId), 1);
  assert.equal(await count('refundAttempts', 'operationId', fx.reserved.operationId), 1);
  const account = await read('refundAccounts', paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, fx.reserved.amountPaise);
  assert.equal(account.processedAmountPaise, 0);
});

test('two concurrent customer requests in one process receive one dispatch authorization', async () => {
  const fx = await fixture();
  const barrier = makeBarrier(2);
  const results = await Promise.all([
    submitFakeRefund({ assertion: fx.assertion, db, testOnlyAfterTransactionReads: barrier.wait }),
    submitFakeRefund({ assertion: fx.assertion, db, testOnlyAfterTransactionReads: barrier.wait }),
  ]);
  assert.equal(barrier.arrivals(), 2);
  assert.equal(results.filter((result) => result.kind === 'provider_accepted').length, 1);
  assert.equal(results.reduce((sum, result) => sum + result.fakeProviderPostCount, 0), 1);
  assert.equal(await count('fakeRefundDispatchIntents', 'operationId', fx.reserved.operationId), 1);
});

test('duplicate request returns existing intent and already-applied never authorizes another POST', async () => {
  const fx = await fixture();
  const first = await submitFakeRefund({ assertion: fx.assertion, db });
  assert.equal(first.kind, 'provider_accepted');
  assert.equal(first.fakeProviderPostCount, 1);
  const duplicate = await submitFakeRefund({ assertion: fx.assertion, db });
  assert.equal(duplicate.kind, 'existing_intent');
  assert.equal(duplicate.fakeProviderPostCount, 0);
  const waiting = await reconcileFakeDispatchIntentAfterEvidence({ actor: fx.actor,
    operationId: fx.reserved.operationId, db });
  assert.equal(waiting.kind, 'waiting_for_evidence');
  const op = await read('refundOperations', fx.reserved.operationId);
  assert.equal(op.state, 'submission_unknown');
  await applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.orderId, operationId: fx.reserved.operationId,
    eventId: 'fake_evt_broker_capture', outcome: 'processed', refundId: `fake_rfnd_${fx.intentId.slice(0, 18)}`,
    amountPaise: fx.reserved.amountPaise, currency: 'INR', actor: fx.actor }, db);
  const appliedOperation = await read('refundOperations', fx.reserved.operationId);
  assert.equal(appliedOperation.state, 'processed');
  const afterApplied = await submitFakeRefund({ assertion: fx.assertion, db });
  assert.ok(['already_applied', 'existing_intent'].includes(afterApplied.kind));
  assert.equal(afterApplied.fakeProviderPostCount, 0);
});

test('crash before fake POST leaves durable unresolved authorization and cannot redispatch', async () => {
  const fx = await fixture();
  const first = await submitFakeRefund({ assertion: fx.assertion, db, testOnlyCrashBeforePost: true });
  assert.equal(first.kind, 'submission_unknown');
  assert.equal(first.fakeProviderPostCount, 0);
  const second = await submitFakeRefund({ assertion: fx.assertion, db });
  assert.equal(second.kind, 'existing_intent');
  assert.equal(second.fakeProviderPostCount, 0);
  assert.equal((await read('fakeRefundDispatchIntents', fx.intentId)).state, 'submission_started');
});

test('fake POST success followed by worker crash remains locked; no retry POST', async () => {
  const fx = await fixture();
  const first = await submitFakeRefund({ assertion: fx.assertion, db, testOnlyCrashAfterPost: true });
  assert.equal(first.state, 'submission_started');
  assert.equal(first.fakeProviderPostCount, 1);
  const retry = await submitFakeRefund({ assertion: fx.assertion, db });
  assert.equal(retry.kind, 'existing_intent');
  assert.equal(retry.fakeProviderPostCount, 0);
  const account = await read('refundAccounts', paymentScopeKey(fx.scope));
  assert.equal(account.reservedAmountPaise, fx.reserved.amountPaise);
  assert.equal(account.processedAmountPaise, 0);
});

test('timeout, thrown ambiguous response and malformed response never create a replacement dispatch', async () => {
  for (const [plan, expected] of [['timeout', 'submission_unknown'], ['throw', 'submission_unknown'], ['malformed', 'reconciliation_required']]) {
    const fx = await fixture({ plan });
    const result = await submitFakeRefund({ assertion: fx.assertion, db, testOnlyProviderPlan: plan });
    assert.equal(result.kind, expected);
    assert.equal(result.fakeProviderPostCount, 1);
    const retry = await submitFakeRefund({ assertion: fx.assertion, db });
    assert.ok(['existing_intent', 'already_applied'].includes(retry.kind));
    assert.equal(retry.fakeProviderPostCount, 0);
    assert.equal(await count('fakeRefundDispatchIntents', 'operationId', fx.reserved.operationId), 1);
  }
});

test('freeze committed before intent rejects dispatch and leaves the hold untouched', async () => {
  const fx = await fixture();
  await freezeFakeRefundAccountForTest({ actor: fx.actor, scope: fx.scope, db, advanceEpoch: true });
  await assert.rejects(submitFakeRefund({ assertion: fx.assertion, db }), /EPOCH_STALE|FROZEN|RECONCILIATION/);
  assert.equal(await read('fakeRefundDispatchIntents', fx.intentId), undefined);
  assert.equal((await read('refundAccounts', paymentScopeKey(fx.scope))).reservedAmountPaise, fx.reserved.amountPaise);
});

test('intent authorized before freeze remains an in-flight worker and does not claim revocation', async () => {
  const fx = await fixture();
  let signal;
  const authorized = new Promise((resolve) => { signal = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  installFakeBrokerPostBarrierForTest({ actor: fx.actor, db,
    barrier: async () => { signal(); await gate; } });
  const pending = submitFakeRefund({ assertion: fx.assertion, db });
  await authorized;
  await freezeFakeRefundAccountForTest({ actor: fx.actor, scope: fx.scope, db, advanceEpoch: true });
  release();
  const outcome = await pending;
  assert.equal(outcome.kind, 'reconciliation_required');
  assert.equal(outcome.fakeProviderPostCount, 1);
  const intent = await read('fakeRefundDispatchIntents', fx.intentId);
  assert.equal(intent.authorizedEpoch, 1);
  assert.equal((await read('refundAccounts', paymentScopeKey(fx.scope))).reconciliationRequired, true);
});

test('failed then processed evidence posts once; processed then failed cannot release the consumed unit', async () => {
  const fx = await fixture();
  await submitFakeRefund({ assertion: fx.assertion, db });
  const refundId = `fake_rfnd_${fx.intentId.slice(0, 18)}`;
  const base = { scope: fx.scope, casaioOrderId: fx.orderId, operationId: fx.reserved.operationId,
    refundId, amountPaise: fx.reserved.amountPaise, currency: 'INR', actor: fx.actor };
  const failed = await applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_broker_failed', outcome: 'failed' }, db);
  assert.equal(failed.kind, 'held_unknown');
  const processed = await applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_broker_processed', outcome: 'processed' }, db);
  assert.equal(processed.kind, 'processed');
  const replay = await applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_broker_processed', outcome: 'processed' }, db);
  assert.equal(replay.kind, 'duplicate_observation');
  const reconciledIntent = await reconcileFakeDispatchIntentAfterEvidence({ actor: fx.actor,
    operationId: fx.reserved.operationId, db });
  assert.equal(reconciledIntent.kind, 'processed');
  assert.equal((await read('fakeRefundDispatchIntents', fx.intentId)).state, 'processed');
  const lateFailure = await applyFakeProviderOutcome({ ...base, eventId: 'fake_evt_broker_late_failed', outcome: 'failed' }, db);
  assert.equal(lateFailure.kind, 'conflicting_after_processed');
  const account = await read('refundAccounts', paymentScopeKey(fx.scope));
  const op = await read('refundOperations', fx.reserved.operationId);
  const manifest = await read('refundAllocationManifests', op.allocationManifestId);
  const reservation = await read('refundReservations', manifest.entries[0].reservationId);
  assert.equal(account.processedAmountPaise, fx.reserved.amountPaise);
  assert.equal(account.reservedAmountPaise, 0);
  assert.equal(reservation.state, 'consumed');
  assert.ok(await count('refundFinancialEvents', 'operationId', fx.reserved.operationId) >= 1);
});

test('processed fact without its posting marker is quarantined without reposting or releasing the unit', async () => {
  const fx = await fixture();
  await submitFakeRefund({ assertion: fx.assertion, db });
  const refundId = `fake_rfnd_${fx.intentId.slice(0, 18)}`;
  await applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.orderId, operationId: fx.reserved.operationId,
    eventId: 'fake_evt_missing_posting_marker', outcome: 'processed', refundId,
    amountPaise: fx.reserved.amountPaise, currency: 'INR', actor: fx.actor }, db);
  const refundKey = providerRefundKey(fx.scope, refundId);
  const postingId = sha256Canonical(['casaio-refund-posting-v1', refundKey]);
  await db.collection('refundFinancialEvents').doc(postingId).delete();
  const beforeAccount = await read('refundAccounts', paymentScopeKey(fx.scope));
  const conflict = await reconcileFakeDispatchIntentAfterEvidence({ actor: fx.actor,
    operationId: fx.reserved.operationId, db });
  assert.equal(conflict.kind, 'evidence_conflict');
  const afterAccount = await read('refundAccounts', paymentScopeKey(fx.scope));
  assert.equal(afterAccount.processedAmountPaise, beforeAccount.processedAmountPaise);
  assert.equal(afterAccount.reservedAmountPaise, 0);
  assert.equal(afterAccount.reconciliationRequired, true);
  assert.equal((await read('fakeRefundDispatchIntents', fx.intentId)).state, 'reconciliation_required');
  const op = await read('refundOperations', fx.reserved.operationId);
  const manifest = await read('refundAllocationManifests', op.allocationManifestId);
  assert.equal((await read('refundReservations', manifest.entries[0].reservationId)).state, 'consumed');
  const repeated = await reconcileFakeDispatchIntentAfterEvidence({ actor: fx.actor,
    operationId: fx.reserved.operationId, db });
  assert.equal(repeated.kind, 'evidence_conflict');
  assert.equal(await count('fakeRefundDispatchReviews', 'operationId', fx.reserved.operationId), 1);
  assert.equal((await read('refundAccounts', paymentScopeKey(fx.scope))).processedAmountPaise, beforeAccount.processedAmountPaise);
});

test('foreign customer and tampered assertion cannot dispatch; real order projections stay untouched', async () => {
  const fx = await fixture();
  const otherUid = `fake_customer_other_${randomUUID().replaceAll('-', '')}`;
  await seedFakeBrokerAuthorization({ actor: fx.actor, uid: otherUid, role: 'customer', ownerUid: fx.ownerUid,
    orderId: fx.orderId, operationId: fx.reserved.operationId, scope: fx.scope, db });
  await assert.rejects(mintFakeBrokerAssertionForTest({ actor: fx.actor, uid: otherUid, role: 'customer',
    orderId: fx.orderId, operationId: fx.reserved.operationId, scope: fx.scope, db }), /FAKE_BROKER_ASSERTION_ISSUANCE_DENIED/);
  const tampered = `${fx.assertion.slice(0, -1)}${fx.assertion.endsWith('a') ? 'b' : 'a'}`;
  await assert.rejects(submitFakeRefund({ assertion: tampered, db }), /BROKER_ASSERTION_INVALID/);
  const orderRef = db.collection('orders').doc(fx.orderId);
  await orderRef.set({ paymentStatus: 'pending', refundedAmountPaise: 0, sentinel: 'legacy-projection-untouched' });
  const outcome = await submitFakeRefund({ assertion: fx.assertion, db,
    uid: otherUid, role: 'admin', paymentId: `fake_pay_${randomUUID()}`,
    amountPaise: 1, providerRefundId: 'client-controlled-refund-id' });
  assert.equal(outcome.fakeProviderPostCount, 1);
  assert.deepEqual((await orderRef.get()).data(), {
    paymentStatus: 'pending', refundedAmountPaise: 0, sentinel: 'legacy-projection-untouched',
  });
});

test('processed evidence arriving while the built-in fake response is paused cannot be downgraded', async () => {
  const fx = await fixture();
  let signal;
  const postBegan = new Promise((resolve) => { signal = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  installFakeBrokerPostBarrierForTest({ actor: fx.actor, db,
    barrier: async () => { signal(); await gate; } });
  const pending = submitFakeRefund({ assertion: fx.assertion, db });
  await postBegan;
  const refundId = `fake_rfnd_${fx.intentId.slice(0, 18)}`;
  const processed = await applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.orderId,
    operationId: fx.reserved.operationId, eventId: 'fake_evt_processed_before_response_persist',
    outcome: 'processed', refundId, amountPaise: fx.reserved.amountPaise, currency: 'INR', actor: fx.actor }, db);
  assert.equal(processed.kind, 'processed');
  release();
  const response = await pending;
  assert.equal(response.fakeProviderPostCount, 1);
  assert.equal(response.state, 'processed');
  const operation = await read('refundOperations', fx.reserved.operationId);
  const intent = await read('fakeRefundDispatchIntents', fx.intentId);
  const attemptId = sha256Canonical(['casaio-refund-attempt-v1', fx.reserved.operationId]);
  const attempt = await read('refundAttempts', attemptId);
  const account = await read('refundAccounts', paymentScopeKey(fx.scope));
  const manifest = await read('refundAllocationManifests', operation.allocationManifestId);
  const reservation = await read('refundReservations', manifest.entries[0].reservationId);
  const refundKey = providerRefundKey(fx.scope, refundId);
  const postingId = sha256Canonical(['casaio-refund-posting-v1', refundKey]);
  assert.equal(operation.state, 'processed');
  assert.equal(operation.providerOutcome, 'processed');
  assert.equal(intent.state, 'processed');
  assert.equal(attempt.state, 'processed');
  assert.equal(account.processedAmountPaise, fx.reserved.amountPaise);
  assert.equal(account.reservedAmountPaise, 0);
  assert.equal(reservation.state, 'consumed');
  assert.equal(await count('refundFinancialEvents', 'eventId', postingId), 1);
});

test('processed evidence conflicting with the delayed fake response is preserved and frozen', async () => {
  const fx = await fixture();
  let signal;
  const postBegan = new Promise((resolve) => { signal = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  installFakeBrokerPostBarrierForTest({ actor: fx.actor, db,
    barrier: async () => { signal(); await gate; } });
  const pending = submitFakeRefund({ assertion: fx.assertion, db, testOnlyProviderPlan: 'malformed' });
  await postBegan;
  const refundId = `fake_rfnd_${fx.intentId.slice(0, 18)}`;
  const processed = await applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.orderId,
    operationId: fx.reserved.operationId, eventId: 'fake_evt_processed_before_conflicting_response',
    outcome: 'processed', refundId, amountPaise: fx.reserved.amountPaise, currency: 'INR', actor: fx.actor }, db);
  assert.equal(processed.kind, 'processed');
  const refundKey = providerRefundKey(fx.scope, refundId);
  const postingId = sha256Canonical(['casaio-refund-posting-v1', refundKey]);
  const factBefore = await read('providerRefunds', refundKey);
  const postingBefore = await read('refundFinancialEvents', postingId);
  assert.ok(factBefore);
  assert.ok(postingBefore);
  assert.equal(await countRefundPostings(refundKey), 1);
  const factIdentityBefore = {
    provider: factBefore.provider,
    merchantAccountNamespace: factBefore.merchantAccountNamespace,
    environment: factBefore.environment,
    paymentScopeKey: factBefore.paymentScopeKey,
    paymentId: factBefore.paymentId,
    casaioOrderId: factBefore.casaioOrderId,
    refundId: factBefore.refundId,
    currency: factBefore.currency,
    firstObservedAmountPaise: factBefore.firstObservedAmountPaise,
    processedAmountPaise: factBefore.processedAmountPaise,
    postingEventId: factBefore.postingEventId,
  };
  const postingIdentityBefore = {
    eventId: postingBefore.eventId,
    eventType: postingBefore.eventType,
    providerRefundKey: postingBefore.providerRefundKey,
    refundId: postingBefore.refundId,
    paymentScopeKey: postingBefore.paymentScopeKey,
    paymentId: postingBefore.paymentId,
    casaioOrderId: postingBefore.casaioOrderId,
    operationId: postingBefore.operationId,
    amountPaise: postingBefore.amountPaise,
    currency: postingBefore.currency,
  };
  release();
  const response = await pending;
  assert.equal(response.kind, 'reconciliation_required');
  const operation = await read('refundOperations', fx.reserved.operationId);
  const intent = await read('fakeRefundDispatchIntents', fx.intentId);
  const account = await read('refundAccounts', paymentScopeKey(fx.scope));
  const manifest = await read('refundAllocationManifests', operation.allocationManifestId);
  const reservation = await read('refundReservations', manifest.entries[0].reservationId);
  assert.equal(operation.state, 'processed');
  assert.equal(operation.providerOutcome, 'processed');
  assert.equal(operation.reconciliationState, 'open');
  assert.equal(intent.state, 'reconciliation_required');
  assert.equal(account.processedAmountPaise, fx.reserved.amountPaise);
  assert.equal(account.reservedAmountPaise, 0);
  assert.equal(account.reconciliationRequired, true);
  assert.equal(reservation.state, 'consumed');
  const factAfter = await read('providerRefunds', refundKey);
  const postingAfter = await read('refundFinancialEvents', postingId);
  assert.deepEqual({
    provider: factAfter.provider,
    merchantAccountNamespace: factAfter.merchantAccountNamespace,
    environment: factAfter.environment,
    paymentScopeKey: factAfter.paymentScopeKey,
    paymentId: factAfter.paymentId,
    casaioOrderId: factAfter.casaioOrderId,
    refundId: factAfter.refundId,
    currency: factAfter.currency,
    firstObservedAmountPaise: factAfter.firstObservedAmountPaise,
    processedAmountPaise: factAfter.processedAmountPaise,
    postingEventId: factAfter.postingEventId,
  }, factIdentityBefore);
  assert.deepEqual({
    eventId: postingAfter.eventId,
    eventType: postingAfter.eventType,
    providerRefundKey: postingAfter.providerRefundKey,
    refundId: postingAfter.refundId,
    paymentScopeKey: postingAfter.paymentScopeKey,
    paymentId: postingAfter.paymentId,
    casaioOrderId: postingAfter.casaioOrderId,
    operationId: postingAfter.operationId,
    amountPaise: postingAfter.amountPaise,
    currency: postingAfter.currency,
  }, postingIdentityBefore);
  assert.equal(await countRefundPostings(refundKey), 1);
  const reviews = await db.collection('fakeRefundDispatchReviews').where('operationId', '==', fx.reserved.operationId).get();
  assert.equal(reviews.size, 1);
  assert.equal(reviews.docs[0].data().reviewKind, 'PROVIDER_RESPONSE_VS_PROCESSED_FACT');
  assert.deepEqual(reviews.docs[0].data().providerResponse, {
    status: 'malformed', refundId: `fake_rfnd_${fx.intentId.slice(0, 18)}`,
    amountPaise: fx.reserved.amountPaise + 1, currency: 'INR',
  });
});

test('dispatch preflight freezes on a prior fact with a provider namespace inconsistent with its trusted refund key', async () => {
  const fx = await fixture();
  const refundId = `fake_rfnd_prior_${fx.intentId.slice(0, 12)}`;
  const refundKey = providerRefundKey(fx.scope, refundId);
  const postingId = sha256Canonical(['casaio-refund-posting-v1', refundKey]);
  const scopeKey = paymentScopeKey(fx.scope);
  const fact = {
    schemaVersion: 1, provider: 'fake_test', merchantAccountNamespace: `${fx.scope.merchantAccountNamespace}_wrong`,
    environment: 'test', paymentScopeKey: scopeKey, paymentId: fx.scope.paymentId,
    casaioOrderId: fx.orderId, refundId, firstObservedStatus: 'processed',
    firstObservedAmountPaise: fx.reserved.amountPaise, processedAmountPaise: fx.reserved.amountPaise,
    currency: 'INR', postingEventId: postingId,
  };
  const posting = {
    schemaVersion: 1, eventId: postingId, eventType: 'refund_processed_posted', providerRefundKey: refundKey,
    refundId, paymentScopeKey: scopeKey, paymentId: fx.scope.paymentId, casaioOrderId: fx.orderId,
    operationId: 'prior_operation', amountPaise: fx.reserved.amountPaise, currency: 'INR',
  };
  await db.collection('providerRefunds').doc(refundKey).create(fact);
  await db.collection('refundFinancialEvents').doc(postingId).create(posting);

  const result = await submitFakeRefund({ assertion: fx.assertion, db });
  assert.equal(result.kind, 'reconciliation_required');
  assert.equal(result.fakeProviderPostCount, 0);
  assert.equal(await read('fakeRefundDispatchIntents', fx.intentId), undefined);
  assert.equal(await read('refundAttempts', sha256Canonical(['casaio-refund-attempt-v1', fx.reserved.operationId])), undefined);
  assert.deepEqual(await read('providerRefunds', refundKey), fact);
  assert.deepEqual(await read('refundFinancialEvents', postingId), posting);
  const account = await read('refundAccounts', scopeKey);
  assert.equal(account.reconciliationRequired, true);
  assert.equal(account.refundSubmissionsBlocked, true);
  const reviews = await db.collection('fakeRefundDispatchReviews').where('providerRefundKey', '==', refundKey).get();
  assert.equal(reviews.size, 1);
  assert.equal(reviews.docs[0].data().reviewKind, 'PROVIDER_REFUND_IDENTITY_OR_POSTING_CONFLICT');
});

test('intent reconciliation quarantines mismatched persisted provider identity without posting again', async () => {
  const fx = await fixture();
  const submitted = await submitFakeRefund({ assertion: fx.assertion, db });
  assert.equal(submitted.kind, 'provider_accepted');
  const refundId = `fake_rfnd_${fx.intentId.slice(0, 18)}`;
  const applied = await applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.orderId,
    operationId: fx.reserved.operationId, eventId: 'fake_evt_identity_quarantine',
    outcome: 'processed', refundId, amountPaise: fx.reserved.amountPaise, currency: 'INR', actor: fx.actor }, db);
  assert.equal(applied.kind, 'processed');
  const refundKey = providerRefundKey(fx.scope, refundId);
  const postingId = sha256Canonical(['casaio-refund-posting-v1', refundKey]);
  const originalFact = await read('providerRefunds', refundKey);
  await db.collection('providerRefunds').doc(refundKey).update({ merchantAccountNamespace: 'contradictory_namespace' });
  const factWithConflict = await read('providerRefunds', refundKey);
  const postingBefore = await read('refundFinancialEvents', postingId);

  const result = await reconcileFakeDispatchIntentAfterEvidence({ actor: fx.actor,
    operationId: fx.reserved.operationId, db });
  assert.equal(result.kind, 'evidence_conflict');
  assert.deepEqual(await read('providerRefunds', refundKey), factWithConflict);
  assert.deepEqual(await read('refundFinancialEvents', postingId), postingBefore);
  assert.equal(await countRefundPostings(refundKey), 1);
  assert.equal((await read('refundAccounts', paymentScopeKey(fx.scope))).reconciliationRequired, true);
  assert.equal((await read('refundOperations', fx.reserved.operationId)).state, 'processed');
  assert.equal((await read('refundOperations', fx.reserved.operationId)).reconciliationState, 'open');
  const reviews = await db.collection('fakeRefundDispatchReviews').where('operationId', '==', fx.reserved.operationId).get();
  assert.equal(reviews.size, 1);
  assert.equal(reviews.docs[0].data().reviewKind, 'PROVIDER_REFUND_IDENTITY_REQUIRES_RECONCILIATION');
  assert.equal(originalFact.providerRefundKey, undefined, 'mapped provider fact identity remains represented by its deterministic document key');
});

test('already-processed operation without an intent cannot dispatch or create ledger records', async () => {
  const fx = await fixture();
  const refundId = `fake_rfnd_${fx.intentId.slice(0, 18)}`;
  await applyFakeProviderOutcome({ scope: fx.scope, casaioOrderId: fx.orderId, operationId: fx.reserved.operationId,
    eventId: 'fake_evt_processed_without_dispatch_intent', outcome: 'processed', refundId,
    amountPaise: fx.reserved.amountPaise, currency: 'INR', actor: fx.actor }, db);
  const beforeAccount = await read('refundAccounts', paymentScopeKey(fx.scope));
  const beforeFinancialEvents = await count('refundFinancialEvents', 'paymentScopeKey', paymentScopeKey(fx.scope));
  const beforeReservations = await count('refundReservations', 'operationId', fx.reserved.operationId);
  const outcome = await submitFakeRefund({ assertion: fx.assertion, db });
  assert.equal(outcome.kind, 'already_applied');
  assert.equal(outcome.fakeProviderPostCount, 0);
  assert.equal(await read('fakeRefundDispatchIntents', fx.intentId), undefined);
  assert.equal((await read('refundOperations', fx.reserved.operationId)).state, 'processed');
  assert.deepEqual(await read('refundAccounts', paymentScopeKey(fx.scope)), beforeAccount);
  assert.equal(await count('refundFinancialEvents', 'paymentScopeKey', paymentScopeKey(fx.scope)), beforeFinancialEvents);
  assert.equal(await count('refundReservations', 'operationId', fx.reserved.operationId), beforeReservations);
});

test('provider injection and subclass-shaped adapters are ignored by the non-injectable broker API', async () => {
  const fx = await fixture();
  let customCalls = 0;
  class NetworkCapableSubclass {
    async postRefund() { customCalls++; throw new Error('must never execute'); }
  }
  const attemptedAdapter = new NetworkCapableSubclass();
  assert.equal(broker.FakeOnlyRefundProvider, undefined, 'the provider implementation is module-private');
  const result = await submitFakeRefund({ assertion: fx.assertion, db, provider: attemptedAdapter,
    customProvider: { postRefund: async () => { customCalls++; } } });
  assert.equal(result.kind, 'provider_accepted');
  assert.equal(result.fakeProviderPostCount, 1);
  assert.equal(customCalls, 0);
});

