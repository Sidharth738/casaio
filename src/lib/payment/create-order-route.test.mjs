import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { currentPolicyAcceptanceCollection } from '../firebase/policy-acceptance-test-fixture.mjs';

const customerId = 'local-customer';
const orderId = 'local-gst-order';
const createdGatewayOrders = [];
let testDocuments;
let providerOrders;
let providerPayments;
let failNextCreate;
let createGate;
let createGateEntered;
let transactionQueue;
let providerReadFailure;

const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;
class FakeRazorpay {
  constructor() {
    this.api = { rq: { defaults: {} } };
    this.orders = {
      all: async ({ receipt }) => ({ items: providerOrders.filter((order) => order.receipt === receipt) }),
      create: async (request) => {
        createdGatewayOrders.push(request);
        const gate = createGate;
        if (gate) {
          createGate = undefined;
          createGateEntered?.();
          await gate;
        }
        if (failNextCreate) {
          failNextCreate = false;
          throw new Error('synthetic provider create failure');
        }
        const existing = providerOrders.find((order) => order.receipt === request.receipt);
        if (existing) throw new Error('synthetic duplicate receipt');
        const order = { id: 'order_test_local', ...request, status: 'created', attempts: 0 };
        providerOrders.push(order);
        return order;
      },
      fetch: async (id) => {
        if (providerReadFailure) throw providerReadFailure;
        return providerOrders.find((order) => order.id === id) || {
          id, amount: 118001, currency: 'INR', status: 'created', attempts: 0,
        };
      },
      fetchPayments: async (id) => {
        if (providerReadFailure) throw providerReadFailure;
        return { items: providerPayments.get(id) || [] };
      },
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
const { POST } = await import('@/app/api/payment/create-order/route');
const { POST: dismissCheckout } = await import('@/app/api/payment/launch-claim/dismiss/route');
const { GET: refreshPaymentAttempt } = await import('@/app/api/payment/attempt/route');
Module._resolveFilename = originalResolveFilename;
Module._load = originalLoad;

function setFakeTestConfiguration() {
  process.env.NODE_ENV = 'test';
  process.env.RAZORPAY_MODE = 'test';
  process.env.RAZORPAY_LIVE_PAYMENTS_ENABLED = 'false';
  process.env.RAZORPAY_KEY_ID = 'rzp_test_fake_order_route';
  process.env.RAZORPAY_KEY_SECRET = 'fake-order-route-secret';
  process.env.RAZORPAY_KEY_SECRET_MODE = 'test';
}

beforeEach(() => {
  mock.restoreAll();
  setFakeTestConfiguration();
  createdGatewayOrders.length = 0;
  providerOrders = [];
  providerPayments = new Map();
  failNextCreate = false;
  providerReadFailure = undefined;
  createGate = undefined;
  createGateEntered = undefined;
  transactionQueue = Promise.resolve();

  const order = {
    customerId,
    pricing: { totalAmount: 1255.26, subtotal: 1180.01, shippingFee: 75.25, taxAmount: 180, taxRate: 0.18 },
    payment: { method: 'razorpay', status: 'pending' },
  };
  const activeAttempt = { orderId, userId: customerId };
  const documents = new Map([
    [`orders/${orderId}`, order],
    [`checkoutRequests/_active_razorpay_${customerId}`, activeAttempt],
    [`users/${customerId}`, { role: 'customer', status: 'active' }],
  ]);
  const makeRef = (path) => ({
    id: path.split('/').at(-1),
    path,
    get: async () => {
      const data = documents.get(path);
      return { exists: data !== undefined, data: () => data };
    },
    update: async (updates) => applyUpdate(path, updates),
  });
  const applyUpdate = (path, updates) => {
    const data = documents.get(path) || {};
    for (const [key, value] of Object.entries(updates)) {
      const parts = key.split('.');
      let target = data;
      for (const part of parts.slice(0, -1)) target = target[part] ??= {};
      target[parts.at(-1)] = value;
    }
    documents.set(path, data);
  };

  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: customerId, email: 'local@example.invalid' }));
  mock.method(adminDb, 'collection', (collectionName) => collectionName === 'policyAcceptances'
    ? currentPolicyAcceptanceCollection()
    : ({ doc: (id) => makeRef(`${collectionName}/${id}`) }));
  mock.method(adminDb, 'runTransaction', async (callback) => {
    const previous = transactionQueue;
    let release;
    transactionQueue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      return await callback({
        get: async (ref) => {
          const data = documents.get(ref.path);
          return { exists: data !== undefined, data: () => data };
        },
        set: (ref, value) => documents.set(ref.path, structuredClone(value)),
        update: (ref, updates) => applyUpdate(ref.path, updates),
      });
    } finally {
      release();
    }
  });

  testDocuments = documents;
});

test('Razorpay receives the persisted order total including the accepted shipping quote converted exactly to paise', async () => {
  const response = await POST({
    cookies: { get: (name) => name === 'casaio_session' ? { value: 'fake-session' } : undefined },
    json: async () => ({ orderId }),
  });
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(createdGatewayOrders.length, 1);
  assert.equal(createdGatewayOrders[0].amount, 125526);
  assert.equal(data.amount, 125526);
  assert.equal(data.pricing.totalAmount, 1255.26);
  assert.equal(data.pricing.shippingFee, 75.25);
  assert.equal(data.pricing.taxAmount, 180);
  assert.equal(testDocuments.get(`orders/${orderId}`).payment.razorpayOrderId, 'order_test_local');
  assert.equal(testDocuments.get(`paymentLaunchClaims/${orderId}`).state, 'launch_authorized');
  assert.equal(data.claimId, testDocuments.get(`paymentLaunchClaims/${orderId}`).claimId);
});

