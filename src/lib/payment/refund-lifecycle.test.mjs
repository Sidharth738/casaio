import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import Module from 'node:module';
import { resolve } from 'node:path';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { currentPolicyAcceptanceCollection } from '../firebase/policy-acceptance-test-fixture.mjs';

const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;
let providerStatus = 'pending';
let beforeRefundResponse;
let providerRefunds = [];
let providerPostRequests = [];
let providerAmountRefunded = 0;
let providerPaymentAmount = 12_500;
class FakeRazorpay {
  constructor() {
    this.api = { rq: {
      defaults: {},
      post: async (path, body, options) => {
        providerPostRequests.push({ path, body, options });
        if (beforeRefundResponse) await beforeRefundResponse();
        const refund = { id: refundId, payment_id: paymentId, amount: 12_500, currency: 'INR', status: providerStatus, receipt: `cancel_${orderId}` };
        providerRefunds.push(refund);
        return { data: refund };
      },
    } };
    this.payments = {
      fetch: async (id) => ({ id, status: 'captured', amount: providerPaymentAmount, amount_refunded: providerAmountRefunded, currency: 'INR' }),
      fetchMultipleRefund: async () => ({ items: providerRefunds }),
    };
  }
}
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
Module._load = function (request, ...args) {
  if (request === 'razorpay') return FakeRazorpay;
  return originalLoad.call(this, request, ...args);
};
const { POST: paymentWebhook } = await import('@/app/api/payment/webhook/route');
const { processInboxEvent, recoverWebhookBatch, WebhookRecoveryBatchInterrupted } = await import('@/lib/payment/razorpay-webhook-processing');
const { persistRazorpayWebhookInboxEvent } = await import('@/lib/payment/razorpay-webhook-inbox');
const { POST: recoverRoute } = await import('@/app/api/admin/refund-webhook-review/recover/route');
const { GET: inboxReviewGet, POST: inboxReviewPost } = await import('@/app/api/admin/webhook-inbox/route');
const { POST: cancelOrder } = await import('@/app/api/orders/[orderId]/cancel/route');
const { POST: updateFulfillment } = await import('@/app/api/seller/orders/[orderId]/fulfillment/route');
Module._resolveFilename = originalResolveFilename;
Module._load = originalLoad;

const orderId = 'order-refund-local';
const userId = 'customer-refund-local';
const paymentId = 'pay_refund_local';
const razorpayOrderId = 'order_refund_local';
const refundId = 'rfnd_refund_local';
const keySecret = 'fake-local-key-secret';
const webhookSecret = 'fake-local-webhook-secret';
let records;
let operations;
let queue;
let authenticatedUserId = userId;

function initialOrder(overrides = {}) {
  return {
    customerId: userId,
    orderStatus: 'confirmed',
    cancellationStatus: 'none',
    statusTimeline: [],
    items: [{ productId: 'product-local', quantity: 1, sellerId: 'seller-alpha', fulfillmentStatus: 'pending' }],
    pricing: { totalAmount: 125 },
    payment: {
      method: 'razorpay', status: 'captured', razorpayOrderId,
      razorpayPaymentId: paymentId,
    },
    ...overrides,
  };
}

function snapshot(data, documentRef) {
  return { exists: data !== undefined, ref: documentRef, data: () => data && structuredClone(data) };
}

function ref(path) {
  const document = {
    id: path.split('/').at(-1),
    path,
    data: () => records.has(path) ? structuredClone(records.get(path)) : undefined,
    get: async () => snapshot(records.get(path), document),
    collection: (name) => collection(`${path}/${name}`),
    update: async (changes) => applyUpdate(path, changes),
  };
  document.ref = document;
  return document;
}

function collection(path) {
  if (path === 'razorpayWebhookEvents') {
    return {
      doc: (id) => ref(path + '/' + id),
      orderBy: () => {
        let cursor;
        let max = 25;
        const query = {
          startAfter: (value) => { cursor = value; return query; },
          limit: (limit) => { max = limit; return query; },
          get: async () => {
            const docs = [...records.entries()]
              .filter(([entryPath]) => entryPath.startsWith(path + '/') && entryPath.split('/').length === 2)
              .map(([entryPath, data]) => ({ id: entryPath.split('/').at(-1), data: () => structuredClone(data) }))
              .sort((a, b) => a.id.localeCompare(b.id))
              .filter((row) => cursor === undefined || row.id > cursor);
            return { docs: docs.slice(0, max) };
          },
        };
        return query;
      },
      where: (field, operator, value) => {
        const filters = [[field, operator, value]];
        let sortField;
        let max = 25;
        const query = {
          where: (nextField, nextOperator, nextValue) => { filters.push([nextField, nextOperator, nextValue]); return query; },
          orderBy: (nextField) => { sortField = nextField; return query; },
          limit: (limit) => { max = limit; return query; },
          get: async () => {
            let docs = [...records.entries()]
              .filter(([key]) => key.startsWith(path + '/') && key.split('/').length === 2)
              .filter(([, row]) => filters.every(([filterField, op, expected]) => {
                const actual = row[filterField];
                if (op === '==') return actual === expected;
                if (op === '>=') return actual instanceof Date && actual >= expected;
                if (op === '<=') return actual instanceof Date && actual <= expected;
                return false;
              }));
            if (sortField) docs.sort((a, b) => a[1][sortField] - b[1][sortField]);
            return { docs: docs.slice(0, max).map(([key]) => ref(key)) };
          },
        };
        return query;
      },
    };
  }
  return {
    path,
    doc: (id) => ref(`${path}/${id || `attempt-${Math.random().toString(36).slice(2)}`}`),
    limit: (limit) => ({ get: async () => {
      const docs = [...records.entries()]
        .filter(([entryPath]) => entryPath.startsWith(`${path}/`) && entryPath.slice(path.length + 1).split('/').length === 1)
        .slice(0, limit).map(([entryPath]) => ({ id: entryPath.split('/').at(-1), ref: ref(entryPath), exists: true, data: () => structuredClone(records.get(entryPath)) }));
      return { docs, size: docs.length };
    } }),
    orderBy: (field) => {
      let cursor;
      let max = 25;
      const query = {
        limit: (limit) => { max = limit; return query; },
        startAfter: (value) => { cursor = value; return query; },
        get: async () => {
          const docs = [...records.entries()]
            .filter(([entryPath]) => entryPath.startsWith(`${path}/`) && entryPath.slice(path.length + 1).split('/').length === 1)
            .map(([entryPath, data]) => ({ id: entryPath.split('/').at(-1), ref: ref(entryPath), exists: true, data: () => structuredClone(data), value: data?.[field] }))
            .sort((a, b) => String(a.value).localeCompare(String(b.value)))
            .filter((row) => cursor === undefined || String(row.value) > String(cursor));
          return { docs: docs.slice(0, max).map((row) => { delete row.value; return row; }) };
        },
      };
      return query;
    },
    get: async () => ({
      empty: ![...records.keys()].some((entryPath) => entryPath.startsWith(`${path}/`)),
      docs: [...records.entries()].filter(([entryPath]) => entryPath.startsWith(`${path}/`))
        .map(([entryPath, value]) => ({ id: entryPath.split('/').at(-1), ref: ref(entryPath), exists: true, data: () => structuredClone(value) })),
    }),
    where: (field, _op, value) => ({
      __queryType: path === 'shipments' ? 'shipments' : 'generic',
      path: `${path}?${field}=${value}`,
      field,
      value,
      limit: () => ({ get: async () => {
        const matched = [...records.entries()].find(([entryPath, order]) => entryPath === 'orders/' + orderId &&
          (field === 'payment.razorpayPaymentId'
            ? order?.payment?.razorpayPaymentId === value
            : order?.payment?.razorpayOrderId === value));
        return matched
          ? { empty: false, docs: [{ id: orderId, ref: ref(matched[0]), data: () => structuredClone(matched[1]) }] }
          : { empty: true, docs: [] };
      } }),
      get: async () => ({ docs: [...records.entries()]
        .filter(([entryPath, data]) => path === 'shipments' && entryPath.startsWith('shipments/') && data?.orderId === value)
        .map(([entryPath, data]) => ({ id: entryPath.split('/').at(-1), ref: ref(entryPath), data: () => structuredClone(data) })) }),
    }),
  };
}

