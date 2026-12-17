import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'server-only') return undefined;
  return originalLoad.call(this, request, ...args);
};
const {
  claimRazorpayWebhookInboxEvent,
  classifyRazorpayWebhookReceiptVersion,
  finishRazorpayWebhookInboxEvent,
  getRazorpayWebhookEventKey,
  isCurrentRazorpayWebhookClaim,
  isValidRazorpayWebhookEventId,
  isValidRazorpayWebhookEventType,
  isV2RazorpayWebhookReceipt,
  persistRazorpayWebhookInboxEvent,
} = await import('@/lib/payment/razorpay-webhook-inbox');
Module._load = originalLoad;

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function makeDb() {
  const records = new Map();
  let queue = Promise.resolve();
  let nextId = 0;

  function ref(path) {
    return {
      id: path.split('/').at(-1),
      path,
      collection(name) { return collection(`${path}/${name}`); },
    };
  }
  function collection(path) {
    return { doc(id) { return ref(`${path}/${id ?? `auto-${++nextId}`}`); } };
  }

  const db = {
    collection,
    records,
    runTransaction(callback) {
      const run = queue.then(async () => {
        const writes = [];
        let writeStarted = false;
        const transaction = {
          get: async (documentRef) => {
            assert.equal(writeStarted, false, `read after write: ${documentRef.path}`);
            const value = records.get(documentRef.path);
            return { exists: value !== undefined, data: () => clone(value) };
          },
          create: (documentRef, value) => {
            writeStarted = true;
            writes.push(() => {
              if (records.has(documentRef.path)) throw new Error(`already exists: ${documentRef.path}`);
              records.set(documentRef.path, clone(value));
            });
          },
          update: (documentRef, value) => {
            writeStarted = true;
            writes.push(() => records.set(documentRef.path, { ...clone(records.get(documentRef.path)), ...clone(value) }));
          },
        };
        const result = await callback(transaction);
        writes.forEach((write) => write());
        return result;
      });
      queue = run.then(() => undefined, () => undefined);
      return run;
    },
  };
  return db;
}

function envelope(eventId = 'evt_test_123', payloadHash = 'a'.repeat(64), extra = {}) {
  return {
    mode: 'test',
    eventId,
    eventType: 'refund.processed',
    payloadHash,
    entityIds: { paymentId: 'pay_test', refundId: 'rfnd_test' },
    normalizedPayload: { refund: { id: 'rfnd_test', payment_id: 'pay_test', amount: 1000, currency: 'INR', status: 'processed' } },
    ...extra,
  };
}

let identityCounter = 0;

function verifiedRefundEvidence(duplicate = false) {
  return {
    kind: 'refund_processed', domainOrderId: 'order-test', providerPaymentId: 'pay_test',
    providerOrderId: null, providerRefundId: 'rfnd_test', amountPaise: 1000, currency: 'INR',
    verification: duplicate ? 'handler_verified_duplicate' : 'handler_transaction_applied',
  };
}

async function claimedReceipt(db, extra = {}) {
  identityCounter++;
  const persisted = await persistRazorpayWebhookInboxEvent(db, envelope('evt_identity_' + identityCounter, 'a'.repeat(64), extra));
  const claim = await claimRazorpayWebhookInboxEvent(db, persisted.eventKey, 'identity-worker', 10_000, 5_000);
  assert.equal(claim.kind, 'claimed');
  const eventPath = `razorpayWebhookEvents/${persisted.eventKey}`;
  const event = db.records.get(eventPath);
  const effectPath = `razorpayWebhookEffects/${event.reconciliationEffect.key}`;
  return { eventKey: persisted.eventKey, eventPath, effectPath, claim: claim.claim };
}

