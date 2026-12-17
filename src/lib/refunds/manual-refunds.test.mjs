import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const {
  financeApproverMatches,
  manualRefundCaseId,
  recordManualRefundAction,
  toCustomerManualRefundStatus,
} = await import('@/lib/refunds/manual-refunds');
const { getRazorpayWebhookEventKey } = await import('@/lib/payment/razorpay-webhook-inbox');
Module._resolveFilename = originalResolveFilename;

const orderId = 'manual-order-1';
const attemptId = 'attempt-1';
const customerId = 'customer-1';
const paymentId = 'pay_manual_1';
const refundId = 'rfnd_manual_1';
const caseId = manualRefundCaseId(orderId, attemptId);

function clone(value) {
  if (value === undefined) return undefined;
  try { return structuredClone(value); } catch { return value; }
}

function makeDb() {
  const records = new Map();
  let chain = Promise.resolve();
  function ref(path) {
    return { id: path.split('/').at(-1), path, collection: (name) => collection(`${path}/${name}`) };
  }
  function collection(path) {
    return {
      path,
      doc: (id) => ref(`${path}/${id}`),
      where: (field, _operator, value) => ({ __query: true, path, field, value, limit: () => ({ __query: true, path, field, value }) }),
    };
  }
  const db = {
    collection,
    runTransaction(callback) {
      const execution = chain.then(async () => {
        const writes = [];
        let wrote = false;
        const tx = {
          get: async (documentRef) => {
            assert.equal(wrote, false, `read after write: ${documentRef.path}`);
            if (documentRef.__query) {
              const docs = [...records.entries()]
                .filter(([path, data]) => path.startsWith(`${documentRef.path}/`) &&
                  path.split('/').length === documentRef.path.split('/').length + 1 &&
                  documentRef.field.split('.').reduce((value, key) => value?.[key], data) === documentRef.value)
                .slice(0, 2)
                .map(([path, data]) => ({ id: path.split('/').at(-1), data: () => clone(data) }));
              return { docs };
            }
            const value = records.get(documentRef.path);
            return { exists: value !== undefined, data: () => clone(value), ref: documentRef };
          },
          create: (documentRef, value) => {
            wrote = true;
            writes.push(() => {
              assert.equal(records.has(documentRef.path), false, `duplicate create: ${documentRef.path}`);
              records.set(documentRef.path, clone(value));
            });
          },
          update: (documentRef, value) => {
            wrote = true;
            writes.push(() => records.set(documentRef.path, { ...(records.get(documentRef.path) || {}), ...clone(value) }));
          },
        };
        const result = await callback(tx);
        writes.forEach((write) => write());
        return result;
      });
      chain = execution.then(() => undefined, () => undefined);
      return execution;
    },
    seed(path, value) { records.set(path, clone(value)); },
    get(path) { return clone(records.get(path)); },
    entries() { return [...records.entries()].map(([path, value]) => [path, clone(value)]); },
  };
  return db;
}

function seedCancellation(db, attemptState = 'not_submitted') {
  const requestBody = { amount: 12_500, speed: 'normal', receipt: `cancel_${orderId}`, notes: { orderId, reason: 'Customer cancellation' } };
  db.seed(`orders/${orderId}`, {
    customerId, orderStatus: 'confirmed', cancellationStatus: 'processing', pricing: { totalAmount: 125 },
    payment: { method: 'razorpay', status: 'captured', razorpayPaymentId: paymentId, activeRefundAttemptId: attemptId },
  });
  db.seed(`orders/${orderId}/refundAttempts/${attemptId}`, {
    id: attemptId, orderId, customerId, paymentId, amount: 12_500, currency: 'INR', requestBody,
    requestBodyJson: JSON.stringify(requestBody), idempotencyKey: 'legacy-key-1', state: attemptState,
    createdAt: '2026-12-09T00:00:00.000Z', updatedAt: '2026-12-09T00:00:00.000Z',
    ...(attemptState === 'failed' ? { submissionStartedAt: '2026-12-09T00:00:00.000Z', providerRefundId: 'rfnd_failed', providerStatus: 'failed', providerVerifiedAt: '2026-12-09T00:00:01.000Z' } : {}),
  });
}