function applyUpdate(path, changes) {
  const value = structuredClone(records.get(path) || {});
  for (const [key, entry] of Object.entries(changes)) {
    const parts = key.split('.');
    let target = value;
    for (const part of parts.slice(0, -1)) target = target[part] ??= {};
    target[parts.at(-1)] = entry;
  }
  records.set(path, value);
}

function createHarness(order = initialOrder(), products = { 'product-local': { stock: 4, salesCount: 1 } }) {
  records = new Map([
    [`orders/${orderId}`, structuredClone(order)],
    [`checkoutRequests/_active_razorpay_${userId}`, { orderId }],
    [`checkoutRequests/_checkout_coord_${userId}`, { orderId }],
    [`users/${userId}`, { role: 'customer', status: 'active' }],
    ['users/another-customer', { role: 'customer', status: 'active' }],
    ['users/seller-alpha', { role: 'seller', status: 'active' }],
    ['sellers/seller-alpha', { status: 'approved', storeName: 'Alpha Store' }],
  ]);
  for (const [productId, product] of Object.entries(products)) {
    records.set(`products/${productId}`, structuredClone(product));
  }
  operations = [];
  queue = Promise.resolve();
  mock.method(adminAuth, 'verifySessionCookie', async (cookie) => ({
    uid: cookie === 'seller-session' ? 'seller-alpha' : authenticatedUserId,
    email: 'customer@example.invalid',
  }));
  mock.method(adminDb, 'collection', (path) => path === 'policyAcceptances'
    ? currentPolicyAcceptanceCollection()
    : collection(path));
  mock.method(adminDb, 'runTransaction', (callback) => {
    // The fake serializes callbacks to model committed transaction ordering.
    // It does not emulate Firestore's optimistic conflict detection/retries.
    const execution = queue.then(async () => {
      let writeStarted = false;
      const writes = [];
      const tx = {
        get: async (documentRef) => {
          assert.equal(writeStarted, false, `read ${documentRef.path} after first write`);
          operations.push(`get:${documentRef.path}`);
          if (documentRef.__queryType === 'shipments') {
            return { docs: [...records.entries()]
              .filter(([path, data]) => path.startsWith('shipments/') && data?.orderId === documentRef.value)
              .map(([path, data]) => ({ id: path.split('/').at(-1), ref: ref(path), data: () => structuredClone(data) })) };
          }
          if (documentRef.path.endsWith('/refundAttempts')) {
            const prefix = `${documentRef.path}/`;
            return { docs: [...records.entries()].filter(([path]) => path.startsWith(prefix))
              .map(([path, value]) => ({ id: path.split('/').at(-1), ref: ref(path), exists: true, data: () => structuredClone(value) })) };
          }
          return snapshot(records.get(documentRef.path));
        },
        create: (documentRef, value) => {
          writeStarted = true;
          operations.push(`create:${documentRef.path}`);
          writes.push(() => {
            if (records.has(documentRef.path)) throw new Error('Document already exists');
            records.set(documentRef.path, structuredClone(value));
          });
        },
        update: (documentRef, changes) => {
          writeStarted = true;
          operations.push(`update:${documentRef.path}`);
          writes.push(() => applyUpdate(documentRef.path, changes));
        },
        set: (documentRef, value) => {
          writeStarted = true;
          operations.push(`set:${documentRef.path}`);
          writes.push(() => records.set(documentRef.path, structuredClone(value)));
        },
        delete: (documentRef) => {
          writeStarted = true;
          operations.push(`delete:${documentRef.path}`);
          writes.push(() => records.delete(documentRef.path));
        },
      };
      const result = await callback(tx);
      writes.forEach((write) => write());
      return result;
    });
    queue = execution.then(() => undefined, () => undefined);
    return execution;
  });
  return {
    order: () => records.get(`orders/${orderId}`),
    product: (productId = 'product-local') => records.get(`products/${productId}`),
    attempts: () => [...records.entries()].filter(([path]) => path.startsWith(`orders/${orderId}/refundAttempts/`))
      .map(([, value]) => value),
    set: (path, value) => records.set(path, structuredClone(value)),
    values: (prefix) => [...records.entries()].filter(([path]) => path.startsWith(prefix)).map(([, value]) => value),
  };
}

function setTestConfig() {
  process.env.NODE_ENV = 'test';
  process.env.RAZORPAY_MODE = 'test';
  process.env.RAZORPAY_LIVE_PAYMENTS_ENABLED = 'false';
  process.env.RAZORPAY_KEY_ID = 'rzp_test_fake_local_key';
  process.env.RAZORPAY_KEY_SECRET = keySecret;
  process.env.RAZORPAY_KEY_SECRET_MODE = 'test';
  process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;
  process.env.RAZORPAY_WEBHOOK_SECRET_MODE = 'test';
}

function webhookRequest(event, entity, invalidSignature = false) {
  const rawBody = JSON.stringify({ event, payload: { refund: { entity } } });
  const signature = invalidSignature ? 'invalid-signature' : createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  const eventId = `evt_${createHash('sha256').update(rawBody).digest('hex').slice(0, 32)}`;
  return { text: async () => rawBody, headers: { get: (name) => name.toLowerCase() === 'x-razorpay-signature' ? signature : name.toLowerCase() === 'x-razorpay-event-id' ? eventId : null } };
}

function cancelRequest(session = 'local-session') {
  return { cookies: { get: (name) => name === 'casaio_session' ? { value: session } : undefined } };
}

async function deliverRefund(event, status = event === 'refund.processed' ? 'processed' : 'failed', id = refundId, overrides = {}, invalidSignature = false) {
  return paymentWebhook(webhookRequest(event, {
    id, payment_id: paymentId, amount: 12_500, currency: 'INR', status, receipt: `cancel_${orderId}`, notes: { orderId }, ...overrides,
  }, invalidSignature));
}

beforeEach(() => {
  mock.restoreAll();
  setTestConfig();
  providerStatus = 'pending';
  providerRefunds = [];
  providerPostRequests = [];
  providerAmountRefunded = 0;
  providerPaymentAmount = 12_500;
  authenticatedUserId = userId;
  beforeRefundResponse = undefined;
});

test('refund webhook persists processed state and performs its read before its write', async () => {
  const harness = createHarness(initialOrder({ cancellationStatus: 'processing', payment: {
    method: 'razorpay', status: 'refund_pending', razorpayOrderId, razorpayPaymentId: paymentId, razorpayRefundId: refundId, refundedAmountPaise: 0,
  } }));
  const operationStart = operations.length;
  const response = await deliverRefund('refund.processed');
  assert.equal(response.status, 200);
  assert.equal(harness.order().payment.status, 'refunded');
  assert.equal(harness.order().orderStatus, 'cancelled');
  const webhookOperations = operations.slice(operationStart);
  const orderWrite = webhookOperations.findIndex((operation) => operation === `update:orders/${orderId}`);
  assert.ok(webhookOperations.indexOf('get:products/product-local') >= 0);
  assert.ok(webhookOperations.indexOf('get:products/product-local') < orderWrite);
  assert.ok(orderWrite >= 0);
});

test('late failed delivery and duplicate processed delivery cannot downgrade or duplicate refund fulfillment', async () => {
  const harness = createHarness(initialOrder({ payment: {
    method: 'razorpay', status: 'refunded', razorpayOrderId, razorpayPaymentId: paymentId, razorpayRefundId: refundId,
  } }));
  assert.equal((await deliverRefund('refund.failed')).status, 200);
  assert.equal((await deliverRefund('refund.processed')).status, 200);
  assert.equal(harness.order().payment.status, 'refunded');
  assert.equal(operations.filter((entry) => entry === `update:orders/${orderId}`).length, 0);
});

test('concurrent processed and failed refund deliveries converge on refunded', async () => {
  const harness = createHarness(initialOrder({ payment: {
    method: 'razorpay', status: 'refund_pending', razorpayOrderId, razorpayPaymentId: paymentId, razorpayRefundId: refundId, refundedAmountPaise: 0,
  } }));
  const [processed, failed] = await Promise.all([
    deliverRefund('refund.processed'),
    deliverRefund('refund.failed'),
  ]);
  assert.equal(processed.status, 200);
  assert.equal(failed.status, 200);
  assert.equal(harness.order().payment.status, 'refunded');
});