test('validates event identity and type and writes normalized receipt evidence once', async () => {
  const db = makeDb();
  assert.equal(isValidRazorpayWebhookEventId('evt_abc-123'), true);
  assert.equal(isValidRazorpayWebhookEventId('bad/event'), false);
  assert.equal(isValidRazorpayWebhookEventType('refund.processed'), true);
  assert.equal(isValidRazorpayWebhookEventType('not an event'), false);

  const result = await persistRazorpayWebhookInboxEvent(db, envelope(), new Date(1000));
  assert.equal(result.kind, 'created');
  const key = getRazorpayWebhookEventKey('test', 'evt_test_123');
  const event = db.records.get(`razorpayWebhookEvents/${key}`);
  assert.equal(event.state, 'pending');
  assert.equal(event.eventId, 'evt_test_123');
  assert.equal(event.payloadHash, 'a'.repeat(64));
  assert.equal(db.records.get(`razorpayWebhookEvents/${key}/evidence/receipt`).eventId, 'evt_test_123');
  assert.equal(db.records.has(`razorpayWebhookEvents/${key}/history/received`), true);
  assert.equal(db.records.size, 3);
});

test('duplicate event delivery is idempotent and conflicting reuse is quarantined', async () => {
  const db = makeDb();
  const first = await persistRazorpayWebhookInboxEvent(db, envelope(), new Date(1000));
  const duplicate = await persistRazorpayWebhookInboxEvent(db, envelope(), new Date(2000));
  assert.equal(first.kind, 'created');
  assert.equal(duplicate.kind, 'duplicate');
  assert.equal(db.records.size, 3);

  const conflict = await persistRazorpayWebhookInboxEvent(db, envelope('evt_test_123', 'b'.repeat(64)), new Date(3000));
  assert.equal(conflict.kind, 'conflict');
  assert.equal(db.records.size, 4);
  assert.equal([...db.records.keys()].some((path) => path.startsWith('razorpayWebhookEventConflicts/')), true);
});

test('conflicting event-id reuse records a sidecar but never mutates a legacy source receipt', async () => {
  const db = makeDb();
  const legacyKey = getRazorpayWebhookEventKey('test', 'evt_legacy_reuse');
  const original = { schemaVersion: 1, eventId: 'evt_legacy_reuse', eventType: 'refund.processed', state: 'processed', payloadHash: 'a'.repeat(64), attempts: 3 };
  db.records.set(`razorpayWebhookEvents/${legacyKey}`, clone(original));
  const result = await persistRazorpayWebhookInboxEvent(db, envelope('evt_legacy_reuse', 'b'.repeat(64)), new Date(3000));
  assert.equal(result.kind, 'conflict');
  assert.deepEqual(db.records.get(`razorpayWebhookEvents/${legacyKey}`), original);
  assert.equal([...db.records.keys()].some((path) => path.startsWith('razorpayWebhookEventConflicts/')), true);
});

test('missing event identity is rejected without writing an inbox record', async () => {
  const db = makeDb();
  assert.equal((await persistRazorpayWebhookInboxEvent(db, envelope(''), new Date(1000))).kind, 'invalid_event_id');
  assert.equal(db.records.size, 0);
});

test('concurrent claims grant one worker and a second worker sees the active lease', async () => {
  const db = makeDb();
  await persistRazorpayWebhookInboxEvent(db, envelope());
  const key = getRazorpayWebhookEventKey('test', 'evt_test_123');
  const results = await Promise.all([
    claimRazorpayWebhookInboxEvent(db, key, 'worker-a', 10_000, 5_000),
    claimRazorpayWebhookInboxEvent(db, key, 'worker-b', 10_000, 5_000),
  ]);
  assert.equal(results.filter((result) => result.kind === 'claimed').length, 1);
  assert.equal(results.filter((result) => result.kind === 'busy').length, 1);
});