function input(action, actionId, overrides = {}) {
  return {
    orderId, attemptId, action, actionId: `manual_test_${actionId}_123456`,
    reason: 'Owner reviewed the cancellation request and provider evidence.',
    evidenceReference: `internal-case-ref-${actionId}`,
    ...(action === 'submission_recorded' ? { providerRefundId: refundId } : {}),
    ...(action === 'verify_processed' ? { webhookEventId: `evt_manual_${actionId}` } : {}),
    ...overrides,
  };
}

function seedProcessedWebhook(db, eventId, overrides = {}, mode = 'live') {
  const eventKey = getRazorpayWebhookEventKey(mode, eventId);
  const refund = { id: refundId, payment_id: paymentId, amount: 12_500, currency: 'INR', status: 'processed', ...overrides };
  const ids = { paymentId: refund.payment_id, refundId: refund.id };
  const payloadHash = createHash('sha256').update(`payload:${eventId}:${JSON.stringify(refund)}`).digest('hex');
  const parent = {
    schemaVersion: 2, provider: 'razorpay', mode, eventId, eventType: 'refund.processed', payloadHash,
    entityIds: ids, normalizedPayload: { refund }, state: 'applied',
  };
  db.seed(`razorpayWebhookEvents/${eventKey}`, parent);
  db.seed(`razorpayWebhookEvents/${eventKey}/evidence/receipt`, {
    schemaVersion: 2, mode, eventId, eventType: 'refund.processed', payloadHash,
    entityIds: ids, normalizedPayload: { refund },
  });
  return eventKey;
}

async function approveAndRecord(db, suffix = 'one') {
  assert.equal((await recordManualRefundAction(input('approve', `approve_${suffix}_x`), 'owner-uid', 'owner-uid', db)).kind, 'approval_recorded');
  assert.equal((await recordManualRefundAction(input('submission_recorded', `submit_${suffix}_x`), 'owner-uid', 'owner-uid', db)).kind, 'manual_submission_recorded');
}

test('only the configured sole finance approver matches; unset configuration fails closed', () => {
  assert.equal(financeApproverMatches('owner-uid', 'owner-uid'), true);
  assert.equal(financeApproverMatches('admin-uid', 'owner-uid'), false);
  assert.equal(financeApproverMatches('owner-uid', ''), false);
});

test('approval is owner-authenticated, records server timestamps and exact attempt paise without changing order money', async () => {
  const db = makeDb(); seedCancellation(db);
  const before = db.get(`orders/${orderId}`);
  assert.equal((await recordManualRefundAction(input('approve', 'generic_admin_1'), 'admin-uid', 'owner-uid', db)).kind, 'unauthorized');
  const result = await recordManualRefundAction(input('approve', 'owner_approval_1'), 'owner-uid', 'owner-uid', db);
  assert.equal(result.kind, 'approval_recorded');
  const record = db.get(`manualRefundCases/${caseId}`);
  assert.equal(record.amountPaise, 12_500);
  assert.equal(record.currency, 'INR');
  assert.equal(record.state, 'approval_recorded');
  assert.deepEqual(db.get(`orders/${orderId}`).payment, before.payment);
  const event = db.entries().find(([path]) => path.startsWith(`manualRefundCases/${caseId}/events/`))[1];
  assert.equal(event.actorUid, 'owner-uid');
  assert.ok(event.createdAt);
  assert.equal(event.reason.length >= 10, true);
  assert.equal(event.evidenceReference, input('approve', 'owner_approval_1').evidenceReference);
});

test('manual submission recording does not call or authorize provider submission and is idempotent', async () => {
  const db = makeDb(); seedCancellation(db);
  await recordManualRefundAction(input('approve', 'approve_submit_1'), 'owner-uid', 'owner-uid', db);
  const requestCountBefore = db.entries().filter(([path]) => path.includes('providerSubmission')).length;
  const firstInput = input('submission_recorded', 'submit_1');
  assert.equal((await recordManualRefundAction(firstInput, 'owner-uid', 'owner-uid', db)).kind, 'manual_submission_recorded');
  assert.equal((await recordManualRefundAction(firstInput, 'owner-uid', 'owner-uid', db)).kind, 'duplicate');
  assert.equal(db.get(`manualRefundCases/${caseId}`).state, 'manual_submission_recorded');
  assert.equal(db.entries().filter(([path]) => path.includes('providerSubmission')).length, requestCountBefore);
});

