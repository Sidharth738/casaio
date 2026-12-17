import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const {
  listCustomerNotificationEmailOutbox, notifyManualShipmentRecorded, notifyPersistedRazorpayEvent, notifyReturnDecision, notifyReturnRequest,
  notifyShiprocketTrackingEvent, notifyVerifiedManualRefundCase, recordCustomerLifecycleNotification,
} = await import('@/lib/notifications/customer-lifecycle');
Module._resolveFilename = originalResolveFilename;

afterEach(() => {
  mock.restoreAll();
  delete process.env.CONTACT_EMAIL_USER;
  delete process.env.CONTACT_EMAIL_APP_PASSWORD;
});

function makeDb(seed = {}) {
  const records = new Map(Object.entries(seed));
  function getField(value, field) { return field.split('.').reduce((current, key) => current?.[key], value); }
  function ref(path) {
    return { id: path.split('/').at(-1), path, collection: (name) => collection(`${path}/${name}`),
      async get() { const value = records.get(path); return { exists: value !== undefined, id: path.split('/').at(-1), data: () => value }; } };
  }
  function collection(path) {
    return {
      doc: (id) => ref(`${path}/${id}`),
      orderBy: () => ({ limit: (max) => ({ async get() {
        const docs = [...records.entries()].filter(([recordPath]) => recordPath.startsWith(`${path}/`) &&
          recordPath.split('/').length === path.split('/').length + 1)
          .slice(0, max).map(([recordPath, value]) => ({ id: recordPath.split('/').at(-1), ref: ref(recordPath), data: () => value }));
        return { docs };
      } }) }),
      where: (field, _operator, expected) => ({ limit: (max) => ({ async get() {
        const docs = [...records.entries()].filter(([recordPath, value]) => recordPath.startsWith(`${path}/`) &&
          recordPath.split('/').length === path.split('/').length + 1 && getField(value, field) === expected)
          .slice(0, max).map(([recordPath, value]) => ({ id: recordPath.split('/').at(-1), data: () => value, ref: ref(recordPath) }));
        return { docs, size: docs.length };
      } }) }),
    };
  }
  return {
    collection,
    async runTransaction(callback) {
      const writes = [];
      const tx = {
        async get(target) { const value = records.get(target.path); return { exists: value !== undefined, data: () => value }; },
        create(target, value) { writes.push(() => { if (records.has(target.path)) throw new Error('already exists'); records.set(target.path, structuredClone(value)); }); },
        update(target, value) { writes.push(() => { if (!records.has(target.path)) throw new Error('missing record'); records.set(target.path, { ...records.get(target.path), ...structuredClone(value) }); }); },
      };
      const result = await callback(tx); writes.forEach((write) => write()); return result;
    },
    get(path) { return records.get(path); },
    entries() { return [...records.entries()]; },
  };
}

const event = {
  sourceId: 'payment-captured:order-1:pay-1', type: 'payment', title: 'Payment confirmed',
  message: 'Razorpay confirmed payment for order #CS-1.', link: '/account/orders/order-1',
  userId: 'customer-1', orderId: 'order-1', email: 'customer@example.test',
};

test('event identity makes the in-app item and email outbox idempotent', async () => {
  process.env.CONTACT_EMAIL_USER = 'stub@example.test';
  process.env.CONTACT_EMAIL_APP_PASSWORD = 'stub-only';
  const db = makeDb();
  let sends = 0;
  const sendEmail = async () => { sends += 1; return true; };
  const first = await recordCustomerLifecycleNotification(event, { db, sendEmail });
  const second = await recordCustomerLifecycleNotification(event, { db, sendEmail });
  assert.equal(first.kind, 'created');
  assert.equal(second.kind, 'duplicate');
  assert.equal(sends, 1);
  assert.equal(db.entries().filter(([path]) => path.startsWith('notifications/')).length, 1);
  assert.equal(db.entries().filter(([path]) => path.startsWith('notificationEmailOutbox/')).length, 1);
  assert.equal(db.get(`notifications/${first.notificationId}`).read, false);
  assert.equal(db.get(`notificationEmailOutbox/${first.notificationId}`).state, 'sent');
  assert.equal(db.get(`notificationEmailOutbox/${first.notificationId}`).to, null);
});

test('email failure keeps the in-app notification and an ambiguous SMTP outcome is not resent', async () => {
  process.env.CONTACT_EMAIL_USER = 'stub@example.test';
  process.env.CONTACT_EMAIL_APP_PASSWORD = 'stub-only';
  const db = makeDb();
  let sends = 0;
  const sendEmail = async () => { sends += 1; throw new Error('connection lost after message submission'); };
  const first = await recordCustomerLifecycleNotification(event, { db, sendEmail });
  const replay = await recordCustomerLifecycleNotification(event, { db, sendEmail });
  assert.equal(first.emailState, 'delivery_unknown');
  assert.equal(replay.kind, 'duplicate');
  assert.equal(sends, 1);
  assert.equal(db.get(`notifications/${first.notificationId}`).message, event.message);
  assert.equal(db.get(`notificationEmailOutbox/${first.notificationId}`).state, 'delivery_unknown');
});