test('expired processing lease is reclaimed with a fence; stale worker cannot finish', async () => {
  const db = makeDb();
  await persistRazorpayWebhookInboxEvent(db, envelope());
  const key = getRazorpayWebhookEventKey('test', 'evt_test_123');
  const first = await claimRazorpayWebhookInboxEvent(db, key, 'worker-a', 10_000, 5_000);
  assert.equal(first.kind, 'claimed');
  const busy = await claimRazorpayWebhookInboxEvent(db, key, 'worker-b', 14_999, 5_000);
  assert.equal(busy.kind, 'busy');
  const reclaimed = await claimRazorpayWebhookInboxEvent(db, key, 'worker-b', 15_000, 5_000);
  assert.equal(reclaimed.kind, 'claimed');
  assert.equal(reclaimed.claim.generation, first.claim.generation + 1);
  assert.equal(isCurrentRazorpayWebhookClaim(db.records.get(`razorpayWebhookEvents/${key}`), first.claim, 15_001), false);
  assert.equal((await finishRazorpayWebhookInboxEvent(db, first.claim, 'applied', 15_001)).kind, 'stale_claim');
  assert.equal((await finishRazorpayWebhookInboxEvent(db, reclaimed.claim, 'applied', 15_002, undefined, verifiedRefundEvidence())).kind, 'finished');
  assert.equal(db.records.get(`razorpayWebhookEvents/${key}`).state, 'applied');
  const completed = db.records.get(`razorpayWebhookEvents/${key}`).reconciliationEffect;
  assert.equal(completed.status, 'finalized');
  assert.equal(completed.outcomeClass, 'domain_effect_applied');
  assert.equal(db.records.get(`razorpayWebhookEffects/${completed.key}`).status, 'finalized');
  assert.equal(db.records.get(`razorpayWebhookEffects/${completed.key}`).outcomeClass, 'domain_effect_applied');
  assert.equal(db.records.get(`razorpayWebhookEffects/${completed.key}`).recordPurpose, 'webhook_processing_coordination_only');
  assert.equal(db.records.get(`razorpayWebhookEffects/${completed.key}`).ledgerPostingAuthority, 'none');
  assert.equal(db.records.get(`razorpayWebhookEffects/${completed.key}`).financialEvidence, undefined);
  assert.equal(db.records.has(`razorpayWebhookEvents/${key}/history/claim_2`), true);
});

test('claim persists a stable expected-effect intent before processing and recovery reuses its identity', async () => {
  const db = makeDb();
  const { eventKey } = await persistRazorpayWebhookInboxEvent(db, envelope());
  const first = await claimRazorpayWebhookInboxEvent(db, eventKey, 'worker-before-crash', 10_000, 5_000);
  assert.equal(first.kind, 'claimed');
  const eventPath = `razorpayWebhookEvents/${eventKey}`;
  const prepared = db.records.get(eventPath).reconciliationEffect;
  assert.equal(prepared.status, 'prepared');
  assert.equal(prepared.kind, 'refund_processed');
  const effectPath = `razorpayWebhookEffects/${prepared.key}`;
  assert.equal(db.records.get(effectPath).status, 'prepared');
  // Simulated crash before the domain handler: the expired lease is reclaimed, but no false applied state exists.
  assert.equal(db.records.get(eventPath).state, 'processing');
  const second = await claimRazorpayWebhookInboxEvent(db, eventKey, 'worker-after-crash', 610_000, 5_000);
  assert.equal(second.kind, 'claimed');
  assert.equal(second.claim.generation, first.claim.generation + 1);
  assert.equal(db.records.get(eventPath).reconciliationEffect.key, prepared.key);
  assert.equal(db.records.get(effectPath).status, 'prepared');
  assert.equal((await finishRazorpayWebhookInboxEvent(db, second.claim, 'applied', 610_001, undefined, verifiedRefundEvidence())).kind, 'finished');
  assert.equal(db.records.get(eventPath).reconciliationEffect.status, 'finalized');
  assert.equal(db.records.get(eventPath).reconciliationEffect.outcomeClass, 'domain_effect_applied');
  assert.equal(db.records.get(eventPath).reconciliationEffect.ledgerPostingAuthority, 'none');
  assert.equal(db.records.get(eventPath).reconciliationEffect.financialEvidence, null);
});