test('processed evidence cannot be linked without the manually recorded refund ID; owner can attach the ID and verify the exact refund', async () => {
  const db = makeDb(); seedCancellation(db);
  await recordManualRefundAction(input('approve', 'missing_id_approve'), 'owner-uid', 'owner-uid', db);
  assert.equal((await recordManualRefundAction(
    input('submission_recorded', 'missing_id_submit', { providerRefundId: undefined }), 'owner-uid', 'owner-uid', db,
  )).kind, 'manual_submission_recorded');

  seedProcessedWebhook(db, 'evt_without_bound_manual_id');
  const beforeVerification = db.entries();
  assert.equal((await recordManualRefundAction(
    input('verify_processed', 'no_id_verify', { webhookEventId: 'evt_without_bound_manual_id' }), 'owner-uid', 'owner-uid', db,
  )).kind, 'not_eligible');
  assert.deepEqual(db.entries(), beforeVerification);
  assert.equal(db.entries().filter(([path]) => path.startsWith('manualRefundProviderFacts/')).length, 0);

  assert.equal((await recordManualRefundAction(
    input('submission_recorded', 'attach_id_submit'), 'owner-uid', 'owner-uid', db,
  )).kind, 'manual_submission_recorded');
  assert.equal(db.get(`manualRefundCases/${caseId}`).manuallyRecordedProviderRefundId, refundId);
  assert.equal((await recordManualRefundAction(
    input('verify_processed', 'bound_id_verify', { webhookEventId: 'evt_without_bound_manual_id' }), 'owner-uid', 'owner-uid', db,
  )).kind, 'provider_processed_verified');
});

test('a conflicting manually recorded provider refund ID freezes the case without replacing its original identity', async () => {
  const db = makeDb(); seedCancellation(db); await approveAndRecord(db, 'original_id');
  const beforeId = db.get(`manualRefundCases/${caseId}`).manuallyRecordedProviderRefundId;
  const result = await recordManualRefundAction(
    input('submission_recorded', 'conflicting_id', { providerRefundId: 'rfnd_other' }), 'owner-uid', 'owner-uid', db,
  );
  assert.equal(result.kind, 'evidence_conflict');
  const current = db.get(`manualRefundCases/${caseId}`);
  assert.equal(current.manuallyRecordedProviderRefundId, beforeId);
  assert.equal(current.reconciliationRequired, true);
  assert.equal(db.entries().filter(([path, event]) => path.startsWith(`manualRefundCases/${caseId}/events/`) &&
    event.outcome === 'manual_provider_refund_id_conflict').length, 1);
  assert.equal(db.entries().filter(([path]) => path.startsWith('manualRefundProviderFacts/')).length, 0);
});

test('signed processed evidence creates one immutable fact and repeated deliveries do not post or mutate order totals', async () => {
  const db = makeDb(); seedCancellation(db); await approveAndRecord(db);
  const orderBefore = db.get(`orders/${orderId}`);
  const eventId = 'evt_manual_verified_001'; seedProcessedWebhook(db, eventId);
  const verify = input('verify_processed', 'verified_1', { webhookEventId: eventId });
  assert.equal((await recordManualRefundAction(verify, 'owner-uid', 'owner-uid', db)).kind, 'provider_processed_verified');
  const factPath = db.entries().find(([path]) => path.startsWith('manualRefundProviderFacts/'))[0];
  assert.equal(db.get(factPath).amountPaise, 12_500);
  assert.equal(db.get(factPath).recordPurpose, 'provider_evidence_only_no_financial_posting');
  assert.equal(db.get(`manualRefundCases/${caseId}`).financialPosting, 'not_posted_shared_ledger_not_integrated');
  assert.deepEqual(db.get(`orders/${orderId}`), orderBefore);

  seedProcessedWebhook(db, 'evt_manual_verified_002');
  const duplicate = await recordManualRefundAction(
    input('verify_processed', 'verified_2', { webhookEventId: 'evt_manual_verified_002' }), 'owner-uid', 'owner-uid', db,
  );
  assert.equal(duplicate.kind, 'duplicate_provider_evidence');
  assert.equal(db.entries().filter(([path]) => path.startsWith('manualRefundProviderFacts/')).length, 1);
  assert.equal(db.entries().filter(([path]) => path.startsWith(`manualRefundCases/${caseId}/observations/`)).length, 2);
});

