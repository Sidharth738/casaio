import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { getCouponUserUsageKey } from '@/lib/coupons/user-usage';
import { currentPolicyAcceptanceCollection } from '../firebase/policy-acceptance-test-fixture.mjs';
import { POST } from '@/app/api/seller/orders/[orderId]/fulfillment/route';

// Helper to construct a mock NextRequest
function createMockRequest(body, sessionCookie = 'mock-session-cookie') {
  return {
    cookies: {
      get: (name) => (name === 'casaio_session' && sessionCookie ? { value: sessionCookie } : undefined),
    },
    json: async () => body,
  };
}

test('route handler: rejects unauthenticated user without session cookie', async () => {
  const req = createMockRequest({ fulfillmentStatus: 'shipped' }, null);
  const params = Promise.resolve({ orderId: 'ord-100' });

  const res = await POST(req, { params });
  assert.equal(res.status, 403);
  const data = await res.json();
  assert.match(data.error, /Seller access required/);
});

test('route handler: rejects non-approved seller before transaction', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({
    uid: 'seller-unapproved',
    email: 'unapproved@test.com',
  }));

  mock.method(adminDb, 'collection', (colName) => {
    if (colName === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (colName === 'users') {
      return {
        doc: () => ({
          get: async () => ({
            exists: true,
            data: () => ({ role: 'seller', status: 'active' }),
          }),
        }),
      };
    }
    if (colName === 'sellers') {
      return {
        doc: () => ({
          get: async () => ({
            exists: true,
            data: () => ({ status: 'suspended', storeName: 'Suspended Store' }),
          }),
        }),
      };
    }
    throw new Error(`Unexpected collection ${colName}`);
  });

  const req = createMockRequest({ fulfillmentStatus: 'shipped' });
  const params = Promise.resolve({ orderId: 'ord-100' });

  const res = await POST(req, { params });
  assert.equal(res.status, 403);
  const data = await res.json();
  assert.match(data.error, /approved, active supplier profile is required/);

  mock.reset();
});

test('route handler: rejects unpaid Razorpay order inside transaction without modifying order', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({
    uid: 'seller-alpha',
    email: 'alpha@test.com',
  }));

  const orderData = {
    id: 'ord-unpaid-rp',
    sellerIds: ['seller-alpha'],
    payment: {
      method: 'razorpay',
      status: 'pending', // Unpaid / pending
    },
    orderStatus: 'confirmed',
    items: [
      {
        itemId: 'item-1',
        productId: 'prod-1',
        title: 'Teak Table',
        sellerId: 'seller-alpha',
        fulfillmentStatus: 'pending',
      },
    ],
  };

  let transactionUpdated = false;

  mock.method(adminDb, 'collection', (colName) => {
    if (colName === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (colName === 'users') {
      return {
        doc: () => ({
          get: async () => ({
            exists: true,
            data: () => ({ role: 'seller', status: 'active' }),
          }),
        }),
      };
    }
    if (colName === 'sellers') {
      return {
        doc: () => ({
          get: async () => ({
            exists: true,
            data: () => ({ status: 'approved', storeName: 'Alpha Store' }),
          }),
        }),
      };
    }
    if (colName === 'orders') {
      return {
        doc: () => ({ path: 'orders/ord-unpaid-rp', collection: (name) => ({ doc: (id) => ({ path: `orders/ord-unpaid-rp/${name}/${id}` }) }) }),
      };
    }
    throw new Error(`Unexpected collection ${colName}`);
  });

  mock.method(adminDb, 'runTransaction', async (txCallback) => {
    const mockTx = {
      get: async () => ({
        exists: true,
        data: () => orderData,
      }),
      update: () => {
        transactionUpdated = true;
      },
    };
    return txCallback(mockTx);
  });

  const req = createMockRequest({
    itemId: 'item-1',
    fulfillmentStatus: 'shipped',
    carrier: 'BlueDart',
    trackingNumber: 'BD123456',
  });
  const params = Promise.resolve({ orderId: 'ord-unpaid-rp' });

  const res = await POST(req, { params });
  assert.equal(res.status, 409);
  const data = await res.json();
  assert.match(data.error, /captured Razorpay payment/i);
  assert.equal(transactionUpdated, false, 'Transaction update must NEVER be called when payment check fails');

  mock.reset();
});