test('crash after a simulated domain effect can be replayed under the same stable identity without repeating the effect', async () => {
  const db = makeDb();
  const { eventKey } = await persistRazorpayWebhookInboxEvent(db, envelope());
  const first = await claimRazorpayWebhookInboxEvent(db, eventKey, 'worker-effect', 10_000, 5_000);
  const intent = db.records.get(`razorpayWebhookEvents/${eventKey}`).reconciliationEffect;
  db.records.set('orders/order-test/cancellationEffects/' + intent.key, { applied: true });
  // Simulate the process dying after the transactional domain update and before finish().
  const recovered = await claimRazorpayWebhookInboxEvent(db, eventKey, 'worker-recovery', 610_000, 5_000);
  assert.equal(recovered.kind, 'claimed');
  assert.equal(db.records.get('razorpayWebhookEvents/' + eventKey).reconciliationEffect.key, intent.key);
  assert.equal((await finishRazorpayWebhookInboxEvent(db, recovered.claim, 'duplicate', 610_001, undefined, verifiedRefundEvidence(true))).kind, 'finished');
  assert.equal(db.records.get('orders/order-test/cancellationEffects/' + intent.key).applied, true);
  assert.equal(db.records.get('razorpayWebhookEffects/' + intent.key).outcome, 'duplicate');
  assert.equal(db.records.get('razorpayWebhookEffects/' + intent.key).outcomeClass, 'duplicate_domain_effect_verified');
  assert.equal(db.records.get('razorpayWebhookEffects/' + intent.key).financialEvidence, undefined);
  assert.equal(first.kind, 'claimed');
});

test('finalization fails closed if the durable effect intent is missing', async () => {
  const db = makeDb();
  const { eventKey } = await persistRazorpayWebhookInboxEvent(db, envelope());
  const { claim } = await claimRazorpayWebhookInboxEvent(db, eventKey, 'worker', 10_000, 5_000);
  const effectKey = db.records.get('razorpayWebhookEvents/' + eventKey).reconciliationEffect.key;
  db.records.delete('razorpayWebhookEffects/' + effectKey);
  assert.equal((await finishRazorpayWebhookInboxEvent(db, claim, 'applied', 10_001, undefined, verifiedRefundEvidence())).kind, 'conflicting_effect');
  assert.equal(db.records.get('razorpayWebhookEvents/' + eventKey).state, 'conflicting');
});

test('claim rejects an event type mismatch in the effect marker', async () => {
  const db = makeDb();
  const { eventKey, eventPath, effectPath } = await claimedReceipt(db);
  db.records.set(effectPath, { ...db.records.get(effectPath), eventType: 'refund.failed' });
  const result = await claimRazorpayWebhookInboxEvent(db, eventKey, 'next-worker', 15_000, 5_000);
  assert.equal(result.kind, 'terminal');
  assert.equal(db.records.get(eventPath).state, 'conflicting');
});

test('claim rejects a payment ID mismatch in the effect marker', async () => {
  const db = makeDb();
  const { eventKey, eventPath, effectPath } = await claimedReceipt(db);
  const marker = db.records.get(effectPath);
  db.records.set(effectPath, { ...marker, expected: { ...marker.expected, paymentId: 'pay_other' } });
  const result = await claimRazorpayWebhookInboxEvent(db, eventKey, 'next-worker', 15_000, 5_000);
  assert.equal(result.kind, 'terminal');
  assert.equal(db.records.get(eventPath).state, 'conflicting');
  assert.equal(db.records.get(effectPath).expected.paymentId, 'pay_other');
});