test('refund events arriving before the cancellation transaction stores the refund ID are retried', async () => {
  const harness = createHarness(initialOrder({ cancellationStatus: 'processing' }));
  const response = await deliverRefund('refund.processed');
  assert.equal(response.status, 503);
  assert.equal(harness.order().payment.status, 'captured');
});

test('an early signed refund webhook requests retry and completes after the refund ID is persisted', async () => {
  const harness = createHarness();
  let earlyWebhookResponse;
  beforeRefundResponse = async () => {
    // Cancellation and attempt are reserved, but the refund ID is not persisted yet.
    earlyWebhookResponse = await deliverRefund('refund.processed');
  };
  const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(earlyWebhookResponse.status, 503);
  assert.equal(response.status, 202);
  assert.equal(harness.order().payment.status, 'refund_pending');
  assert.equal(harness.attempts()[0].state, 'provider_identified');
  const inbox = () => harness.values('razorpayWebhookEvents/').find((row) => row.state);
  assert.equal(inbox().state, 'waiting_for_mapping');
  assert.equal((await deliverRefund('refund.processed')).status, 200);
  assert.equal(inbox().generation, 1);
  assert.equal(harness.product().stock, 4);
  const due = inbox().testRecoveryAt.getTime();
  mock.method(Date, 'now', () => due);
  const recovery = await recoverWebhookBatch('test');
  assert.equal(recovery.selected, 1);
  assert.deepEqual(recovery.counts, { completed: 1, skipped: 0, busy: 0, waiting: 0, conflicting: 0, failed: 0 });
  assert.equal(inbox().state, 'applied');
  assert.equal((await deliverRefund('refund.processed')).status, 200);
  assert.equal(inbox().generation, 2);
  const emptyRecovery = await recoverWebhookBatch('test');
  assert.equal(emptyRecovery.selected, 0);
  assert.deepEqual(emptyRecovery.counts, { completed: 0, skipped: 0, busy: 0, waiting: 0, conflicting: 0, failed: 0 });
  const duplicateCancellation = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(duplicateCancellation.status, 200);
  assert.equal(harness.order().payment.status, 'refunded');
  assert.equal(harness.order().orderStatus, 'cancelled');
  assert.equal(harness.product().stock, 5);
  assert.equal(harness.attempts()[0].state, 'succeeded');
});

test('provider refund failure does not cancel the order or release inventory', async () => {
  const harness = createHarness();
  providerStatus = 'failed';
  const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(response.status, 409);
  assert.equal(harness.order().orderStatus, 'confirmed');
  assert.equal(harness.order().cancellationStatus, 'failed');
  assert.equal(harness.order().payment.status, 'refund_failed');
  assert.equal(harness.product().stock, 4);
});

test('pre-shipment captured online cancellation persists a refund and restores inventory only after processed evidence', async () => {
  const harness = createHarness();
  providerStatus = 'processed';
  const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(response.status, 200);
  assert.equal(harness.order().orderStatus, 'cancelled');
  assert.equal(harness.order().cancellationStatus, 'completed');
  assert.equal(harness.order().payment.status, 'refunded');
  assert.equal(harness.order().payment.razorpayRefundId, refundId);
  assert.equal(harness.product().stock, 5);
  assert.equal(harness.attempts().length, 1);
  assert.equal(harness.attempts()[0].state, 'succeeded');
  assert.equal(providerPostRequests[0].options.headers['X-Refund-Idempotency'], harness.attempts()[0].idempotencyKey);
  assert.equal(providerPostRequests[0].body, harness.attempts()[0].requestBodyJson);
});

test('a timed-out refund remains unresolved and a retry reuses the exact idempotency key and body', async () => {
  const harness = createHarness();
  beforeRefundResponse = async () => { throw new Error('synthetic network timeout'); };
  const first = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(first.status, 202);
  assert.equal(harness.order().orderStatus, 'confirmed');
  assert.equal(harness.order().cancellationStatus, 'processing');
  assert.equal(harness.order().payment.status, 'captured');
  assert.equal(harness.order().payment.reconciliationRequired, true);
  assert.equal(harness.product().stock, 4);
  assert.equal(harness.attempts()[0].state, 'submission_unknown');
  const firstKey = providerPostRequests[0].options.headers['X-Refund-Idempotency'];
  const firstBody = providerPostRequests[0].body;

  beforeRefundResponse = undefined;
  const retry = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(retry.status, 202);
  assert.equal(providerPostRequests.length, 2);
  assert.equal(providerPostRequests[1].options.headers['X-Refund-Idempotency'], firstKey);
  assert.equal(providerPostRequests[1].body, firstBody);
  assert.equal(harness.attempts()[0].state, 'provider_identified');
  assert.equal(harness.order().payment.status, 'refund_pending');
  assert.equal(harness.product().stock, 4);
});

test('an existing matching provider refund is reconciled without another submission', async () => {
  const harness = createHarness();
  providerAmountRefunded = 12_500;
  providerRefunds = [{
    id: refundId, payment_id: paymentId, amount: 12_500, currency: 'INR',
    status: 'processed', receipt: `cancel_${orderId}`,
  }];
  const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(response.status, 200);
  assert.equal(providerPostRequests.length, 0);
  assert.equal(harness.order().payment.status, 'refunded');
  assert.equal(harness.order().orderStatus, 'cancelled');
  assert.equal(harness.product().stock, 5);
});

test('an unrelated prior refund fails closed for manual reconciliation', async () => {
  const harness = createHarness();
  providerAmountRefunded = 1;
  providerRefunds = [{
    id: 'rfnd_other', payment_id: paymentId, amount: 1, currency: 'INR',
    status: 'processed', receipt: 'manual-refund',
  }];
  const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).reconciliationRequired, true);
  assert.equal(providerPostRequests.length, 0);
  assert.equal(harness.order().payment.reconciliationReason, 'refund_balance_uncertain');
  assert.equal(harness.order().orderStatus, 'confirmed');
  assert.equal(harness.product().stock, 4);
});

test('a mismatch in captured payment amount fails closed before refund submission', async () => {
  const harness = createHarness();
  providerPaymentAmount = 12_499;
  const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).reconciliationRequired, true);
  assert.equal(providerPostRequests.length, 0);
  assert.equal(harness.order().payment.reconciliationReason, 'refund_balance_uncertain');
  assert.equal(harness.order().payment.status, 'captured');
  assert.equal(harness.product().stock, 4);
});

test('shipped, delivered, uncaptured, and foreign-customer orders cannot be cancelled', async (t) => {
  for (const orderStatus of ['shipped', 'delivered']) {
    await t.test(`${orderStatus} order`, async () => {
      const harness = createHarness(initialOrder({ orderStatus }));
      const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
      assert.equal(response.status, 409);
      assert.equal(harness.order().cancellationStatus, 'none');
      assert.equal(providerPostRequests.length, 0);
    });
  }
  await t.test('uncaptured online payment', async () => {
    const harness = createHarness(initialOrder({ payment: { method: 'razorpay', status: 'pending', razorpayPaymentId: paymentId } }));
    const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
    assert.equal(response.status, 409);
    assert.equal(harness.order().cancellationStatus, 'none');
    assert.equal(providerPostRequests.length, 0);
  });
  await t.test('another customer', async () => {
    const harness = createHarness();
    authenticatedUserId = 'another-customer';
    const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
    assert.equal(response.status, 404);
    assert.equal(harness.order().cancellationStatus, 'none');
    assert.equal(providerPostRequests.length, 0);
  });
});

test('duplicate and concurrent cancellation requests share one durable attempt', async () => {
  const harness = createHarness();
  const responses = await Promise.all([
    cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) }),
    cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) }),
  ]);
  assert.ok(responses.every((response) => response.status === 202));
  assert.equal(harness.attempts().length, 1);
  assert.ok(providerPostRequests.length >= 1 && providerPostRequests.length <= 2);
  assert.ok(providerPostRequests.every((request) => request.options.headers['X-Refund-Idempotency'] ===
    harness.attempts()[0].idempotencyKey));
  assert.ok(providerPostRequests.every((request) => request.body === harness.attempts()[0].requestBodyJson));
  assert.equal(harness.product().stock, 4);
});