test('route handler: blocks supplier work while payment reconciliation is required', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: 'seller-alpha', email: 'alpha@test.com' }));
  const orderData = {
    payment: { method: 'razorpay', status: 'captured', reconciliationRequired: true },
    orderStatus: 'confirmed',
    items: [{ itemId: 'item-1', productId: 'prod-1', sellerId: 'seller-alpha', fulfillmentStatus: 'assigned' }],
  };
  let transactionUpdated = false;
  mock.method(adminDb, 'collection', (name) => {
    if (name === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (name === 'users') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({ role: 'seller', status: 'active' }) }) }) };
    if (name === 'sellers') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({ status: 'approved' }) }) }) };
    if (name === 'orders') return { doc: () => ({ path: 'orders/ord-review', collection: () => ({ doc: () => ({ path: 'orders/ord-review/fulfillmentHistory/event' }) }) }) };
    throw new Error(`Unexpected collection ${name}`);
  });
  mock.method(adminDb, 'runTransaction', async (callback) => callback({
    get: async () => ({ exists: true, data: () => orderData }),
    update: () => { transactionUpdated = true; },
    set: () => { transactionUpdated = true; },
  }));

  const response = await POST(createMockRequest({ itemId: 'item-1', fulfillmentStatus: 'processing' }), { params: Promise.resolve({ orderId: 'ord-review' }) });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /reconciliation/i);
  assert.equal(transactionUpdated, false);
  mock.reset();
});

test('route handler: rejects unrelated seller with HTTP 403 without modifying order', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({
    uid: 'seller-alpha',
    email: 'alpha@test.com',
  }));

  // Order belongs only to seller-beta
  const orderData = {
    id: 'ord-other-vendor',
    sellerIds: ['seller-beta'],
    payment: {
      method: 'razorpay',
      status: 'captured',
    },
    orderStatus: 'confirmed',
    items: [
      {
        itemId: 'item-beta',
        productId: 'prod-beta',
        title: 'Beta Item',
        sellerId: 'seller-beta',
        fulfillmentStatus: 'pending',
      },
    ],
  };

  let transactionUpdated = false;

  mock.method(adminDb, 'collection', (colName) => {
    if (colName === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (colName === 'users') {
      return {
        doc: () => ({
          get: async () => ({
            exists: true,
            data: () => ({ role: 'seller', status: 'active' }),
          }),
        }),
      };
    }
    if (colName === 'sellers') {
      return {
        doc: () => ({
          get: async () => ({
            exists: true,
            data: () => ({ status: 'approved', storeName: 'Alpha Store' }),
          }),
        }),
      };
    }
    if (colName === 'orders') {
      return {
        doc: () => ({ path: 'orders/ord-other-vendor', collection: (name) => ({ doc: (id) => ({ path: `orders/ord-other-vendor/${name}/${id}` }) }) }),
      };
    }
    throw new Error(`Unexpected collection ${colName}`);
  });

  mock.method(adminDb, 'runTransaction', async (txCallback) => {
    const mockTx = {
      get: async () => ({
        exists: true,
        data: () => orderData,
      }),
      update: () => {
        transactionUpdated = true;
      },
    };
    return txCallback(mockTx);
  });

  const req = createMockRequest({
    itemId: 'item-beta',
    fulfillmentStatus: 'shipped',
    carrier: 'BlueDart',
    trackingNumber: 'BD999999',
  });
  const params = Promise.resolve({ orderId: 'ord-other-vendor' });

  const res = await POST(req, { params });
  assert.equal(res.status, 403);
  const data = await res.json();
  assert.match(data.error, /assigned to another supplier/);
  assert.equal(transactionUpdated, false, 'Transaction update must NEVER be called for unauthorized vendor');

  mock.reset();
});