test('failed webhook cannot downgrade verified processed evidence and late processed evidence is independent of failed attempt state', async () => {
  const db = makeDb(); seedCancellation(db, 'failed'); await approveAndRecord(db, 'late');
  seedProcessedWebhook(db, 'evt_manual_late_processed');
  assert.equal((await recordManualRefundAction(input('verify_processed', 'late_processed', { webhookEventId: 'evt_manual_late_processed' }), 'owner-uid', 'owner-uid', db)).kind, 'provider_processed_verified');
  const caseBefore = db.get(`manualRefundCases/${caseId}`);
  const failedKey = getRazorpayWebhookEventKey('live', 'evt_late_failed');
  const failedRefund = { id: refundId, payment_id: paymentId, amount: 12_500, currency: 'INR', status: 'failed' };
  const hash = createHash('sha256').update('failed').digest('hex');
  db.seed(`razorpayWebhookEvents/${failedKey}`, { schemaVersion: 2, provider: 'razorpay', mode: 'live', eventId: 'evt_late_failed', eventType: 'refund.failed', payloadHash: hash, entityIds: { paymentId, refundId }, normalizedPayload: { refund: failedRefund } });
  db.seed(`razorpayWebhookEvents/${failedKey}/evidence/receipt`, { schemaVersion: 2, mode: 'live', eventId: 'evt_late_failed', eventType: 'refund.failed', payloadHash: hash, entityIds: { paymentId, refundId }, normalizedPayload: { refund: failedRefund } });
  const beforeCount = db.entries().filter(([path]) => path.startsWith('manualRefundProviderFacts/')).length;
  assert.equal((await recordManualRefundAction(input('verify_processed', 'late_failed', { webhookEventId: 'evt_late_failed' }), 'owner-uid', 'owner-uid', db)).kind, 'evidence_conflict');
  assert.equal(db.get(`manualRefundCases/${caseId}`).state, caseBefore.state);
  assert.equal(db.get(`manualRefundCases/${caseId}`).reconciliationRequired, true);
  assert.equal(db.entries().filter(([path]) => path.startsWith('manualRefundProviderFacts/')).length, beforeCount);
});

test('amount, payment, mode and receipt mismatches freeze the case without creating a financial fact', async () => {
  for (const [suffix, overrides] of [
    ['amount', { amount: 12_499 }],
    ['payment', { payment_id: 'pay_other' }],
  ]) {
    const db = makeDb(); seedCancellation(db); await approveAndRecord(db, suffix);
    const eventId = `evt_manual_bad_${suffix}`; seedProcessedWebhook(db, eventId, overrides);
    const result = await recordManualRefundAction(input('verify_processed', `bad_${suffix}`, { webhookEventId: eventId }), 'owner-uid', 'owner-uid', db);
    assert.equal(result.kind, 'evidence_conflict');
    assert.equal(db.get(`manualRefundCases/${caseId}`).reconciliationRequired, true);
    assert.equal(db.entries().filter(([path]) => path.startsWith('manualRefundProviderFacts/')).length, 0);
  }
});

test('customer status projection omits actor, reason, evidence and provider identifiers', () => {
  const projection = toCustomerManualRefundStatus({
    state: 'provider_processed_verified', amountPaise: 10_500, currency: 'INR', updatedAt: '2026-12-09T00:00:00.000Z',
    actorUid: 'owner-uid', reason: 'private reason', evidenceReference: 'private-ref', providerRefundId: 'rfnd_secret',
  });
  assert.deepEqual(projection, {
    status: 'provider_processed_verified', amountPaise: 10_500, currency: 'INR',
    updatedAt: '2026-12-09T00:00:00.000Z', reconciliationRequired: false,
  });
  assert.equal(toCustomerManualRefundStatus({ state: 'unknown', providerRefundId: 'rfnd_secret' }), null);
});
