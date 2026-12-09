import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'server-only') return undefined;
  return originalLoad.call(this, request, ...args);
};
const { recordWebhookInboxReview } = await import('@/lib/payment/webhook-inbox-operator');
const {
  beginWebhookRecoveryInvocation, completeWebhookRecoveryInvocation,
  recordWebhookRecoveryConsidered, recordWebhookRecoveryResult,
} = await import('@/lib/payment/webhook-recovery-audit');
Module._load = originalLoad;

function makeDb(seed = []) {
  const records = new Map(seed);
  let queue = Promise.resolve();
  const ref = (path) => ({ id: path.split('/').at(-1), path, collection: (name) => collection(`${path}/${name}`) });
  const collection = (path) => ({ doc: (id) => ref(`${path}/${id}`) });
  const db = {
    records, collection,
    runTransaction(callback) {
      const run = queue.then(async () => {
        const writes = [];
        const tx = {
          get: async (document) => ({ exists: records.has(document.path), data: () => records.get(document.path) }),
          create: (document, value) => writes.push(() => { if (records.has(document.path)) throw new Error('exists'); records.set(document.path, value); }),
          set: (document, value) => writes.push(() => records.set(document.path, value)),
        };
        const result = await callback(tx);
        writes.forEach((write) => write());
        return result;
      });
      queue = run.then(() => undefined, () => undefined);
      return run;
    },
  };
  return db;
}

const eventKey = 'a'.repeat(64);

test('v1 review creates append-only notes without mutating the historical receipt', async () => {
  const original = { schemaVersion: 1, eventId: 'evt_legacy', eventType: 'refund.processed', state: 'processed' };
  const db = makeDb([[`razorpayWebhookEvents/${eventKey}`, structuredClone(original)]]);
  const result = await recordWebhookInboxReview({
    eventKey, expectedState: 'processed', expectedSchemaVersion: 1, expectedVersion: 0,
    adminUid: 'admin-1', action: 'reviewed_unresolved', reason: 'Historical receipt reviewed; independent evidence still needed.',
  }, db);
  assert.equal(result.kind, 'recorded');
  assert.deepEqual(db.records.get(`razorpayWebhookEvents/${eventKey}`), original);
  assert.equal(db.records.get(`webhookInboxReviewState/${eventKey}/actions/v1`).adminUid, 'admin-1');
  assert.equal(db.records.get(`webhookInboxReviewState/${eventKey}/actions/v1`).dispositionOnly, true);
});

test('conflicts cannot be forced applied; mandatory reasons and expected state/version are enforced', async () => {
  const db = makeDb([[`razorpayWebhookEvents/${eventKey}`, { schemaVersion: 2, state: 'conflicting' }]]);
  const base = { eventKey, expectedState: 'conflicting', expectedSchemaVersion: 2, expectedVersion: 0, adminUid: 'admin-1' };
  assert.equal((await recordWebhookInboxReview({ ...base, action: 'applied', reason: 'This must never force a terminal effect.' }, db)).kind, 'invalid');
  assert.equal((await recordWebhookInboxReview({ ...base, action: 'escalated', reason: 'short' }, db)).kind, 'invalid');
  assert.equal((await recordWebhookInboxReview({ ...base, expectedState: 'waiting_for_mapping', action: 'escalated', reason: 'Evidence conflict escalated for independent provider review.' }, db)).kind, 'state_conflict');
  const concurrent = await Promise.all([
    recordWebhookInboxReview({ ...base, action: 'escalated', reason: 'Evidence conflict escalated for independent provider review.' }, db),
    recordWebhookInboxReview({ ...base, action: 'reviewed_unresolved', reason: 'Reviewed but remains unresolved pending provider evidence.' }, db),
  ]);
  assert.equal(concurrent.filter((item) => item.kind === 'recorded').length, 1);
  assert.equal(concurrent.filter((item) => item.kind === 'version_conflict').length, 1);
  assert.equal(db.records.get(`razorpayWebhookEvents/${eventKey}`).state, 'conflicting');
});

test('recovery invocation audit is append-only and an interrupted invocation remains detectable', async () => {
  const db = makeDb();
  const id = '12345678-1234-1234-1234-123456789abc';
  assert.equal((await beginWebhookRecoveryInvocation(id, 'admin-uid', 5, 'test', db)).kind, 'started');
  await recordWebhookRecoveryConsidered(id, eventKey, 'evt_1', 'waiting_for_mapping', db);
  await recordWebhookRecoveryResult(id, eventKey, { resultingOutcome: 'waiting_for_mapping', category: 'waiting' }, db);
  assert.equal(db.records.has(`webhookRecoveryInvocations/${id}/completions/final`), false);
  const start = db.records.get(`webhookRecoveryInvocations/${id}`);
  assert.equal(start.status, 'started');
  assert.equal(start.adminUid, 'admin-uid');
  assert.equal(db.records.get(`webhookRecoveryInvocations/${id}/receipts/${eventKey}`).previousState, 'waiting_for_mapping');
  assert.equal(db.records.get(`webhookRecoveryInvocations/${id}/results/${eventKey}`).category, 'waiting');
  await completeWebhookRecoveryInvocation(id, { status: 'interrupted', actualBatchCount: 1, counts: { waiting: 1 }, safeErrorCode: 'recovery_interrupted' }, db);
  assert.equal(db.records.get(`webhookRecoveryInvocations/${id}/completions/final`).status, 'interrupted');
  assert.equal(start.status, 'started');
});