test('route handler: successfully updates fulfillment for authorized seller on captured order', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({
    uid: 'seller-alpha',
    email: 'alpha@test.com',
  }));

  const orderData = {
    id: 'ord-valid',
    sellerIds: ['seller-alpha'],
    payment: {
      method: 'razorpay',
      status: 'captured',
    },
    orderStatus: 'confirmed',
    items: [
      {
        itemId: 'item-alpha',
        productId: 'prod-alpha-1',
        title: 'Alpha Ceramic Pot',
        sellerId: 'seller-alpha',
        fulfillmentStatus: 'pending',
      },
    ],
  };

  let updatedData = null;

  mock.method(adminDb, 'collection', (colName) => {
    if (colName === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (colName === 'users') {
      return {
        doc: () => ({
          get: async () => ({
            exists: true,
            data: () => ({ role: 'seller', status: 'active' }),
          }),
        }),
      };
    }
    if (colName === 'sellers') {
      return {
        doc: () => ({
          get: async () => ({
            exists: true,
            data: () => ({ status: 'approved', storeName: 'Alpha Store' }),
          }),
        }),
      };
    }
    if (colName === 'orders') {
      return {
        doc: () => ({ path: 'orders/ord-valid', collection: (name) => ({ doc: (id) => ({ path: `orders/ord-valid/${name}/${id}` }) }) }),
      };
    }
    if (colName === 'notifications') {
      return {
        add: async () => ({ id: 'notif-1' }),
      };
    }
    throw new Error(`Unexpected collection ${colName}`);
  });

  mock.method(adminDb, 'runTransaction', async (txCallback) => {
    const mockTx = {
      get: async () => ({
        exists: true,
        data: () => orderData,
      }),
      update: (ref, data) => {
        updatedData = data;
      },
      set: () => {},
    };
    return txCallback(mockTx);
  });

  const req = createMockRequest({
    itemId: 'item-alpha',
    fulfillmentStatus: 'shipped',
    carrier: 'BlueDart Express',
    trackingNumber: 'TRK-ALPHA-123',
    trackingUrl: 'https://bluedart.test/trk/123',
  });
  const params = Promise.resolve({ orderId: 'ord-valid' });

  const res = await POST(req, { params });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  assert.ok(updatedData);
  assert.equal(updatedData.items[0].fulfillmentStatus, 'shipped');
  assert.equal(updatedData.items[0].trackingDetails.carrier, 'BlueDart Express');
  assert.equal(updatedData.items[0].trackingDetails.trackingNumber, 'TRK-ALPHA-123');

  mock.reset();
});

test('route handler: legacy unpaid COD orders cannot reach delivery or consume a coupon slot', async () => {
  const customerId = 'customer-cod-coupon';
  const sellerId = 'seller-cod-coupon';
  const orderId = 'order-cod-coupon';
  const couponId = 'coupon-stable-id';
  const usagePath = `couponUserUsage/${getCouponUserUsageKey(couponId, customerId)}`;
  const reservationPath = `${usagePath}/reservations/${orderId}`;
  const records = new Map([
    [`users/${sellerId}`, { role: 'seller', status: 'active' }],
    [`sellers/${sellerId}`, { status: 'approved' }],
    [`orders/${orderId}`, {
      customerId,
      couponApplied: { couponId, code: 'SAVE10', discountAmount: 100 },
      payment: { method: 'cod', status: 'pending' },
      orderStatus: 'out_for_delivery',
      statusTimeline: [],
      items: [{ itemId: 'item-cod', productId: 'p1', sellerId, title: 'Item', fulfillmentStatus: 'out_for_delivery' }],
    }],
    [usagePath, { state: 'ready', couponId, customerId, occupiedCount: 1 }],
    [reservationPath, { orderId, couponId, customerId, paymentMethod: 'cod', state: 'awaiting_delivery' }],
  ]);
  const ref = (path) => ({
    id: path.split('/').at(-1), path,
    get: async () => ({ exists: records.has(path), data: () => structuredClone(records.get(path)) }),
    collection: (name) => ({ doc: (id) => ref(`${path}/${name}/${id}`) }),
  });
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: sellerId, email: 'seller@example.invalid' }));
  mock.method(adminDb, 'collection', (name) => name === 'policyAcceptances'
    ? currentPolicyAcceptanceCollection()
    : ({
      doc: (id) => ref(`${name}/${id}`),
      add: async () => ({ id: 'notification-local' }),
    }));
  mock.method(adminDb, 'runTransaction', async (callback) => callback({
    get: async (documentRef) => ({ exists: records.has(documentRef.path), data: () => structuredClone(records.get(documentRef.path)) }),
    update: (documentRef, changes) => records.set(documentRef.path, { ...(records.get(documentRef.path) || {}), ...changes }),
  }));

  const params = Promise.resolve({ orderId });
  const response = await POST(createMockRequest({ itemId: 'item-cod', fulfillmentStatus: 'delivered' }), { params });
  assert.equal(response.status, 409);
  assert.equal(records.get(usagePath).occupiedCount, 1);
  assert.equal(records.get(reservationPath).state, 'awaiting_delivery');
  assert.equal(records.get(`orders/${orderId}`).items[0].fulfillmentStatus, 'out_for_delivery');
  mock.restoreAll();
});