test('a definitive rejected email can be safely retried without duplicating the in-app item', async () => {
  process.env.CONTACT_EMAIL_USER = 'stub@example.test';
  process.env.CONTACT_EMAIL_APP_PASSWORD = 'stub-only';
  const db = makeDb();
  let sends = 0;
  const sendEmail = async () => ++sends > 1;
  const first = await recordCustomerLifecycleNotification(event, { db, sendEmail });
  const retry = await recordCustomerLifecycleNotification(event, { db, sendEmail });
  assert.equal(first.emailState, 'retryable_failure');
  assert.equal(retry.emailState, 'sent');
  assert.equal(sends, 2);
  assert.equal(db.entries().filter(([path]) => path.startsWith('notifications/')).length, 1);
});

test('an unconfigured email account preserves in-app delivery and queues no network attempt', async () => {
  const db = makeDb();
  let sends = 0;
  const result = await recordCustomerLifecycleNotification(event, { db, sendEmail: async () => { sends += 1; return true; } });
  assert.equal(result.kind, 'created');
  assert.equal(result.emailState, 'not_configured');
  assert.equal(sends, 0);
  assert.equal(db.get(`notifications/${result.notificationId}`).userId, event.userId);
});

test('only applied or duplicate persisted payment captures produce customer notifications', async () => {
  const db = makeDb({
    'razorpayWebhookEvents/event-applied': {
      schemaVersion: 2, state: 'applied', eventType: 'payment.captured',
      entityIds: { paymentId: 'pay-1' },
      normalizedPayload: { payment: { id: 'pay-1', order_id: 'rp-order-1', status: 'captured', amount: 1000, currency: 'INR' } },
    },
    'razorpayWebhookEvents/event-conflict': {
      schemaVersion: 2, state: 'conflicting', eventType: 'payment.captured',
      entityIds: { paymentId: 'pay-2' },
      normalizedPayload: { payment: { id: 'pay-2', order_id: 'rp-order-2', status: 'captured', amount: 1000, currency: 'INR' } },
    },
    'orders/order-1': {
      orderNumber: 'CS-1', customerId: 'customer-1', payment: {
        method: 'razorpay', status: 'captured', razorpayOrderId: 'rp-order-1', razorpayPaymentId: 'pay-1',
      }, pricing: { totalAmount: 10 }, customerDetails: { email: 'customer@example.test' },
    },
  });
  assert.equal((await notifyPersistedRazorpayEvent('event-applied', db)).kind, 'created');
  assert.equal((await notifyPersistedRazorpayEvent('event-conflict', db)).kind, 'blocked');
  assert.equal(db.entries().filter(([path]) => path.startsWith('notifications/')).length, 1);
});

test('duplicate event identity with mismatched persisted notification or outbox is a conflict', async () => {
  const db = makeDb({
    'notifications/PLACEHOLDER': { userId: 'other-user', orderId: 'order-1', sourceEventId: 'wrong', type: 'payment' },
  });
  const result = await recordCustomerLifecycleNotification(event, { db, attemptEmail: false });
  assert.equal(result.kind, 'created');
  const id = result.notificationId;
  db.get(`notifications/${id}`).userId = 'other-user';
  const conflicting = await recordCustomerLifecycleNotification(event, { db, attemptEmail: false });
  assert.equal(conflicting.kind, 'conflict');
});

test('return request replay preserves the original request message after later decisions', async () => {
  const db = makeDb({
    'returnRequests/return-1': {
      orderId: 'order-1', customerId: 'customer-1', state: 'approved', stateVersion: 2,
    },
    'returnRequests/return-1/events/v1': {
      actorRole: 'customer', nextVersion: 1, nextState: 'evidence_review',
    },
    'orders/order-1': { customerId: 'customer-1' },
  });
  const result = await notifyReturnRequest('return-1', db);
  assert.equal(result.kind, 'created');
  const notification = db.get(`notifications/${result.notificationId}`);
  assert.equal(notification.title, 'Return request received');
  assert.match(notification.message, /manually verifying delivery information/);
  assert.doesNotMatch(notification.message, /approved|refund has been issued/i);
});