test('concurrent seller fulfillment and customer cancellation cannot both win', async () => {
  const harness = createHarness();
  const fulfillmentRequest = {
    cookies: { get: (name) => name === 'casaio_session' ? { value: 'seller-session' } : undefined },
    json: async () => ({ fulfillmentStatus: 'processing', legacyItemIndex: 0, expectedProductId: 'product-local', expectedVariantSku: '' }),
  };
  const [cancelResponse, fulfillmentResponse] = await Promise.all([
    cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) }),
    updateFulfillment(fulfillmentRequest, { params: Promise.resolve({ orderId }) }),
  ]);
  assert.ok([200, 202, 409].includes(cancelResponse.status));
  assert.ok([200, 409].includes(fulfillmentResponse.status));
  const order = harness.order();
  const cancellationWon = order.cancellationStatus === 'processing' || order.orderStatus === 'cancelled';
  const fulfillmentWon = order.items[0].fulfillmentStatus === 'processing';
  assert.notEqual(cancellationWon && fulfillmentWon, true);
  assert.equal(harness.product().stock, 4);
});

function codOrder(items, overrides = {}) {
  return initialOrder({
    orderStatus: 'pending',
    payment: { method: 'cod', status: 'pending' },
    items: items.map((item) => ({ fulfillmentStatus: 'pending', ...item })),
    ...overrides,
  });
}

test('COD cancellation restores one simple product and a second request cannot restore it again', async () => {
  const harness = createHarness(codOrder([{ productId: 'simple', quantity: 2 }]), {
    simple: { stock: 3, salesCount: 5, status: 'active' },
  });
  const first = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(first.status, 200);
  assert.equal(harness.product('simple').stock, 5);
  assert.equal(harness.product('simple').salesCount, 3);
  const second = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(second.status, 200);
  assert.equal(harness.product('simple').stock, 5);
});

test('concurrent COD cancellation requests restore inventory exactly once', async () => {
  const harness = createHarness(codOrder([{ productId: 'simple', quantity: 2 }]), {
    simple: { stock: 3, salesCount: 2, status: 'active' },
  });
  const responses = await Promise.all([
    cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) }),
    cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) }),
  ]);
  assert.ok(responses.every((response) => response.status === 200 || response.status === 409));
  assert.equal(harness.product('simple').stock, 5);
  assert.equal(harness.order().cancellationStatus, 'completed');
});

test('repeated product lines restore combined parent stock and sales count once', async () => {
  const harness = createHarness(codOrder([
    { productId: 'simple', quantity: 2 },
    { productId: 'simple', quantity: 3 },
  ]), { simple: { stock: 4, salesCount: 8, status: 'active' } });
  const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(response.status, 200);
  assert.equal(harness.product('simple').stock, 9);
  assert.equal(harness.product('simple').salesCount, 3);
  assert.equal(operations.filter((operation) => operation === 'get:products/simple').length, 1);
});

test('multiple variants and repeated variant lines restore SKU stock, parent aggregate, and leave other variants unchanged', async () => {
  const harness = createHarness(codOrder([
    { productId: 'chair', variantSku: 'CHAIR-A', quantity: 1 },
    { productId: 'chair', variantSku: 'CHAIR-A', quantity: 2 },
    { productId: 'chair', variantSku: 'CHAIR-B', quantity: 4 },
  ]), {
    chair: {
      stock: 10,
      salesCount: 12,
      hasVariants: true,
      variants: [
        { sku: 'CHAIR-A', title: 'A', stock: 2, price: 10, attributes: { color: 'red' } },
        { sku: 'CHAIR-B', title: 'B', stock: 1, price: 11, attributes: { color: 'blue' } },
        { sku: 'CHAIR-C', title: 'C', stock: 7, price: 12, attributes: { color: 'green' } },
      ],
    },
  });
  const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(response.status, 200);
  const product = harness.product('chair');
  assert.equal(product.stock, 17);
  assert.equal(product.salesCount, 5);
  assert.deepEqual(product.variants.map(({ sku, stock }) => [sku, stock]), [
    ['CHAIR-A', 5], ['CHAIR-B', 5], ['CHAIR-C', 7],
  ]);
  assert.deepEqual(product.variants[0].attributes, { color: 'red' });
  const productReadIndex = operations.lastIndexOf('get:products/chair');
  const firstCompletionWrite = operations.findIndex((operation, index) => index > productReadIndex &&
    (operation.startsWith('update:') || operation.startsWith('delete:')));
  assert.ok(productReadIndex >= 0);
  assert.ok(firstCompletionWrite > productReadIndex);
});

test('cancellation preserves manually inactive and out-of-stock product statuses', async () => {
  for (const status of ['archived', 'out_of_stock']) {
    const harness = createHarness(codOrder([{ productId: 'simple', quantity: 1 }]), {
      simple: { stock: 0, salesCount: 1, status },
    });
    const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
    assert.equal(response.status, 200);
    assert.equal(harness.product('simple').stock, 1);
    assert.equal(harness.product('simple').status, status);
  }
});

test('pending refund holds cancellation and inventory until processed webhook, then restores once', async () => {
  const harness = createHarness();
  const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  assert.equal(response.status, 202);
  assert.equal(harness.order().orderStatus, 'confirmed');
  assert.equal(harness.order().cancellationStatus, 'processing');
  assert.equal(harness.order().payment.status, 'refund_pending');
  assert.equal(harness.product().stock, 4);

  assert.equal((await deliverRefund('refund.processed')).status, 200);
  assert.equal(harness.order().orderStatus, 'cancelled');
  assert.equal(harness.order().cancellationStatus, 'completed');
  assert.equal(harness.attempts()[0].state, 'succeeded');
  assert.equal(harness.attempts()[0].providerStatus, 'processed');
  assert.equal(harness.product().stock, 5);
  assert.equal((await deliverRefund('refund.processed')).status, 200);
  assert.equal(harness.attempts()[0].state, 'succeeded');
  assert.equal(harness.product().stock, 5);
});

test('failed refund webhook ends processing without restoring inventory', async () => {
  const harness = createHarness();
  assert.equal((await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) })).status, 202);
  assert.equal((await deliverRefund('refund.failed')).status, 200);
  assert.equal(harness.order().cancellationStatus, 'failed');
  assert.equal(harness.order().payment.status, 'refund_failed');
  assert.equal(harness.order().orderStatus, 'confirmed');
  assert.equal(harness.attempts()[0].state, 'failed');
  assert.equal(harness.attempts()[0].providerStatus, 'failed');
  assert.equal(harness.product().stock, 4);
});

test('duplicate and out-of-order durable refund webhooks cannot regress terminal attempt state', async () => {
  const harness = createHarness();
  assert.equal((await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) })).status, 202);

  assert.equal((await deliverRefund('refund.processed')).status, 200);
  assert.equal(harness.values('razorpayWebhookEvents/').filter((event) => event?.state && event.eventType === 'refund.processed').length, 1);
  assert.equal((await deliverRefund('refund.processed')).status, 200);
  assert.equal((await deliverRefund('refund.failed')).status, 200);
  assert.equal(harness.attempts()[0].state, 'succeeded');
  assert.equal(harness.attempts()[0].providerStatus, 'processed');
  assert.equal(harness.order().payment.status, 'refunded');
  assert.equal(harness.order().cancellationStatus, 'completed');
  assert.equal(harness.product().stock, 5);
});

test('missing Razorpay event ID is rejected before inbox or financial writes', async () => {
  const harness = createHarness();
  const body = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: paymentId, order_id: razorpayOrderId, amount: 12_500, currency: 'INR', status: 'captured' } } },
  });
  const signature = createHmac('sha256', webhookSecret).update(body).digest('hex');
  const response = await paymentWebhook({
    text: async () => body,
    headers: { get: (name) => name.toLowerCase() === 'x-razorpay-signature' ? signature : null },
  });
  assert.equal(response.status, 400);
  assert.equal(harness.values('razorpayWebhookEvents/').length, 0);
  assert.equal(harness.order().payment.status, 'captured');
});