async function invokeSupplierUpdate(currentStatus, requestBody) {
  mock.restoreAll();
  const item = { itemId: 'item-a', productId: 'p-a', sellerId: 'seller-a', title: 'Item A', fulfillmentStatus: currentStatus };
  let updated;
  let fulfillmentEvent;
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: 'seller-a', email: 'seller@example.invalid' }));
  mock.method(adminDb, 'collection', (name) => {
    if (name === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (name === 'users') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({ role: 'seller', status: 'active' }) }) }) };
    if (name === 'sellers') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({ status: 'approved' }) }) }) };
    if (name === 'orders') return { doc: () => ({ path: 'orders/order-a', collection: (collectionName) => ({ doc: (id) => ({ path: `orders/order-a/${collectionName}/${id}` }) }) }) };
    if (name === 'notifications') return { add: async () => ({ id: 'notification-a' }) };
    throw new Error(`Unexpected collection ${name}`);
  });
  mock.method(adminDb, 'runTransaction', async (callback) => callback({
    get: async () => ({ exists: true, data: () => ({
      customerId: 'customer-a', orderStatus: 'confirmed', payment: { method: 'razorpay', status: 'captured' },
      items: [item], statusTimeline: [],
    }) }),
    update: (_ref, value) => { updated = value; },
    set: (_ref, value) => { fulfillmentEvent = value; },
  }));
  const result = await POST(createMockRequest({ itemId: 'item-a', ...requestBody }), { params: Promise.resolve({ orderId: 'order-a' }) });
  const response = { status: result.status, body: await result.json(), updated, fulfillmentEvent };
  mock.restoreAll();
  return response;
}

test('supplier can accept or reject an assigned item with a recorded rejection reason', async () => {
  const accepted = await invokeSupplierUpdate('assigned', { fulfillmentStatus: 'accepted' });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.updated.items[0].fulfillmentStatus, 'accepted');
  assert.equal(accepted.fulfillmentEvent.to, 'accepted');

  const missingReason = await invokeSupplierUpdate('assigned', { fulfillmentStatus: 'rejected' });
  assert.equal(missingReason.status, 400);

  const rejected = await invokeSupplierUpdate('assigned', { fulfillmentStatus: 'rejected', reason: 'Capacity unavailable' });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.fulfillmentEvent.reason, 'Capacity unavailable');
  assert.equal('fulfillmentHistory' in rejected.updated.items[0], false);
});

test('supplier cannot skip workflow states; dispatch records per-item shipment tracking', async () => {
  const unassigned = await invokeSupplierUpdate('awaiting_assignment', { fulfillmentStatus: 'cancelled' });
  assert.equal(unassigned.status, 403);

  const invalid = await invokeSupplierUpdate('assigned', { fulfillmentStatus: 'packed' });
  assert.equal(invalid.status, 400);

  const dispatched = await invokeSupplierUpdate('packed', {
    fulfillmentStatus: 'dispatched', carrier: 'Courier Example', trackingNumber: 'TRACK-001', trackingUrl: 'https://tracking.example/001',
  });
  assert.equal(dispatched.status, 200);
  assert.equal(dispatched.updated.items[0].trackingDetails.carrier, 'Courier Example');
  assert.equal(dispatched.updated.items[0].trackingDetails.trackingNumber, 'TRACK-001');
  assert.ok(dispatched.updated.items[0].trackingDetails.shipmentId);
  assert.ok(dispatched.updated.items[0].trackingDetails.shippedAt);
});

test('supplier request cannot set carrier-confirmed delivery fields', async () => {
  const result = await invokeSupplierUpdate('out_for_delivery', {
    fulfillmentStatus: 'delivered',
    carrierConfirmedDeliveredAt: '2026-12-04T00:00:00.000Z',
    providerDeliveryTimestamp: 'forged-provider-time',
  });
  assert.equal(result.status, 200);
  assert.equal('carrierConfirmedDeliveredAt' in result.updated, false);
  assert.equal('providerDeliveryTimestamp' in result.updated, false);
  assert.equal('carrierConfirmedDeliveredAt' in result.updated.items[0], false);
  assert.equal(result.updated.items[0].trackingDetails.deliveredAt.length > 0, true);
});