test('claim rejects a provider order ID mismatch in the effect marker', async () => {
  const db = makeDb();
  const { eventKey, effectPath } = await claimedReceipt(db, { entityIds: { paymentId: 'pay_test', razorpayOrderId: 'order_test', refundId: 'rfnd_test' } });
  const marker = db.records.get(effectPath);
  db.records.set(effectPath, { ...marker, expected: { ...marker.expected, razorpayOrderId: 'order_other' } });
  assert.equal((await claimRazorpayWebhookInboxEvent(db, eventKey, 'next-worker', 15_000, 5_000)).kind, 'terminal');
  assert.equal(db.records.get(effectPath).expected.razorpayOrderId, 'order_other');
  assert.equal(db.records.get(effectPath).status, 'prepared');
});

test('claim rejects a refund ID mismatch in the effect marker', async () => {
  const db = makeDb();
  const { eventKey, effectPath } = await claimedReceipt(db);
  const marker = db.records.get(effectPath);
  db.records.set(effectPath, { ...marker, expected: { ...marker.expected, refundId: 'rfnd_other' } });
  assert.equal((await claimRazorpayWebhookInboxEvent(db, eventKey, 'next-worker', 15_000, 5_000)).kind, 'terminal');
  assert.equal(db.records.get(effectPath).expected.refundId, 'rfnd_other');
});

test('claim rejects a deterministic expected-effect identity mismatch', async () => {
  const db = makeDb();
  const { eventKey, effectPath } = await claimedReceipt(db);
  const marker = db.records.get(effectPath);
  db.records.set(effectPath, { ...marker, idempotencyKey: 'f'.repeat(64) });
  assert.equal((await claimRazorpayWebhookInboxEvent(db, eventKey, 'next-worker', 15_000, 5_000)).kind, 'terminal');
  assert.equal(db.records.get(effectPath).idempotencyKey, 'f'.repeat(64));
});

test('effect marker authority mismatch is quarantined and the original marker is preserved', async () => {
  const db = makeDb();
  const { eventKey, eventPath, effectPath } = await claimedReceipt(db);
  const original = clone(db.records.get(effectPath));
  db.records.set(effectPath, { ...original, ledgerPostingAuthority: 'refund_ledger' });
  const tampered = clone(db.records.get(effectPath));
  const result = await claimRazorpayWebhookInboxEvent(db, eventKey, 'next-worker', 15_000, 5_000);
  assert.equal(result.kind, 'terminal');
  assert.equal(db.records.get(eventPath).state, 'conflicting');
  assert.deepEqual(db.records.get(effectPath), tampered);
});

test('finish rejects an embedded event type mismatch and preserves the mismatched marker', async () => {
  const db = makeDb();
  const { eventPath, effectPath, claim } = await claimedReceipt(db);
  const event = db.records.get(eventPath);
  db.records.set(eventPath, { ...event, reconciliationEffect: { ...event.reconciliationEffect, eventType: 'refund.failed' } });
  const markerBefore = clone(db.records.get(effectPath));
  assert.equal((await finishRazorpayWebhookInboxEvent(db, claim, 'applied', 10_001, undefined, verifiedRefundEvidence())).kind, 'conflicting_effect');
  assert.deepEqual(db.records.get(effectPath), markerBefore);
  assert.equal(db.records.get(eventPath).state, 'conflicting');
});

test('finish rejects a fencing generation mismatch', async () => {
  const db = makeDb();
  const { eventPath, effectPath, claim } = await claimedReceipt(db);
  const marker = db.records.get(effectPath);
  db.records.set(effectPath, { ...marker, generation: claim.generation + 1 });
  assert.equal((await finishRazorpayWebhookInboxEvent(db, claim, 'applied', 10_001, undefined, verifiedRefundEvidence())).kind, 'conflicting_effect');
  assert.equal(db.records.get(eventPath).state, 'conflicting');
});

test('duplicate financial event requires independently verified existing-effect evidence', async () => {
  const db = makeDb();
  const { eventPath, effectPath, claim } = await claimedReceipt(db);
  assert.equal((await finishRazorpayWebhookInboxEvent(db, claim, 'duplicate', 10_001)).kind, 'conflicting_financial_evidence');
  assert.equal(db.records.get(eventPath).state, 'conflicting');
  assert.equal(db.records.get(effectPath).status, 'prepared');
});