test('refund created and speed changed are durably recorded without financial transitions', async () => {
  const harness = createHarness();
  const base = { id: refundId, payment_id: paymentId, amount: 12_500, currency: 'INR', status: 'pending' };
  assert.equal((await paymentWebhook(webhookRequest('refund.created', base))).status, 200);
  assert.equal((await paymentWebhook(webhookRequest('refund.speed_changed', { ...base, speed: 'normal' }))).status, 200);
  const inbox = harness.values('razorpayWebhookEvents/').filter((event) => event?.state && typeof event.eventType === 'string');
  assert.deepEqual(inbox.map((event) => event.eventType).sort(), ['refund.created', 'refund.speed_changed']);
  assert.ok(inbox.every((event) => event.state === 'ignored'));
  assert.equal(harness.order().payment.status, 'captured');
  assert.equal(harness.attempts().length, 0);
});

test('raw streaming request is HMAC-verified and oversized bodies are rejected before inbox persistence', async () => {
  const harness = createHarness();
  const body = JSON.stringify({
    event: 'refund.created',
    payload: { refund: { entity: { id: refundId, payment_id: paymentId, amount: 12_500, currency: 'INR', status: 'pending' } } },
  });
  const signature = createHmac('sha256', webhookSecret).update(Buffer.from(body)).digest('hex');
  const headers = { 'x-razorpay-signature': signature, 'x-razorpay-event-id': 'evt_streaming_1' };
  const accepted = await paymentWebhook(new Request('http://localhost/api/payment/webhook', {
    method: 'POST', headers, body,
  }));
  assert.equal(accepted.status, 200);
  assert.equal(harness.values('razorpayWebhookEvents/').filter((event) => event?.state).length, 1);

  const largeBody = ' '.repeat(256 * 1024 + 1);
  const largeSignature = createHmac('sha256', webhookSecret).update(Buffer.from(largeBody)).digest('hex');
  const rejected = await paymentWebhook(new Request('http://localhost/api/payment/webhook', {
    method: 'POST',
    headers: { 'x-razorpay-signature': largeSignature, 'x-razorpay-event-id': 'evt_oversized_1' },
    body: largeBody,
  }));
  assert.equal(rejected.status, 413);
  assert.equal(harness.values('razorpayWebhookEvents/').filter((event) => event?.state).length, 1);
});

test('incomplete signed refund payload is retained for manual review without financial changes', async () => {
  const harness = createHarness();
  const response = await paymentWebhook(webhookRequest('refund.processed', {
    id: refundId, payment_id: paymentId, currency: 'INR', status: 'processed',
  }));
  assert.equal(response.status, 200);
  const event = harness.values('razorpayWebhookEvents/')[0];
  assert.equal(event.state, 'manual_review');
  assert.equal(event.lastFailureCode, 'invalid_refund_payload');
  assert.equal(harness.order().payment.status, 'captured');
});

test('durable refund webhook requires matching provider ID, payment, amount, and currency', async () => {
  const harness = createHarness();
  assert.equal((await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) })).status, 202);

  assert.equal((await deliverRefund('refund.processed', 'processed', 'rfnd-unrelated')).status, 200);
  assert.equal((await deliverRefund('refund.processed', 'processed', refundId, { payment_id: 'pay-unrelated' })).status, 200);
  assert.equal((await deliverRefund('refund.processed', 'processed', refundId, { amount: 12_499 })).status, 409);
  assert.equal((await deliverRefund('refund.processed', 'processed', refundId, { currency: 'USD' })).status, 409);
  assert.equal((await deliverRefund('refund.processed', 'processed', refundId, { notes: { orderId: 'order-unrelated' } })).status, 409);
  assert.equal(harness.attempts()[0].state, 'provider_identified');
  assert.equal(harness.order().payment.status, 'refund_pending');
  assert.equal(harness.product().stock, 4);
});

test('invalid refund webhook signature cannot update a durable attempt', async () => {
  const harness = createHarness();
  assert.equal((await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) })).status, 202);

  const response = await deliverRefund('refund.processed', 'processed', refundId, {}, true);
  assert.equal(response.status, 400);
  assert.equal(harness.attempts()[0].state, 'provider_identified');
  assert.equal(harness.order().payment.status, 'refund_pending');
  assert.equal(harness.product().stock, 4);
});

test('early refund events are retried while permanently unmatched payment events are acknowledged', async () => {
  const harness = createHarness(initialOrder({ cancellationStatus: 'processing' }));
  assert.equal((await deliverRefund('refund.processed')).status, 503);
  assert.equal((await deliverRefund('refund.processed', 'processed', refundId, { payment_id: 'pay-unmatched' })).status, 200);
  assert.equal(harness.order().payment.status, 'captured');
});

test('a missing active-attempt pointer cannot fall through to legacy order-only reconciliation', async () => {
  const harness = createHarness();
  assert.equal((await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) })).status, 202);
  delete harness.order().payment.activeRefundAttemptId;

  const response = await deliverRefund('refund.processed');
  assert.equal(response.status, 503);
  assert.equal(harness.attempts()[0].state, 'provider_identified');
  assert.equal(harness.order().payment.status, 'refund_pending');
  assert.equal(harness.product().stock, 4);
});

test('a nonterminal attempt-state mismatch remains retryable instead of acknowledging the event', async () => {
  const harness = createHarness();
  assert.equal((await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) })).status, 202);
  const attempt = harness.attempts()[0];
  Object.assign(attempt, { state: 'not_submitted' });
  delete attempt.submissionStartedAt;
  delete attempt.providerRefundId;
  delete attempt.providerStatus;
  delete attempt.providerVerifiedAt;
  assert.equal((await deliverRefund('refund.processed')).status, 503);
  assert.equal(harness.order().payment.status, 'refund_pending');
  assert.equal(harness.product().stock, 4);
});

function legacyCancellationOrder(overrides = {}) {
  return initialOrder({
    cancellationStatus: 'processing',
    payment: {
      method: 'razorpay', status: 'refund_pending', razorpayOrderId,
      razorpayPaymentId: paymentId, razorpayRefundId: refundId, refundedAmountPaise: 0,
    },
    ...overrides,
  });
}

test('legacy full refund requires exact INR order amount and matching saved refund/payment mapping', async () => {
  const harness = createHarness(legacyCancellationOrder());
  assert.equal((await deliverRefund('refund.processed')).status, 200);
  assert.equal(harness.order().payment.status, 'refunded');
  assert.equal(harness.order().payment.refundedAmountPaise, 12_500);
  assert.equal(harness.order().orderStatus, 'cancelled');
  assert.equal(harness.product().stock, 5);
});

test('legacy refund with no trusted prior-refund balance remains pending for manual reconciliation', async () => {
  const order = legacyCancellationOrder();
  delete order.payment.refundedAmountPaise;
  const harness = createHarness(order);
  await deliverRefund('refund.processed');
  assert.equal(harness.order().payment.status, 'refund_pending');
  assert.equal(harness.order().payment.refundedAmountPaise, undefined);
  assert.equal(harness.order().payment.reconciliationRequired, true);
  assert.equal(harness.order().orderStatus, 'confirmed');
  assert.equal(harness.product().stock, 4);
  assert.equal(harness.values('refundWebhookReview/')[0].reason, 'legacy_refund_unknown-refunded-balance');
});

test('legacy confirmed refund failure does not cancel the order or restore inventory', async () => {
  const harness = createHarness(legacyCancellationOrder());
  assert.equal((await deliverRefund('refund.failed')).status, 200);
  assert.equal(harness.order().payment.status, 'refund_failed');
  assert.equal(harness.order().cancellationStatus, 'failed');
  assert.equal(harness.order().orderStatus, 'confirmed');
  assert.equal(harness.product().stock, 4);
});

test('late legacy failure cannot downgrade a processed full refund or restore inventory twice', async () => {
  const harness = createHarness(legacyCancellationOrder());
  assert.equal((await deliverRefund('refund.processed')).status, 200);
  assert.equal((await deliverRefund('refund.failed')).status, 200);
  assert.equal(harness.order().payment.status, 'refunded');
  assert.equal(harness.order().cancellationStatus, 'completed');
  assert.equal(harness.product().stock, 5);
});

