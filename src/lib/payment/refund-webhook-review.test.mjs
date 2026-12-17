import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'server-only') return undefined;
  return originalLoad.call(this, request, ...args);
};
const { recordLegacyRefundReview } = await import('@/lib/payment/refund-webhook-review');
Module._load = originalLoad;

function makeDb() {
  const records = new Map([['refundWebhookReview/' + 'a'.repeat(64), {
    event: 'refund.processed', amountPaise: 1000, paymentId: 'pay_safe', reason: 'legacy_balance_missing',
  }]]);
  let queue = Promise.resolve();
  const ref = (path) => ({ id: path.split('/').at(-1), path });
  const collection = (path) => ({ path, doc: (id) => ref(`${path}/${id}`) });
  const db = {
    collection,
    runTransaction(callback) {
      const next = queue.then(async () => {
        const writes = [];
        const tx = {
          get: async (r) => ({ exists: records.has(r.path), data: () => records.get(r.path) }),
          create: (r, value) => writes.push(() => { if (records.has(r.path)) throw new Error('exists'); records.set(r.path, value); }),
          set: (r, value) => writes.push(() => records.set(r.path, value)),
        };
        const value = await callback(tx);
        writes.forEach((write) => write());
        return value;
      });
      queue = next.then(() => undefined, () => undefined);
      return next;
    },
  };
  return { db, records };
}

const eventId = 'a'.repeat(64);

test('review note is append-only and leaves original event and financial records untouched', async () => {
  const { db, records } = makeDb();
  const original = structuredClone(records.get(`refundWebhookReview/${eventId}`));
  const result = await recordLegacyRefundReview(eventId, 0, 'admin-1', 'Checked provider dashboard; balance evidence is unavailable.', db);
  assert.deepEqual(result, { kind: 'recorded', version: 1 });
  assert.deepEqual(records.get(`refundWebhookReview/${eventId}`), original);
  assert.equal(records.get(`refundWebhookReviewActions/${eventId}_v1`).outcome, 'reviewed_unresolved');
  assert.equal(records.get(`refundWebhookReviewActions/${eventId}_v1`).actorUid, 'admin-1');
  assert.equal(records.get(`refundWebhookReviewState/${eventId}`).reviewed, true);
  assert.equal([...records.keys()].some((key) => key.startsWith('orders/')), false);
});

test('review note is mandatory and stale concurrent review versions cannot overwrite history', async () => {
  const { db, records } = makeDb();
  assert.equal((await recordLegacyRefundReview(eventId, 0, 'admin-1', 'short', db)).kind, 'invalid');
  const results = await Promise.all([
    recordLegacyRefundReview(eventId, 0, 'admin-1', 'Investigated; waiting for trusted provider evidence.', db),
    recordLegacyRefundReview(eventId, 0, 'admin-2', 'Second investigation note with valid details.', db),
  ]);
  assert.equal(results.filter((result) => result.kind === 'recorded').length, 1);
  assert.equal(results.filter((result) => result.kind === 'conflict').length, 1);
  assert.equal([...records.keys()].filter((key) => key.startsWith(`refundWebhookReviewActions/${eventId}_v`)).length, 1);
});