test('manual refund notice requires matching immutable provider fact and order payment', async () => {
  const db = makeDb({
    'razorpayWebhookEvents/webhook-1': {
      schemaVersion: 2, state: 'applied', mode: 'live', eventType: 'refund.processed',
      entityIds: { refundId: 'rfnd-1', paymentId: 'pay-1' },
      normalizedPayload: { refund: { id: 'rfnd-1', payment_id: 'pay-1', status: 'processed', amount: 500, currency: 'INR' } },
    },
    'manualRefundCases/case-1': {
      state: 'provider_processed_verified', reconciliationRequired: false, orderId: 'order-1',
      paymentId: 'pay-1', providerRefundId: 'rfnd-1', verifiedProviderFactId: 'fact-1',
      amountPaise: 500, currency: 'INR',
    },
    'manualRefundProviderFacts/fact-1': {
      recordPurpose: 'provider_evidence_only_no_financial_posting', provider: 'razorpay', mode: 'live',
      refundId: 'rfnd-1', paymentId: 'pay-1', orderId: 'order-1', amountPaise: 500, currency: 'INR',
    },
    'orders/order-1': { customerId: 'customer-1', payment: {
      method: 'razorpay', status: 'refunded', razorpayPaymentId: 'pay-1', razorpayRefundId: 'rfnd-1', refundedAmountPaise: 500,
    } },
  });
  const webhookResult = await notifyPersistedRazorpayEvent('webhook-1', db);
  assert.equal(webhookResult.kind, 'created');
  const result = await notifyVerifiedManualRefundCase('case-1', db);
  assert.equal(result.kind, 'duplicate');
  assert.equal(db.get(`notifications/${webhookResult.notificationId}`).type, 'refund');
  db.get('manualRefundProviderFacts/fact-1').amountPaise = 501;
  const mismatch = await notifyVerifiedManualRefundCase('case-1', db);
  assert.equal(mismatch.kind, 'blocked');
  assert.equal(db.entries().filter(([path]) => path.startsWith('notifications/')).length, 1);
});

test('manual shipment notice requires matching persisted history, booking and tracking details', async () => {
  const db = makeDb({
    'shipments/shipment-1': {
      orderId: 'order-1', manualOperations: true, statusSource: 'manual_admin', status: 'awb_assigned',
      awbNumber: 'AWB123456', courierName: 'Carrier', bookedAt: '2026-12-09T00:00:00Z', reconciliationRequired: false,
    },
    'shipments/shipment-1/history/h1': {
      action: 'manual_shipment_updated', newState: {
        status: 'awb_assigned', awbNumber: 'AWB123456', courierName: 'Carrier', bookedAt: '2026-12-09T00:00:00Z',
      },
    },
    'orders/order-1': { customerId: 'customer-1' },
  });
  const result = await notifyManualShipmentRecorded('shipment-1', 'h1', db);
  assert.equal(result.kind, 'created');
  db.get('shipments/shipment-1/history/h1').newState.awbNumber = 'OTHER123';
  assert.equal((await notifyManualShipmentRecorded('shipment-1', 'h1', db)).kind, 'blocked');
});

test('late Shiprocket event cannot notify using a newer shipment projection', async () => {
  const db = makeDb({
    'shipments/shipment-1': {
      orderId: 'order-1', statusSource: 'shiprocket', status: 'delivered', reconciliationRequired: false,
      latestProviderEventAt: 't2', latestProviderStatusId: 7,
    },
    'shipments/shipment-1/events/old': {
      appliedToShipment: true, receivedAt: 't1', shipmentStatusId: 6,
    },
    'shipments/shipment-1/events/current': {
      appliedToShipment: true, receivedAt: 't2', shipmentStatusId: 7,
    },
    'orders/order-1': { customerId: 'customer-1' },
  });
  assert.equal((await notifyShiprocketTrackingEvent('shipment-1', 'old', db)).kind, 'blocked');
  assert.equal((await notifyShiprocketTrackingEvent('shipment-1', 'current', db)).kind, 'created');
  assert.equal(db.entries().filter(([path]) => path.startsWith('notifications/')).length, 1);
});

test('return decision notification uses the matching persisted decision and does not promise a refund', async () => {
  const db = makeDb({
    'returnRequests/return-1': { orderId: 'order-1', state: 'approved', stateVersion: 2 },
    'returnRequests/return-1/events/v2': { nextVersion: 2, nextState: 'approved' },
    'orders/order-1': { customerId: 'customer-1' },
  });
  const result = await notifyReturnDecision('return-1', 2, db);
  assert.equal(result.kind, 'created');
  assert.match(db.get(`notifications/${result.notificationId}`).message, /does not mean a refund has been issued/);
  assert.equal((await notifyReturnDecision('return-1', 1, db)).kind, 'missing');
});

test('expired email send claims become delivery-unknown without resend and scrub address/body', async () => {
  const id = 'f'.repeat(64);
  const db = makeDb({
    [`notificationEmailOutbox/${id}`]: {
      state: 'sending', claimId: 'old-claim', claimExpiresAt: Date.now() - 1, attemptCount: 1,
      to: 'customer@example.test', subject: 'Sensitive subject', message: 'Sensitive body', path: '/account/orders/o1',
      createdAt: new Date().toISOString(),
    },
  });
  const records = await listCustomerNotificationEmailOutbox(db);
  assert.equal(records.length, 1);
  assert.equal(records[0].state, 'delivery_unknown');
  const stored = db.get(`notificationEmailOutbox/${id}`);
  assert.equal(stored.to, null);
  assert.equal(stored.message, null);
  assert.equal(stored.claimId, null);
});