test('legacy partial refund is recorded once for review and never treated as a full cancellation', async () => {
  const harness = createHarness(legacyCancellationOrder());
  const response = await deliverRefund('refund.processed', 'processed', refundId, { amount: 6_000 });
  assert.equal(response.status, 200);
  assert.equal(harness.order().payment.status, 'refund_pending');
  assert.equal(harness.order().payment.refundedAmountPaise, 6_000);
  assert.equal(harness.order().payment.reconciliationRequired, true);
  assert.equal(harness.order().orderStatus, 'confirmed');
  assert.equal(harness.order().cancellationStatus, 'processing');
  assert.equal(harness.product().stock, 4);
  assert.equal(harness.values('refundWebhookReview/').length, 1);
  await deliverRefund('refund.processed', 'processed', refundId, { amount: 6_000 });
  assert.equal(harness.order().payment.refundedAmountPaise, 6_000);
  assert.equal(harness.values('refundWebhookReview/').length, 1);
});

test('legacy wrong-currency and over-remaining refund events are preserved without financial updates', async (t) => {
  await t.test('wrong currency', async () => {
    const harness = createHarness(legacyCancellationOrder());
    await deliverRefund('refund.processed', 'processed', refundId, { currency: 'USD' });
    assert.equal(harness.order().payment.status, 'refund_pending');
    assert.equal(harness.order().payment.refundedAmountPaise, 0);
    assert.equal(harness.order().orderStatus, 'confirmed');
    assert.equal(harness.values('refundWebhookReview/').length, 1);
  });
  await t.test('amount exceeds remaining balance', async () => {
    const harness = createHarness(legacyCancellationOrder({
      payment: {
        method: 'razorpay', status: 'refund_pending', razorpayOrderId,
        razorpayPaymentId: paymentId, razorpayRefundId: refundId, refundedAmountPaise: 10_000,
      },
    }));
    await deliverRefund('refund.processed', 'processed', refundId, { amount: 3_000 });
    assert.equal(harness.order().payment.status, 'refund_pending');
    assert.equal(harness.order().payment.refundedAmountPaise, 10_000);
    assert.equal(harness.order().payment.reconciliationRequired, true);
    assert.equal(harness.order().orderStatus, 'confirmed');
    assert.equal(harness.values('refundWebhookReview/').length, 1);
  });
});

test('legacy refund cannot mutate a historical COD order or accept an unrelated refund ID', async (t) => {
  await t.test('historical COD', async () => {
    const harness = createHarness(legacyCancellationOrder({ payment: {
      method: 'cod', status: 'pending', razorpayPaymentId: paymentId, razorpayRefundId: refundId,
    } }));
    const response = await deliverRefund('refund.processed');
    assert.equal(response.status, 200);
    assert.equal(harness.order().payment.status, 'pending');
    assert.equal(harness.order().orderStatus, 'confirmed');
  });
  await t.test('unrelated ID', async () => {
    const harness = createHarness(legacyCancellationOrder());
    await deliverRefund('refund.processed', 'processed', 'rfnd_unrelated');
    assert.equal(harness.order().payment.status, 'refund_pending');
    assert.equal(harness.order().orderStatus, 'confirmed');
    assert.equal(harness.values('refundWebhookReview/').length, 1);
  });
  await t.test('unknown payment', async () => {
    const harness = createHarness(legacyCancellationOrder());
    const response = await deliverRefund('refund.processed', 'processed', refundId, { payment_id: 'pay_unknown' });
    assert.equal(response.status, 200);
    assert.equal(harness.order().payment.status, 'refund_pending');
    assert.equal(harness.order().orderStatus, 'confirmed');
    assert.equal(harness.values('refundWebhookReview/')[0].reason, 'refund_payment_not_mapped_to_order');
  });
});

test('customer cancellation blocks carrier-confirmed delivery but ignores supplier delivery fields', async (t) => {
  await t.test('carrier-confirmed shipment', async () => {
    const harness = createHarness(codOrder([{ productId: 'product-local', quantity: 1 }]));
    harness.set('shipments/shipment-delivered', {
      orderId, status: 'delivered', carrierConfirmedDeliveredAt: '2026-12-01T12:00:00.000Z',
    });
    const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
    assert.equal(response.status, 409);
    assert.equal(harness.order().cancellationStatus, 'none');
    assert.equal(harness.product().stock, 4);
  });
  await t.test('supplier-reported delivery is not authoritative shipment evidence', async () => {
    const harness = createHarness(codOrder([{ productId: 'product-local', quantity: 1 }], {
      items: [{ productId: 'product-local', quantity: 1, fulfillmentStatus: 'pending', trackingDetails: { deliveredAt: '2026-12-01T12:00:00.000Z' } }],
    }));
    const response = await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
    assert.equal(response.status, 200);
    assert.equal(harness.order().orderStatus, 'cancelled');
  });
});

test('opposite terminal evidence requires review in both orders and never repeats inventory', async () => {
  for (const first of ['refund.failed', 'refund.processed']) {
    mock.restoreAll();
    const harness = createHarness();
    await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
    await deliverRefund(first);
    const stock = harness.product().stock;
    const saved = structuredClone(harness.attempts()[0]);
    const other = first === 'refund.failed' ? 'refund.processed' : 'refund.failed';
    await deliverRefund(other);
    await deliverRefund(other);
    const rows = harness.values('razorpayWebhookEvents/').filter((row) => row.state);
    assert.equal(rows.find((row) => row.eventType === other).state, 'conflicting');
    assert.equal(rows.find((row) => row.eventType === first).state, 'applied');
    assert.deepEqual(harness.attempts()[0], saved);
    assert.equal(harness.product().stock, stock);
    assert.equal((await recoverWebhookBatch('test')).selected, 0);
  }
});

test('bounded recovery services abandoned leases without delivery and leaves future leases alone', async () => {
  const harness = createHarness();
  const now = Date.now();
  for (let i = 0; i < 3; i++) {
    const response = await paymentWebhook(webhookRequest('example.notification', { id: 'sample' + i }));
    assert.equal(response.status, 200);
  }
  for (const [key, row] of records) {
    if (row.state !== 'ignored') continue;
    // Simulate a process dying after taking its first claim, before completing it.
    records.delete(key + '/history/finish_1');
    const due = new Date(now + (row.normalizedPayload.refund.id === 'sample2' ? 60_000 : -1));
    const markerRef = row.reconciliationEffect?.key ? `razorpayWebhookEffects/${row.reconciliationEffect.key}` : null;
    if (markerRef && records.has(markerRef)) records.set(markerRef, { ...records.get(markerRef), status: 'prepared', outcome: undefined, outcomeClass: undefined, financialEvidence: undefined });
    harness.set(key, {
      ...row, state: 'processing', leaseUntil: due, testRecoveryAt: due, leaseOwner: 'abandoned',
      reconciliationEffect: { ...row.reconciliationEffect, status: 'prepared', outcome: undefined, outcomeClass: undefined, financialEvidence: undefined },
    });
  }
  await assert.rejects(() => recoverWebhookBatch('test', 21), RangeError);
  assert.equal((await recoverWebhookBatch('live')).selected, 0);
  assert.equal((await recoverWebhookBatch('test', 1)).selected, 1);
  assert.equal((await recoverWebhookBatch('test', 1)).selected, 1);
  assert.equal((await recoverWebhookBatch('test', 1)).selected, 0);
  assert.equal(harness.values('razorpayWebhookEvents/').filter((r) => r.state === 'ignored' && r.generation === 2).length, 2);
});

test('malformed and mismatched association evidence cannot be dropped during normalization or replay', async () => {
  const harness = createHarness();
  await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  await deliverRefund('refund.processed', 'processed', refundId, { receipt: { invalid: true } });
  await deliverRefund('refund.processed', 'processed', refundId, { receipt: 'wrong-receipt' });
  const rows = harness.values('razorpayWebhookEvents/').filter((row) => row.state);
  assert.deepEqual(rows.map((row) => row.state), ['conflicting', 'conflicting']);
  assert.equal(rows[0].lastFailureCode, 'invalid_association');
  assert.equal(JSON.stringify(rows).includes('wrong-receipt'), false);
  assert.equal(harness.product().stock, 4);
  assert.equal(harness.attempts()[0].state, 'provider_identified');
});