test('ignored event is finalized as non-financial and has no financial evidence', async () => {
  const db = makeDb();
  const { eventPath, effectPath, claim } = await claimedReceipt(db);
  assert.equal((await finishRazorpayWebhookInboxEvent(db, claim, 'ignored', 10_001)).kind, 'finished');
  assert.equal(db.records.get(eventPath).reconciliationEffect.outcomeClass, 'non_financial');
  assert.equal(db.records.get(effectPath).outcomeClass, 'non_financial');
  assert.equal(db.records.get(effectPath).financialEvidence, undefined);
});

test('ignored outcome rejects supplied financial evidence instead of implying a posting', async () => {
  const db = makeDb();
  const { eventPath, claim } = await claimedReceipt(db);
  assert.equal((await finishRazorpayWebhookInboxEvent(db, claim, 'ignored', 10_001, undefined, verifiedRefundEvidence())).kind, 'conflicting_financial_evidence');
  assert.equal(db.records.get(eventPath).state, 'conflicting');
  assert.equal(db.records.get(eventPath).reconciliationEffect.outcomeClass, 'unresolved');
});

test('receipt version classifier admits only the exact v2 number', () => {
  assert.equal(classifyRazorpayWebhookReceiptVersion(2), 'v2');
  assert.equal(classifyRazorpayWebhookReceiptVersion(1), 'v1');
  assert.equal(classifyRazorpayWebhookReceiptVersion(undefined), 'missing');
  assert.equal(classifyRazorpayWebhookReceiptVersion(null), 'malformed');
  assert.equal(classifyRazorpayWebhookReceiptVersion('2'), 'malformed');
  assert.equal(classifyRazorpayWebhookReceiptVersion(2.1), 'malformed');
  assert.equal(classifyRazorpayWebhookReceiptVersion(3), 'unsupported');
  assert.equal(isV2RazorpayWebhookReceipt({ schemaVersion: 2 }), true);
  assert.equal(isV2RazorpayWebhookReceipt({ schemaVersion: '2' }), false);
});

test('due v1 receipt is excluded without changing any persisted fields', async () => {
  const db = makeDb();
  const key = 'b'.repeat(64);
  const original = {
    schemaVersion: 1, state: 'pending', eventId: 'evt_v1_due', eventType: 'refund.processed',
    attempts: 4, generation: 3, liveRecoveryAt: new Date(1), leaseOwner: 'old-worker',
    leaseUntil: new Date(2), reconciliationEffect: { status: 'prepared', key: 'old-effect' },
  };
  db.records.set(`razorpayWebhookEvents/${key}`, clone(original));
  const result = await claimRazorpayWebhookInboxEvent(db, key, 'v2-worker', 10_000);
  assert.equal(result.kind, 'legacy_excluded');
  assert.equal(result.versionClass, 'v1');
  assert.deepEqual(db.records.get(`razorpayWebhookEvents/${key}`), original);
});

test('expired v1 processing claim is excluded without changing lease, attempts, marker or history', async () => {
  const db = makeDb();
  const key = 'c'.repeat(64);
  const original = {
    schemaVersion: 1, state: 'processing', eventId: 'evt_v1_expired', eventType: 'payment.captured',
    attempts: 9, generation: 8, testRecoveryAt: new Date(1), leaseOwner: 'legacy-worker',
    leaseUntil: new Date(2), reconciliationEffect: { status: 'prepared', key: 'legacy-effect' },
  };
  db.records.set(`razorpayWebhookEvents/${key}`, clone(original));
  db.records.set('razorpayWebhookEffects/legacy-effect', { status: 'prepared', generation: 8 });
  const marker = clone(db.records.get('razorpayWebhookEffects/legacy-effect'));
  const result = await claimRazorpayWebhookInboxEvent(db, key, 'v2-worker', 10_000);
  assert.equal(result.kind, 'legacy_excluded');
  assert.deepEqual(db.records.get(`razorpayWebhookEvents/${key}`), original);
  assert.deepEqual(db.records.get('razorpayWebhookEffects/legacy-effect'), marker);
  assert.equal([...db.records.keys()].some((path) => path.includes('/history/')), false);
});