function request() {
  return {
    cookies: { get: (name) => name === 'casaio_session' ? { value: 'fake-session' } : undefined },
    json: async () => ({ orderId }),
  };
}

test('concurrent create-order requests authorize only one Checkout launch', async () => {
  let enterCreate;
  let releaseCreate;
  const entered = new Promise((resolve) => { enterCreate = resolve; });
  createGate = new Promise((resolve) => { releaseCreate = resolve; });
  createGateEntered = enterCreate;

  const firstPromise = POST(request());
  await entered;
  const competing = await POST(request());
  assert.equal(competing.status, 409);
  assert.equal((await competing.json()).code, 'checkout_launch_claimed');

  releaseCreate();
  const first = await firstPromise;
  assert.equal(first.status, 200);
  assert.equal(providerOrders.length, 1);
  assert.equal(testDocuments.get(`paymentLaunchClaims/${orderId}`).state, 'launch_authorized');

  const afterAmbiguousResponse = await POST(request());
  assert.equal(afterAmbiguousResponse.status, 409);
  assert.equal(createdGatewayOrders.length, 1);
});

test('a safe prelaunch provider failure releases only the preparing claim and retries the same receipt', async () => {
  failNextCreate = true;
  const failed = await POST(request());
  assert.equal(failed.status, 503);
  assert.equal(testDocuments.get(`paymentLaunchClaims/${orderId}`).state, 'released_unattempted');

  const retry = await POST(request());
  assert.equal(retry.status, 200);
  const body = await retry.json();
  assert.equal(body.id, 'order_test_local');
  assert.equal(providerOrders.length, 1);
  assert.equal(createdGatewayOrders[0].receipt, createdGatewayOrders[1].receipt);
});

test('dismissal acknowledgement never releases the authorized claim or permits a second launch', async () => {
  const launched = await POST(request());
  const launchBody = await launched.json();
  const response = await dismissCheckout({
    cookies: request().cookies,
    json: async () => ({ orderId, claimId: launchBody.claimId }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    released: false,
    statusRefreshRequired: true,
    message: 'Checkout was closed. Payment remains pending reconciliation; do not pay again. Refresh status or contact support if it remains unresolved.',
  });
  assert.equal(testDocuments.get(`paymentLaunchClaims/${orderId}`).state, 'launch_authorized');

  const competingLaunch = await POST(request());
  assert.equal(competingLaunch.status, 409);
  assert.equal((await competingLaunch.json()).code, 'checkout_launch_claimed');
  assert.equal(providerOrders.length, 1);
  assert.equal(createdGatewayOrders.length, 1);
});

test('dismissal and status refresh keep the authorized claim locked', async () => {
  const launched = await POST(request());
  const launchBody = await launched.json();
  assert.equal(launched.status, 200);
  await dismissCheckout({
    cookies: request().cookies,
    json: async () => ({ orderId, claimId: launchBody.claimId }),
  });
  const refreshed = await refreshPaymentAttempt(request());
  const body = await refreshed.json();
  assert.equal(refreshed.status, 200);
  assert.equal(body.retryAvailable, false);
  assert.equal(body.launchClaimState, 'launch_authorized');
  assert.equal((await POST(request())).status, 409);
  assert.equal(createdGatewayOrders.length, 1);
});

test('lost launch response remains locked after status refresh', async () => {
  const launched = await POST(request());
  assert.equal(launched.status, 200);
  // Model the browser losing the successful response body after the server
  // committed launch_authorized; no client-side timeout may release it.
  const refreshed = await refreshPaymentAttempt(request());
  const body = await refreshed.json();
  assert.equal(body.retryAvailable, false);
  assert.equal(body.launchClaimState, 'launch_authorized');
  assert.equal((await POST(request())).status, 409);
  assert.equal(testDocuments.get(`paymentLaunchClaims/${orderId}`).state, 'launch_authorized');
  assert.equal(createdGatewayOrders.length, 1);
});

test('dismissal does not call Razorpay or unlock when provider state is uncertain', async () => {
  const launched = await POST(request());
  const launchBody = await launched.json();
  providerReadFailure = new Error('synthetic provider timeout');

  const dismissed = await dismissCheckout({ cookies: request().cookies, json: async () => ({ orderId, claimId: launchBody.claimId }) });
  assert.equal(dismissed.status, 200);
  const status = await refreshPaymentAttempt(request());
  const statusBody = await status.json();
  assert.equal(status.status, 503);
  assert.equal(statusBody.retryAvailable, false);
  assert.equal(testDocuments.get(`paymentLaunchClaims/${orderId}`).state, 'launch_authorized');
  assert.equal((await POST(request())).status, 409);
  assert.equal(createdGatewayOrders.length, 1);
});

test('stale preparing worker cannot authorize after another claim supersedes it', async () => {
  let enterFirstCreate;
  let releaseFirstCreate;
  const firstEntered = new Promise((resolve) => { enterFirstCreate = resolve; });
  createGate = new Promise((resolve) => { releaseFirstCreate = resolve; });
  createGateEntered = enterFirstCreate;
  const firstPromise = POST(request());
  await firstEntered;

  const originalNow = Date.now;
  let second;
  try {
    Date.now = () => originalNow() + 31_000;
    second = await POST(request());
  } finally {
    Date.now = originalNow;
  }
  assert.equal(second.status, 200);

  releaseFirstCreate();
  const first = await firstPromise;
  assert.equal(first.status, 409);
  assert.equal(testDocuments.get(`paymentLaunchClaims/${orderId}`).state, 'launch_authorized');
  assert.equal(testDocuments.get(`paymentLaunchClaims/${orderId}`).generation, 2);
  assert.equal(providerOrders.length, 1);
});