test('recovery endpoint requires an active admin and same origin', async () => {
  const harness = createHarness();
  const req = { ...cancelRequest(), nextUrl: { origin: 'https://example.invalid' },
    headers: new Headers({ origin: 'https://example.invalid' }) };
  assert.equal((await recoverRoute(req)).status, 403);
  harness.set('users/' + userId, { role: 'admin', status: 'active' });
  assert.equal((await recoverRoute({ ...req, headers: new Headers() })).status, 403);
  assert.equal((await recoverRoute(req)).status, 200);
  const invocationPaths = [...records.keys()].filter((path) => path.startsWith('webhookRecoveryInvocations/') && path.split('/').length === 2);
  assert.equal(invocationPaths.length, 1);
  const invocation = records.get(invocationPaths[0]);
  assert.equal(invocation.adminUid, userId);
  assert.equal(invocation.status, 'started');
  assert.equal(invocation.requestedLimit, 20);
  assert.equal(records.has(`${invocationPaths[0]}/completions/final`), true);
});

test('inbox operator APIs deny customer sessions before listing or recording review actions', async () => {
  const harness = createHarness();
  const req = { ...cancelRequest(), nextUrl: { origin: 'https://example.invalid' }, headers: new Headers({ origin: 'https://example.invalid' }), json: async () => ({}) };
  const before = records.size;
  assert.equal((await inboxReviewGet({ ...req, ...cancelRequest(null) })).status, 403);
  assert.equal((await inboxReviewGet(req)).status, 403);
  assert.equal((await inboxReviewPost(req)).status, 403);
  harness.set('users/' + userId, { role: 'seller', status: 'active' });
  assert.equal((await inboxReviewGet(req)).status, 403);
  harness.set('users/' + userId, { role: 'admin', status: 'disabled' });
  assert.equal((await inboxReviewPost(req)).status, 403);
  assert.equal(records.size, before);
  harness.set('users/' + userId, { role: 'admin', status: 'active' });
  const eventKey = 'b'.repeat(64);
  harness.set('razorpayWebhookEvents/' + eventKey, { schemaVersion: 2, state: 'conflicting', eventId: 'evt_conflict' });
  const adminReq = {
    ...req,
    json: async () => ({
      eventKey, expectedState: 'conflicting', expectedSchemaVersion: 2, expectedVersion: 0,
      action: 'escalated', reason: 'Conflicting provider evidence escalated for independent review.',
    }),
  };
  const response = await inboxReviewPost(adminReq);
  assert.equal(response.status, 200);
  assert.equal(records.get('razorpayWebhookEvents/' + eventKey).state, 'conflicting');
  assert.equal(records.get(`webhookInboxReviewState/${eventKey}/actions/v1`).adminUid, userId);
});

test('admin recovery result API returns bounded cursor pages without exposing payloads', async () => {
  const harness = createHarness();
  harness.set('users/' + userId, { role: 'admin', status: 'active' });
  const invocationId = '12345678-1234-1234-1234-123456789abc';
  harness.set(`webhookRecoveryInvocations/${invocationId}`, { startedAt: new Date(1000), adminUid: userId });
  for (let i = 1; i <= 3; i++) {
    const eventKey = String(i).repeat(64);
    harness.set(`webhookRecoveryInvocations/${invocationId}/results/${eventKey}`, {
      eventKey, eventId: `evt_${i}`, previousState: 'pending', resultingOutcome: 'applied',
      category: 'completed', outcomeClass: i === 1 ? 'domain_effect_applied' : 'non_financial',
      errorCode: null, completedAt: new Date(i * 1000), normalizedPayload: { private: 'must not be projected' },
    });
  }
  const request = (query) => ({
    ...cancelRequest(), nextUrl: { searchParams: new URLSearchParams(query) }, headers: new Headers(),
  });
  const firstResponse = await inboxReviewGet(request({ invocationId, limit: '2' }));
  assert.equal(firstResponse.status, 200, await firstResponse.clone().text());
  const first = await firstResponse.json();
  assert.equal(first.results.length, 2);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursor, String(2).repeat(64));
  assert.equal(JSON.stringify(first).includes('normalizedPayload'), false);
  const secondResponse = await inboxReviewGet(request({ invocationId, limit: '2', cursor: first.nextCursor }));
  const second = await secondResponse.json();
  assert.equal(second.results.length, 1);
  assert.equal(second.hasMore, false);
  assert.equal(second.results[0].eventId, 'evt_3');
  assert.equal((await inboxReviewGet(request({ invocationId, limit: '51' }))).status, 400);
  assert.equal((await inboxReviewGet(request({ invocationId, limit: '2', cursor: 'bad' }))).status, 400);
});

test('recovery records a busy worker separately from a failed receipt', async () => {
  const stored = [];
  const dueRows = [{ id: 'a'.repeat(64), data: () => ({ schemaVersion: 2, eventId: 'evt_busy', state: 'processing' }) }];
  const summary = await recoverWebhookBatch('test', 1, 'invocation-busy', {
    loadDue: async () => dueRows,
    processEvent: async () => ({ outcome: 'processing', status: 503, recoveryCategory: 'busy', outcomeClass: 'unresolved' }),
    recordConsidered: async () => undefined,
    recordResult: async (_id, _key, row) => stored.push(row),
  });
  assert.deepEqual(summary.counts, { completed: 0, skipped: 0, busy: 1, waiting: 0, conflicting: 0, failed: 0 });
  assert.equal(summary.unavailable, 1);
  assert.equal(stored[0].category, 'busy');
  assert.equal(stored[0].resultingOutcome, 'processing');
});

test('recovery aggregates applied, duplicate, ignored, waiting, conflicting, failed and skipped outcomes accurately', async () => {
  const outcomes = [
    { outcome: 'applied', status: 200, outcomeClass: 'domain_effect_applied' },
    { outcome: 'duplicate', status: 200, outcomeClass: 'duplicate_domain_effect_verified' },
    { outcome: 'ignored', status: 200, outcomeClass: 'non_financial' },
    { outcome: 'waiting_for_mapping', status: 503, outcomeClass: 'unresolved' },
    { outcome: 'conflicting', status: 409, outcomeClass: 'unresolved' },
    { outcome: 'retryable_failure', status: 503, outcomeClass: 'unresolved' },
    { outcome: 'manual_review', status: 200, outcomeClass: 'unresolved' },
  ];
  let index = 0;
  const result = await recoverWebhookBatch('test', outcomes.length, 'invocation-counts', {
    loadDue: async () => outcomes.map((_, i) => ({ id: String(i + 1).repeat(64), data: () => ({ schemaVersion: 2, eventId: `evt_${i + 1}`, state: 'pending' }) })),
    processEvent: async () => outcomes[index++],
    recordConsidered: async () => undefined,
    recordResult: async () => undefined,
  });
  assert.deepEqual(result.counts, { completed: 3, skipped: 1, busy: 0, waiting: 1, conflicting: 1, failed: 1 });
  assert.equal(result.persistedResults, outcomes.length);
  assert.deepEqual(result.outcomes.slice(0, 3).map((row) => row.outcomeClass), ['domain_effect_applied', 'duplicate_domain_effect_verified', 'non_financial']);
});

test('interrupted recovery retains completed per-receipt outcomes and accurate partial counts', async () => {
  const persisted = [];
  const dueRows = [1, 2].map((i) => ({ id: String(i).repeat(64), data: () => ({ schemaVersion: 2, eventId: `evt_${i}`, state: 'pending' }) }));
  await assert.rejects(() => recoverWebhookBatch('test', 2, 'invocation-partial', {
    loadDue: async () => dueRows,
    processEvent: async (key) => key.startsWith('1')
      ? { outcome: 'applied', status: 200, outcomeClass: 'domain_effect_applied' }
      : { outcome: 'waiting_for_mapping', status: 503, outcomeClass: 'unresolved' },
    recordConsidered: async () => undefined,
    recordResult: async (_id, _key, row) => {
      if (persisted.length === 1) throw new Error('simulated audit write failure');
      persisted.push(row);
    },
  }), (error) => {
    assert.ok(error instanceof WebhookRecoveryBatchInterrupted);
    assert.equal(error.selected, 2);
    assert.equal(error.persistedResults, 1);
    assert.deepEqual(error.counts, { completed: 1, skipped: 0, busy: 0, waiting: 0, conflicting: 0, failed: 0 });
    return true;
  });
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].outcomeClass, 'domain_effect_applied');
});