test('missing and malformed receipt versions are excluded without source mutations', async () => {
  for (const [index, schemaVersion] of [[0, undefined], [1, '2'], [2, 2.5], [3, 3]]) {
    const db = makeDb();
    const key = String(index + 1).repeat(64);
    const original = { state: 'pending', attempts: 6, generation: 2, testRecoveryAt: new Date(1), ...(schemaVersion === undefined ? {} : { schemaVersion }) };
    db.records.set(`razorpayWebhookEvents/${key}`, clone(original));
    const result = await claimRazorpayWebhookInboxEvent(db, key, 'v2-worker', 10_000);
    assert.equal(result.kind, 'legacy_excluded');
    assert.deepEqual(db.records.get(`razorpayWebhookEvents/${key}`), original);
  }
});

test('retryable failure can be reclaimed while manual review remains terminal', async () => {
  const db = makeDb();
  await persistRazorpayWebhookInboxEvent(db, envelope());
  const key = getRazorpayWebhookEventKey('test', 'evt_test_123');
  const first = await claimRazorpayWebhookInboxEvent(db, key, 'worker-a', 1_000, 5_000);
  assert.equal(first.kind, 'claimed');
  assert.equal((await finishRazorpayWebhookInboxEvent(db, first.claim, 'retryable_failure', 2_000, 'unsafe freeform error')).kind, 'finished');
  const retry = await claimRazorpayWebhookInboxEvent(db, key, 'worker-b', 32_000, 5_000);
  assert.equal(retry.kind, 'claimed');
  assert.equal((await finishRazorpayWebhookInboxEvent(db, retry.claim, 'manual_review', 33_000, 'invalid_refund_payload')).kind, 'finished');
  assert.equal((await claimRazorpayWebhookInboxEvent(db, key, 'worker-c', 34_000, 5_000)).kind, 'terminal');
  assert.equal(db.records.get(`razorpayWebhookEvents/${key}`).lastFailureCode, 'invalid_refund_payload');
});

test('repeated abandonment is bounded and further claims preserve the evidence for review', async () => {
  const db = makeDb();
  const { eventKey } = await persistRazorpayWebhookInboxEvent(db, envelope());
  for (let i = 0; i < 12; i++) {
    assert.equal((await claimRazorpayWebhookInboxEvent(db, eventKey, 'worker-' + i, 1000 * i, 1000)).kind, 'claimed');
  }
  assert.equal((await claimRazorpayWebhookInboxEvent(db, eventKey, 'last', 12000, 1000)).kind, 'terminal');
  const row = db.records.get('razorpayWebhookEvents/' + eventKey);
  assert.equal(row.state, 'manual_review');
  assert.equal(row.lastFailureCode, 'retry_budget_exhausted');
  assert.equal(row.testRecoveryAt, null);
  assert.equal(row.attempts, 12);
});

test('a conflicting digest fences an in-flight claim and preserves the original evidence', async () => {
  const db = makeDb();
  const { eventKey } = await persistRazorpayWebhookInboxEvent(db, envelope());
  const { claim } = await claimRazorpayWebhookInboxEvent(db, eventKey, 'original', 1000);
  await persistRazorpayWebhookInboxEvent(db, envelope('evt_test_123', 'c'.repeat(64)));
  assert.equal((await finishRazorpayWebhookInboxEvent(db, claim, 'applied', 1001, undefined, verifiedRefundEvidence())).kind, 'stale_claim');
  assert.equal((await claimRazorpayWebhookInboxEvent(db, eventKey, 'other', 2000)).kind, 'terminal');
  assert.equal(db.records.get('razorpayWebhookEvents/' + eventKey + '/evidence/receipt').payloadHash, 'a'.repeat(64));
});