test('recovery batches exclude v1, missing, malformed and unsupported versions before selection', async () => {
  const versions = [1, undefined, '2', 2.5, 3, 2];
  const processed = [];
  const result = await recoverWebhookBatch('test', 6, undefined, {
    loadDue: async () => versions.map((version, index) => ({
      id: String(index + 1).repeat(64),
      data: () => ({ ...(version === undefined ? {} : { schemaVersion: version }), eventId: `evt_${index}`, state: 'pending' }),
    })),
    processEvent: async (key) => { processed.push(key); return { outcome: 'ignored', status: 200, outcomeClass: 'non_financial' }; },
  });
  assert.equal(result.selected, 1);
  assert.deepEqual(processed, ['6'.repeat(64)]);
  assert.equal(result.outcomes[0].eventId, 'evt_5');
});

test('Firestore recovery query selects only numeric v2 receipts even when legacy rows are due', async () => {
  const harness = createHarness();
  const v1Key = '1'.repeat(64);
  const v2Key = '2'.repeat(64);
  const due = new Date(Date.now() - 1);
  const originalV1 = { schemaVersion: 1, state: 'pending', eventId: 'evt_due_v1_query', attempts: 4, generation: 3, testRecoveryAt: due, leaseOwner: 'legacy' };
  harness.set(`razorpayWebhookEvents/${v1Key}`, originalV1);
  harness.set(`razorpayWebhookEvents/${v2Key}`, { schemaVersion: 2, state: 'pending', eventId: 'evt_due_v2_query', attempts: 0, generation: 0, testRecoveryAt: due });
  const processed = [];
  const result = await recoverWebhookBatch('test', 10, undefined, {
    processEvent: async (key) => { processed.push(key); return { outcome: 'ignored', status: 200, outcomeClass: 'non_financial' }; },
  });
  assert.equal(result.selected, 1);
  assert.deepEqual(processed, [v2Key]);
  assert.deepEqual(records.get(`razorpayWebhookEvents/${v1Key}`), originalV1);
});

test('direct v2 processing request returns an exclusion without mutating a historical receipt', async () => {
  const harness = createHarness();
  const eventKey = 'd'.repeat(64);
  const original = { schemaVersion: 1, state: 'processing', eventId: 'evt_direct_v1', eventType: 'payment.captured', attempts: 8, generation: 7, leaseUntil: new Date(1), testRecoveryAt: new Date(1), leaseOwner: 'legacy-worker' };
  harness.set(`razorpayWebhookEvents/${eventKey}`, original);
  const before = structuredClone(records.get(`razorpayWebhookEvents/${eventKey}`));
  const result = await processInboxEvent(eventKey);
  assert.equal(result.outcome, 'legacy_excluded');
  assert.equal(result.recoveryCategory, 'skipped');
  assert.deepEqual(records.get(`razorpayWebhookEvents/${eventKey}`), before);
});

test('concurrent recovery workers share the v2 receipt claim and do not process a legacy receipt', async () => {
  const harness = createHarness();
  const envelope = {
    mode: 'test', eventId: 'evt_concurrent_recovery_v2', eventType: 'refund.processed',
    payloadHash: 'd'.repeat(64), entityIds: { paymentId: 'unmapped-payment', refundId: 'unmapped-refund' },
    normalizedPayload: { refund: { id: 'unmapped-refund', payment_id: 'unmapped-payment', amount: 1000, currency: 'INR', status: 'processed' } },
  };
  const v2 = await persistRazorpayWebhookInboxEvent(adminDb, envelope, new Date(1000));
  const v1Key = 'e'.repeat(64);
  harness.set(`razorpayWebhookEvents/${v1Key}`, { schemaVersion: 1, state: 'pending', eventId: 'evt_due_v1', attempts: 7, generation: 6, testRecoveryAt: new Date(1) });
  const originalV1 = structuredClone(records.get(`razorpayWebhookEvents/${v1Key}`));
  const loadDue = async () => [
    { id: v2.eventKey, data: () => records.get(`razorpayWebhookEvents/${v2.eventKey}`) },
    { id: v1Key, data: () => records.get(`razorpayWebhookEvents/${v1Key}`) },
  ];
  const [a, b] = await Promise.all([
    recoverWebhookBatch('test', 2, undefined, { loadDue, processEvent: (key) => import('@/lib/payment/razorpay-webhook-processing').then((m) => m.processInboxEvent(key)) }),
    recoverWebhookBatch('test', 2, undefined, { loadDue, processEvent: (key) => import('@/lib/payment/razorpay-webhook-processing').then((m) => m.processInboxEvent(key)) }),
  ]);
  assert.deepEqual(records.get(`razorpayWebhookEvents/${v1Key}`), originalV1);
  assert.equal(a.selected, 1);
  assert.equal(b.selected, 1);
  assert.deepEqual([a.counts.busy, b.counts.busy].sort(), [0, 1]);
  assert.deepEqual([a.counts.waiting, b.counts.waiting].sort(), [0, 1]);
  assert.equal(records.get(`razorpayWebhookEvents/${v2.eventKey}`).attempts, 1);
});

test('legacy operator view scans across v2 pages and paginates read-only receipt projections', async () => {
  const harness = createHarness();
  harness.set('users/' + userId, { role: 'admin', status: 'active' });
  for (let i = 0; i < 100; i++) harness.set(`razorpayWebhookEvents/${String(i).padStart(64, '0')}`, { schemaVersion: 2, state: 'pending' });
  const legacyDocs = [
    ['a'.repeat(64), { schemaVersion: 1, state: 'processed', eventId: 'evt_legacy', eventType: 'refund.processed', entityIds: { paymentId: 'private-pay-id' }, normalizedPayload: { sensitive: true } }],
    ['b'.repeat(64), { state: 'pending', eventType: 'payment.captured' }],
    ['c'.repeat(64), { schemaVersion: '2', state: 'pending' }],
  ];
  for (const [key, row] of legacyDocs) harness.set(`razorpayWebhookEvents/${key}`, row);
  const before = new Map(legacyDocs.map(([key]) => [`razorpayWebhookEvents/${key}`, structuredClone(records.get(`razorpayWebhookEvents/${key}`))]));
  const request = (query) => ({ ...cancelRequest(), nextUrl: { searchParams: new URLSearchParams(query) }, headers: new Headers() });
  const firstResponse = await inboxReviewGet(request({ view: 'legacy', limit: '2' }));
  assert.equal(firstResponse.status, 200, await firstResponse.clone().text());
  const first = await firstResponse.json();
  assert.deepEqual(first.receipts.map((row) => row.versionClass), ['v1', 'missing']);
  assert.equal(first.hasMore, true);
  assert.equal(JSON.stringify(first).includes('private-pay-id'), false);
  assert.equal(JSON.stringify(first).includes('normalizedPayload'), false);
  const second = await inboxReviewGet(request({ view: 'legacy', limit: '2', cursor: first.nextCursor }));
  const secondPage = await second.json();
  assert.deepEqual(secondPage.receipts.map((row) => row.versionClass), ['malformed']);
  assert.equal(secondPage.hasMore, false);
  for (const [path, value] of before) assert.deepEqual(records.get(path), value);
  assert.equal((await inboxReviewGet(request({ view: 'legacy', limit: '51' }))).status, 400);
});

test('a second delivery identity for the same processed refund is a business duplicate', async () => {
  const harness = createHarness();
  await cancelOrder(cancelRequest(), { params: Promise.resolve({ orderId }) });
  await deliverRefund('refund.processed');
  const event = webhookRequest('refund.processed', {
    id: refundId, payment_id: paymentId, amount: 12_500, currency: 'INR', status: 'processed',
    receipt: 'cancel_' + orderId, notes: { orderId },
  });
  const response = await paymentWebhook({ ...event, headers: { get: (key) =>
    key === 'x-razorpay-event-id' ? 'independent_delivery_id' : event.headers.get(key) } });
  assert.equal((await response.json()).outcome, 'duplicate');
  assert.equal(harness.product().stock, 5);
  assert.equal(harness.attempts().length, 1);
  const duplicateReceipt = harness.values('razorpayWebhookEvents/').find((row) => row.eventId === 'independent_delivery_id');
  assert.equal(duplicateReceipt.reconciliationEffect.outcomeClass, 'duplicate_domain_effect_verified');
  assert.equal(duplicateReceipt.reconciliationEffect.financialEvidence, null);
});