test('finalizer independently excludes every non-v2 parent version without mutating any receipt or marker', async (t) => {
  const cases = [
    ['v1 conflict path', 1, 'v1'],
    ['missing version', undefined, 'missing'],
    ['null version', null, 'malformed'],
    ['string v2 version', '2', 'malformed'],
    ['fractional version', 2.5, 'malformed'],
    ['unsupported future version', 3, 'unsupported'],
    ['non-numeric version', false, 'malformed'],
  ];

  for (const [name, schemaVersion, expectedClass] of cases) {
    await t.test(name, async () => {
      const db = makeDb();
      const { eventKey, eventPath, effectPath, claim } = await claimedReceipt(db);
      const parent = clone(db.records.get(eventPath));
      if (schemaVersion === undefined) delete parent.schemaVersion;
      else parent.schemaVersion = schemaVersion;
      // Model a historical/malformed processing record with a current-looking
      // claim, exercising the finalizer boundary independently of claim().
      parent.state = 'processing';
      parent.leaseOwner = claim.workerId;
      parent.leaseUntil = new Date(claim.leaseUntilMs);
      parent.generation = claim.generation;
      db.records.set(eventPath, parent);
      const before = new Map([...db.records].map(([path, value]) => [path, clone(value)]));

      const result = await finishRazorpayWebhookInboxEvent(
        db, claim, 'applied', 10_001, undefined, verifiedRefundEvidence(),
      );

      assert.equal(result.kind, 'legacy_excluded');
      assert.equal(result.versionClass, expectedClass);
      assert.equal(db.records.size, before.size);
      for (const [path, value] of before) assert.deepEqual(db.records.get(path), value, `${name} changed ${path}`);
      assert.equal(db.records.has(`${eventPath}/history/finish_${claim.generation}`), false);
      assert.equal(db.records.get(effectPath).status, 'prepared');
      assert.equal(db.records.get(eventPath).schemaVersion, schemaVersion);
      assert.equal(db.records.get(eventPath).state, 'processing');
      assert.equal(db.records.get(eventPath).leaseOwner, claim.workerId);
      assert.equal(db.records.get(eventPath).attempts, parent.attempts);
      assert.equal(db.records.get(eventPath).updatedAt, parent.updatedAt);
      assert.equal(db.records.get(eventPath).reconciliationEffect.key, parent.reconciliationEffect.key);
      assert.equal(db.records.get(`razorpayWebhookEvents/${eventKey}/evidence/receipt`).schemaVersion, 2);
    });
  }
});

test('concurrent finalization allows one write and the repeated stale finisher cannot change it', async () => {
  const db = makeDb();
  const { eventPath, effectPath, claim } = await claimedReceipt(db);
  const results = await Promise.all([
    finishRazorpayWebhookInboxEvent(db, claim, 'applied', 10_001, undefined, verifiedRefundEvidence()),
    finishRazorpayWebhookInboxEvent(db, claim, 'applied', 10_001, undefined, verifiedRefundEvidence()),
  ]);

  assert.equal(results.filter((result) => result.kind === 'finished').length, 1);
  assert.equal(results.filter((result) => result.kind === 'stale_claim').length, 1);
  assert.equal(db.records.get(eventPath).state, 'applied');
  assert.equal(db.records.get(effectPath).status, 'finalized');
  assert.equal([...db.records.keys()].filter((path) => path === `${eventPath}/history/finish_${claim.generation}`).length, 1);
  const after = new Map([...db.records].map(([path, value]) => [path, clone(value)]));
  assert.equal((await finishRazorpayWebhookInboxEvent(db, claim, 'retryable_failure', 10_002)).kind, 'stale_claim');
  assert.equal(db.records.size, after.size);
  for (const [path, value] of after) assert.deepEqual(db.records.get(path), value);
});
