import test, { mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Module from 'node:module';
import { resolve } from 'node:path';
import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { currentPolicyAcceptanceCollection } from '../firebase/policy-acceptance-test-fixture.mjs';
import { validatePurchasableProduct, validateShippingAddress } from './checkout-validation.js';
import { createShippingAddressFingerprint, createShippingCartFingerprint, createShippingQuoteContextId } from '../shipping/quote-integrity.js';
import { createPickupMappingRateSnapshot } from '../shipments/pickup-mapping.js';

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const { POST } = await import('@/app/api/orders/create/route');
Module._resolveFilename = originalResolveFilename;

beforeEach(() => {
  mock.restoreAll();
});

function createMockRequest(body, sessionCookie = 'valid-customer-session') {
  return {
    cookies: {
      get: (name) => (name === 'casaio_session' && sessionCookie ? { value: sessionCookie } : undefined),
    },
    json: async () => ({ termsAcknowledged: true, ...body }),
  };
}

const validShippingAddress = {
  id: 'address-1',
  fullName: 'Aarav Patel',
  phoneNumber: '+91 9876543210',
  addressLine1: '42 Lotus Boulevard',
  city: 'Jaipur',
  state: 'Rajasthan',
  postalCode: '302001',
  country: 'India',
};

const validCustomerDetails = {
  name: 'Aarav Patel',
  email: 'aarav@example.com',
  phone: '+91 9876543210',
};

function setupCouponCheckout(coupon, { productStock = 10, transactionProductStock = productStock, customerId = 'user-101', legacyOrders = [], privatePackageDimensions = { weightKg: 0.5, lengthCm: 10, widthCm: 8, heightCm: 4 }, privatePackageDetailsUpdatedAt = '2026-12-01T00:00:00.000Z', publicPackageDimensions, requiresAcknowledgement = false } = {}) {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: customerId, email: 'aarav@example.com' }));
  const documents = new Map([
    [`users/${customerId}`, { role: 'customer', status: 'active' }],
    ['users/seller-1', { role: 'seller', status: 'active' }],
    ['sellers/seller-1', { status: 'approved' }],
    ['supplierPickupMappings/seller-1', {
      id: 'seller-1', supplierId: 'seller-1', status: 'active', configurationVersion: 1,
      pickupLocationId: 'pickup-1', pickupLocationName: 'Seller Pickup', shiprocketVerifiedAt: '2026-12-01T00:00:00.000Z',
      addressSnapshot: { name: 'Seller One', email: 'seller@example.com', phone: '9876543210', address: '1 Seller Road', city: 'Jaipur', state: 'Rajasthan', country: 'India', postalCode: '302001' },
      updatedAt: '2026-12-01T00:00:00.000Z',
    }],
    ['products/coupon-test-product', {
      title: 'Coupon Test Product',
      slug: 'coupon-test-product',
      price: 1000,
      stock: productStock,
      salesCount: 0,
      status: 'active',
      sellerId: 'seller-1',
      sellerStoreName: 'Seller One',
      images: [],
      ...(publicPackageDimensions ? { packageDimensions: publicPackageDimensions } : {}),
    }],
    ['productPrivate/coupon-test-product', {
      ...(privatePackageDimensions ? { packageDimensions: privatePackageDimensions } : {}),
      ...(privatePackageDimensions ? { packageDetailsUpdatedAt: privatePackageDetailsUpdatedAt } : {}),
    }],
    ['packagingProfiles/small', {
      profileId: 'small', displayName: 'Small', configurationVersion: 1,
      lengthCm: 10, widthCm: 8, heightCm: 4, tareWeightKg: 0.1,
      maxSupportedGrossWeightKg: 2, isActive: true,
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    }],
    ...(coupon ? [['coupons/coupon-1', coupon]] : []),
    ...legacyOrders.map(({ id, data }) => [`orders/${id}`, { customerId, ...data }]),
  ]);
  let orderCounter = 0;
  let transactionCalls = 0;
  let transactionQueue = Promise.resolve();

  const makeRef = (collectionName, id) => ({
    id,
    path: `${collectionName}/${id}`,
    parent: collectionName.includes('/') ? { parent: { path: collectionName.split('/').slice(0, -1).join('/') } } : undefined,
    get: async () => {
      const data = documents.get(`${collectionName}/${id}`);
      return { exists: Boolean(data), data: () => data };
    },
    collection: (nestedName) => ({ doc: (nestedId) => makeRef(`${collectionName}/${id}/${nestedName}`, nestedId) }),
  });

  mock.method(adminDb, 'collection', (collectionName) => collectionName === 'policyAcceptances'
    ? currentPolicyAcceptanceCollection()
    : ({
    doc: (id) => makeRef(collectionName, id ?? `order-${++orderCounter}`),
    get: async () => ({
      docs: [...documents.entries()]
        .filter(([path]) => path.startsWith(`${collectionName}/`))
        .map(([path, data]) => ({ id: path.split('/')[1], ref: makeRef(collectionName, path.split('/')[1]), data: () => data })),
    }),
    where: (field, operator, value) => ({
      limit: (limit) => ({
        __transactionQuery: { collectionName, field, operator, value, limit },
        get: async () => ({ docs: [...documents.entries()]
          .filter(([path, data]) => path.startsWith(`${collectionName}/`) && data?.[field] === value)
          .slice(0, limit)
          .map(([path, data]) => ({ id: path.split('/').at(-1), ref: makeRef(collectionName, path.split('/').at(-1)), data: () => data })) }),
      }),
      where: () => ({
        limit: () => ({
          get: async () => {
            const rows = [...documents.entries()]
              .filter(([path, data]) => path.startsWith('coupons/') && data?.[field] === value)
              .slice(0, 2)
              .map(([path, data]) => {
                const id = path.split('/')[1];
                return { id, ref: makeRef('coupons', id), data: () => data };
              });
            return { empty: rows.length === 0, docs: rows };
          },
        }),
      }),
      get: async () => ({ docs: [] }),
    }),
    add: async (data) => ({ id: `notification-${Date.now()}`, data }),
    }));

  mock.method(adminDb, 'runTransaction', async (callback) => {
    transactionCalls += 1;
    const run = transactionQueue.then(async () => {
      const writes = [];
      const transaction = {
        get: async (ref) => {
          if (ref.__transactionQuery) {
            const { collectionName, field, operator, value, limit } = ref.__transactionQuery;
            const docs = [...documents.entries()]
              .filter(([path, data]) => path.startsWith(`${collectionName}/`) &&
                (operator === '==' ? data?.[field] === value : false))
              .slice(0, limit)
              .map(([path, data]) => ({
                id: path.split('/').at(-1),
                ref: makeRef(collectionName, path.split('/').at(-1)),
                data: () => data,
              }));
            return { docs };
          }
          const data = documents.get(ref.path);
          if (ref.path === 'products/coupon-test-product' && data) {
            return {
              exists: true,
              data: () => ({ ...data, stock: transactionProductStock }),
            };
          }
          return { exists: Boolean(data), data: () => data };
        },
        set: (ref, data) => writes.push({ kind: 'set', ref, data }),
        create: (ref, data) => writes.push({ kind: 'create', ref, data }),
        update: (ref, data) => writes.push({ kind: 'update', ref, data }),
      };
      const result = await callback(transaction);
      for (const write of writes) {
        if (write.kind === 'set' || write.kind === 'create') documents.set(write.ref.path, write.data);
        else documents.set(write.ref.path, { ...(documents.get(write.ref.path) || {}), ...write.data });
      }
      return result;
    });
    transactionQueue = run.catch(() => {});
    return run;
  });

  const request = (checkoutRequestId, code = 'SAVE10', quantity = 1, extra = {}) => {
    const body = {
      checkoutRequestId,
      customerDetails: validCustomerDetails,
      shippingAddress: validShippingAddress,
      paymentMethod: 'razorpay',
      couponCode: code,
      items: [{ productId: 'coupon-test-product', quantity }],
      shippingQuoteId: '00000000-0000-4000-8000-000000000001',
      ...extra,
    };
    const address = validateShippingAddress(body.shippingAddress).cleanAddress;
    const verifiedItems = (Array.isArray(body.items) ? body.items : []).flatMap((line) => {
      const product = documents.get(`products/${line.productId}`);
      const privateProduct = documents.get(`productPrivate/${line.productId}`);
      const trustedProduct = product && privateProduct ? {
        ...product,
        packageDimensions: privateProduct.packageDimensions,
        packageDetailsUpdatedAt: privateProduct.packageDetailsUpdatedAt,
      } : product;
      const result = validatePurchasableProduct(trustedProduct, line);
      return result.verifiedItem ? [result.verifiedItem] : [];
    });
    const mapping = documents.get('supplierPickupMappings/seller-1');
    const mappingSnapshot = createPickupMappingRateSnapshot(mapping);
    const quote = {
      id: body.shippingQuoteId,
      userId: customerId,
      addressId: address?.id,
      createdAt: '2026-12-05T10:00:00.000Z',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      currency: 'INR',
      totalShippingAmount: 75.25,
      supplierGroups: [{ supplierId: 'seller-1', pickupMappingId: mapping.id, pickupMappingVersion: mappingSnapshot.configurationVersion,
        pickupMappingUpdatedAt: mapping.updatedAt, pickupMappingFingerprint: mappingSnapshot.fingerprint,
        pickupLocationId: mapping.pickupLocationId, pickupLocationName: mapping.pickupLocationName, pickupPin: '302001',
        parcels: [] }],
      cartFingerprint: createShippingCartFingerprint(verifiedItems),
      addressFingerprint: address ? createShippingAddressFingerprint(address) : '',
      destinationPin: address?.postalCode,
      status: 'quoted',
      contextId: createShippingQuoteContextId(customerId), requiresAcknowledgement,
    };
    documents.set(`shippingQuotes/${body.shippingQuoteId}`, quote);
    documents.set(`shippingQuoteContexts/${createShippingQuoteContextId(customerId)}`, {
      userId: customerId, addressId: address?.id, latestQuoteId: body.shippingQuoteId,
      latestAmountPaise: 7525, cartFingerprint: quote.cartFingerprint, addressFingerprint: quote.addressFingerprint,
      acknowledgementPending: requiresAcknowledgement,
    });
    return createMockRequest(body);
  };

  return { documents, request, getTransactionCalls: () => transactionCalls };
}

function validFirestoreCoupon(overrides = {}) {
  const now = Date.now();
  return {
    code: 'SAVE10',
    discountType: 'percentage',
    discountValue: 10,
    minOrderValue: 0,
    validFrom: new Date(now - 60_000).toISOString(),
    validUntil: new Date(now + 60_000).toISOString(),
    usageLimit: 2,
    usageCount: 0,
    perUserLimit: 1,
    isActive: true,
    ...overrides,
  };
}

function couponRequestId(suffix) {
  return `coupon-request-${suffix}-12345678`;
}

test('non-persisted local test quote cannot create an order or enter the order transaction', async () => {
  const fixture = setupCouponCheckout(null);
  const testQuoteId = 'local-test-quote-not-persisted';

  const response = await POST(fixture.request(
    couponRequestId('local-test-quote'),
    '',
    1,
    { shippingQuoteId: testQuoteId },
  ));
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.match(body.error, /valid shipping estimate is required/i);
  assert.equal(fixture.getTransactionCalls(), 0);
  assert.equal([...fixture.documents.keys()].some((path) => path.startsWith('orders/')), false);
  assert.equal([...fixture.documents.keys()].some((path) => path.startsWith('payments/')), false);
});

function pickupFixture(supplierId) {
  const mapping = {
    id: supplierId, supplierId, status: 'active', configurationVersion: 1,
    pickupLocationId: `pickup-${supplierId}`, pickupLocationName: 'Seller Pickup',
    shiprocketVerifiedAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    addressSnapshot: { name: 'Seller', email: 'seller@example.com', phone: '9876543210', address: '1 Seller Road', city: 'Jaipur', state: 'Rajasthan', country: 'India', postalCode: '302001' },
  };
  const snapshot = createPickupMappingRateSnapshot(mapping);
  return { mapping, group: { supplierId, pickupMappingId: mapping.id, pickupMappingVersion: snapshot.configurationVersion,
    pickupMappingUpdatedAt: mapping.updatedAt, pickupMappingFingerprint: snapshot.fingerprint,
    pickupLocationId: mapping.pickupLocationId, pickupLocationName: mapping.pickupLocationName, pickupPin: '302001', parcels: [] } };
}

test('route handler: rejects unauthenticated user without session cookie', async () => {
  const req = createMockRequest({}, null);
  const res = await POST(req);
  assert.equal(res.status, 401);
  const data = await res.json();
  assert.match(data.error, /Authentication required/);
});

test('route handler: rejects international destinations when frontend validation is bypassed', async () => {
  const { documents, request } = setupCouponCheckout(null);
  for (const [index, country] of ['Kuwait', 'KW', 'United Kingdom', 'GB', 'AE'].entries()) {
    const response = await POST(request(couponRequestId(`unsupported-country-${index}`), 'SAVE10', 1, {
      shippingAddress: { ...validShippingAddress, country },
    }));
    const result = await response.json();
    assert.equal(response.status, 400, `${country} must be rejected`);
    assert.match(result.error, /not available for the initial launch/);
  }
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
});

test('route handler: rejects invalid Indian PIN and phone values when frontend validation is bypassed', async (t) => {
  for (const [label, shippingAddress] of [
    ['PIN', { ...validShippingAddress, postalCode: '12345A' }],
    ['mobile', { ...validShippingAddress, phoneNumber: '+91 1234567890' }],
  ]) {
    await t.test(label, async () => {
      const { documents, request } = setupCouponCheckout(null);
      const response = await POST(request(couponRequestId(`invalid-india-${label}`), '', 1, { shippingAddress }));
      assert.equal(response.status, 400);
      assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
    });
  }
});

test('route handler: rejects COD even when the client bypasses the prepaid-only checkout UI', async () => {
  const { documents, request } = setupCouponCheckout(null);
  const response = await POST(request(couponRequestId('cod-not-supported'), '', 1, {
    paymentMethod: 'cod',
  }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /only prepaid Razorpay payments/i);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
});

test('route handler: requires checkout acknowledgement before creating Razorpay order', async () => {
  const { documents, request } = setupCouponCheckout(null);
  const response = await POST(request(couponRequestId('terms-unchecked-razorpay'), '', 1, {
    paymentMethod: 'razorpay',
    termsAcknowledged: false,
  }));

  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /acknowledge the Terms of Service/i);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
});

test('route handler: checked Razorpay orders persist the server-owned Terms revision and timestamp once', async () => {
  const serverTimestamp = { serverTimestamp: true };

  mock.method(FieldValue, 'serverTimestamp', () => serverTimestamp);
  const { documents, request } = setupCouponCheckout(null);
  const response = await POST(request(couponRequestId('terms-checked-razorpay'), '', 1, {
    paymentMethod: 'razorpay',
    termsAcknowledged: true,
    checkoutAcknowledgement: { termsVersion: 'client-chosen', acceptedAt: 'client-chosen' },
  }));
  const body = await response.json();
  const order = documents.get(`orders/${body.orderId}`);

  assert.equal(response.status, 200);
  assert.equal(order.checkoutAcknowledgement.termsVersion, '2026-12-02');
  assert.equal(order.checkoutAcknowledgement.acceptedAt, serverTimestamp);
});

test('route handler: browser review boolean cannot replace server-recorded changed-shipping acknowledgement', async () => {
  const { documents, request } = setupCouponCheckout(null, { requiresAcknowledgement: true });
  const response = await POST(request(couponRequestId('shipping-ack-missing'), '', 1, { shippingQuoteReviewed: true }));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /acknowledge the current shipping estimate/i);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
});

test('route handler: new order items snapshot private product package details, not client-supplied dimensions', async () => {
  const privateDimensions = { weightKg: 0.7, lengthCm: 15, widthCm: 10, heightCm: 5 };
  const publicDimensions = { weightKg: 99, lengthCm: 99, widthCm: 99, heightCm: 99 };
  const { documents, request } = setupCouponCheckout(null, { privatePackageDimensions: privateDimensions, publicPackageDimensions: publicDimensions });
  const response = await POST(request(couponRequestId('package-snapshot'), '', 1, {
    items: [{ productId: 'coupon-test-product', quantity: 1, packageDimensions: publicDimensions }],
  }));
  const body = await response.json();
  const order = documents.get(`orders/${body.orderId}`);

  assert.equal(response.status, 200);
  assert.deepEqual(order.items[0].packageDimensions, privateDimensions);
  assert.equal(order.items[0].packageDetailsUpdatedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(order.items[0].packagingProfileSnapshot, undefined);
  assert.notDeepEqual(order.items[0].packageDimensions, publicDimensions);
  documents.set('productPrivate/coupon-test-product', {
    packageDimensions: { weightKg: 4, lengthCm: 60, widthCm: 40, heightCm: 30 },
    packageDetailsUpdatedAt: '2026-12-11T10:00:00.000Z',
  });
  assert.deepEqual(order.items[0].packageDimensions, privateDimensions, 'later product edits do not rewrite the captured order snapshot');
});

test('route handler: new order rejects a product without valid private package details', async () => {
  const { documents, request } = setupCouponCheckout(null, { privatePackageDimensions: null });
  const response = await POST(request(couponRequestId('package-details-missing'), '', 1));
  const body = await response.json();

  assert.equal(response.status, 422);
  assert.match(body.error, /missing valid package details/i);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
});

test('route handler: new order requires a saved package-details timestamp before accepting dimensions', async () => {
  const { documents, request } = setupCouponCheckout(null, { privatePackageDetailsUpdatedAt: null });
  const response = await POST(request(couponRequestId('package-date-missing'), '', 1));
  const body = await response.json();

  assert.equal(response.status, 422);
  assert.match(body.error, /missing valid package details/i);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
});

test('route handler: rejects missing or invalid checkoutRequestId', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({
    uid: 'user-101',
    email: 'aarav@example.com',
  }));

  mock.method(adminDb, 'collection', (colName) => {
    if (colName === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (colName === 'users') {
      return {
        doc: (id) => ({
          id,
          path: `mock/users/${id}`,
          get: async () => ({
            exists: true,
            data: () => ({ role: 'customer', status: 'active' }),
          }),
        }),
      };
    }
    throw new Error(`Unexpected collection ${colName}`);
  });

  const req = createMockRequest({
    checkoutRequestId: 'short', // Invalid format
  });
  const res = await POST(req);
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.match(data.error, /checkout request ID/);
});

test('route handler: rejects inactive/draft/archived product with 400', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({
    uid: 'user-101',
    email: 'aarav@example.com',
  }));

  mock.method(adminDb, 'collection', (colName) => {
    if (colName === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (colName === 'users') {
      return {
        doc: (id) => ({
          id,
          path: `mock/users/${id}`,
          get: async () => ({
            exists: true,
            data: () => ({ role: 'customer', status: 'active' }),
          }),
        }),
      };
    }
    if (colName === 'checkoutRequests' || colName === 'paymentAttempts' || colName === 'checkoutCoordinations') {
      return {
        doc: (id) => ({
          id,
          path: `mock/${colName}/${id}`,
          get: async () => ({ exists: false }),
        }),
      };
    }
    if (colName === 'orders') {
      return {
        where: () => ({
          get: async () => ({ docs: [] }),
        }),
      };
    }
    if (colName === 'products') {
      return {
        doc: (id) => ({
          id,
          path: `mock/products/${id}`,
          get: async () => ({
            exists: true,
            data: () => ({
              id,
              title: 'Draft Walnut Stool',
              price: 5000,
              stock: 10,
              status: 'draft', // Not active!
              sellerId: 'seller-1',
            }),
          }),
        }),
      };
    }
    if (colName === 'productPrivate') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({
      packageDimensions: { weightKg: 0.8, lengthCm: 20, widthCm: 14, heightCm: 9 },
      packageDetailsUpdatedAt: '2026-12-01T00:00:00.000Z',
    }) }) }) };
    throw new Error(`Unexpected collection ${colName}`);
  });

  const req = createMockRequest({
    checkoutRequestId: 'req-unique-id-12345678',
    customerDetails: validCustomerDetails,
    shippingAddress: validShippingAddress,
    items: [{ productId: 'prod-draft', quantity: 1 }],
  });

  const res = await POST(req);
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.match(data.error, /draft/);
});

test('route handler: rejects invalid or missing variant on variant product with 400', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({
    uid: 'user-101',
    email: 'aarav@example.com',
  }));

  mock.method(adminDb, 'collection', (colName) => {
    if (colName === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (colName === 'users') {
      return {
        doc: (id) => ({
          id,
          path: `mock/users/${id}`,
          get: async () => ({
            exists: true,
            data: () => ({ role: 'customer', status: 'active' }),
          }),
        }),
      };
    }
    if (colName === 'checkoutRequests' || colName === 'paymentAttempts' || colName === 'checkoutCoordinations') {
      return {
        doc: (id) => ({
          id,
          path: `mock/${colName}/${id}`,
          get: async () => ({ exists: false }),
        }),
      };
    }
    if (colName === 'orders') {
      return {
        where: () => ({
          get: async () => ({ docs: [] }),
        }),
      };
    }
    if (colName === 'products') {
      return {
        doc: (id) => ({
          id,
          path: `mock/products/${id}`,
          get: async () => ({
            exists: true,
            data: () => ({
              id,
              title: 'Artisan Dining Table',
              hasVariants: true,
              variants: [
                { sku: 'TAB-6S', title: '6 Seater', price: 45000, stock: 3 },
              ],
              price: 45000,
              stock: 3,
              status: 'active',
              sellerId: 'seller-furniture',
            }),
          }),
        }),
      };
    }
    if (colName === 'productPrivate') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({
      packageDimensions: { weightKg: 0.8, lengthCm: 20, widthCm: 14, heightCm: 9 },
      packageDetailsUpdatedAt: '2026-12-01T00:00:00.000Z',
    }) }) }) };
    throw new Error(`Unexpected collection ${colName}`);
  });

  // 1. Missing variantSku
  const reqMissing = createMockRequest({
    checkoutRequestId: 'req-unique-id-12345679',
    customerDetails: validCustomerDetails,
    shippingAddress: validShippingAddress,
    items: [{ productId: 'table-1', quantity: 1 }],
  });
  const resMissing = await POST(reqMissing);
  assert.equal(resMissing.status, 400);
  const dataMissing = await resMissing.json();
  assert.match(dataMissing.error, /variant selection/);

  // 2. Non-existent variantSku
  const reqBogus = createMockRequest({
    checkoutRequestId: 'req-unique-id-12345680',
    customerDetails: validCustomerDetails,
    shippingAddress: validShippingAddress,
    items: [{ productId: 'table-1', variantSku: 'TAB-10S', quantity: 1 }],
  });
  const resBogus = await POST(reqBogus);
  assert.equal(resBogus.status, 400);
  const dataBogus = await resBogus.json();
  assert.match(dataBogus.error, /does not exist/);
});

test('route handler: rejects insufficient stock in initial check with 400', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({
    uid: 'user-101',
    email: 'aarav@example.com',
  }));

  mock.method(adminDb, 'collection', (colName) => {
    if (colName === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (colName === 'users') {
      return {
        doc: (id) => ({
          id,
          path: `mock/users/${id}`,
          get: async () => ({
            exists: true,
            data: () => ({ role: 'customer', status: 'active' }),
          }),
        }),
      };
    }
    if (colName === 'checkoutRequests' || colName === 'paymentAttempts' || colName === 'checkoutCoordinations') {
      return {
        doc: (id) => ({
          id,
          path: `mock/${colName}/${id}`,
          get: async () => ({ exists: false }),
        }),
      };
    }
    if (colName === 'orders') {
      return {
        where: () => ({
          get: async () => ({ docs: [] }),
        }),
      };
    }
    if (colName === 'products') {
      return {
        doc: (id) => ({
          id,
          path: `mock/products/${id}`,
          get: async () => ({
            exists: true,
            data: () => ({
              id,
              title: 'Handmade Silk Rug',
              price: 15000,
              stock: 2, // Only 2 available
              status: 'active',
              sellerId: 'seller-textiles',
            }),
          }),
        }),
      };
    }
    if (colName === 'productPrivate') return { doc: () => ({ get: async () => ({ exists: true, data: () => ({
      packageDimensions: { weightKg: 0.8, lengthCm: 20, widthCm: 14, heightCm: 9 },
      packageDetailsUpdatedAt: '2026-12-01T00:00:00.000Z',
    }) }) }) };
    throw new Error(`Unexpected collection ${colName}`);
  });

  const req = createMockRequest({
    checkoutRequestId: 'req-unique-id-12345681',
    customerDetails: validCustomerDetails,
    shippingAddress: validShippingAddress,
    items: [{ productId: 'rug-1', quantity: 5 }], // Requesting 5
  });

  const res = await POST(req);
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.match(data.error, /Insufficient stock/);
});

test('route handler: ignores client-supplied tampered prices and creates pending Razorpay order with authoritative server values', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({
    uid: 'user-101',
    email: 'aarav@example.com',
  }));

  let committedOrderRecord = null;
  let committedOrderItemFinanceSnapshot = null;
  let committedProductUpdate = null;
  let cartCleared = false;
  const packageDimensions = { weightKg: 0.6, lengthCm: 10, widthCm: 8, heightCm: 4 };
  const trustedItem = validatePurchasableProduct({
    title: 'Hand-carved Teak Mirror', price: 14500, stock: 8, status: 'active',
    sellerId: 'seller-carvings', sellerStoreName: 'Royal Carvings', packageDimensions,
    packageDetailsUpdatedAt: '2026-12-01T00:00:00.000Z',
  }, { productId: 'mirror-1', quantity: 2 }).verifiedItem;
  const cleanAddress = validateShippingAddress(validShippingAddress).cleanAddress;
  const quoteId = '00000000-0000-4000-8000-000000000001';
  const pickup = pickupFixture('seller-carvings');
  const quote = {
    id: quoteId, userId: 'user-101', addressId: cleanAddress.id, createdAt: '2026-12-05T10:00:00.000Z',
    expiresAt: new Date(Date.now() + 60_000).toISOString(), currency: 'INR', totalShippingAmount: 75.25,
    supplierGroups: [pickup.group], cartFingerprint: createShippingCartFingerprint([trustedItem]),
    addressFingerprint: createShippingAddressFingerprint(cleanAddress), destinationPin: '302001', status: 'quoted',
    contextId: createShippingQuoteContextId('user-101'), requiresAcknowledgement: false,
  };
  const quoteContext = { userId: 'user-101', addressId: cleanAddress.id, latestQuoteId: quoteId, latestAmountPaise: 7525, cartFingerprint: quote.cartFingerprint, addressFingerprint: quote.addressFingerprint };

  mock.method(adminDb, 'collection', (colName) => {
    if (colName === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (colName === 'users') {
      return {
        doc: (id) => ({
          id,
          path: `mock/users/${id}`,
          get: async () => ({
            exists: true,
            data: () => ({ role: 'customer', status: 'active' }),
          }),
        }),
      };
    }
    if (colName === 'checkoutRequests' || colName === 'paymentAttempts' || colName === 'checkoutCoordinations') {
      return {
        doc: (id) => ({
          id,
          path: `mock/${colName}/${id}`,
          get: async () => ({ exists: false }),
        }),
      };
    }
    if (colName === 'orders') {
      return {
        where: () => ({
          get: async () => ({ docs: [] }),
        }),
        doc: (id = 'ord-new-123') => ({
          id,
          path: `mock/orders/${id}`,
        }),
      };
    }
    if (colName === 'products') {
      return {
        doc: (id) => ({
          id,
          path: `mock/products/${id}`,
          get: async () => ({
            exists: true,
            data: () => ({
              id,
              title: 'Hand-carved Teak Mirror',
              price: 14500, // Authentic server price
              stock: 8,
              salesCount: 15,
              status: 'active',
              sellerId: 'seller-carvings',
              sellerStoreName: 'Royal Carvings',
              costPerItem: 7000,
            }),
          }),
        }),
      };
    }
    if (colName === 'carts') {
      return {
        doc: (id) => ({
          id,
          path: `mock/carts/${id}`,
        }),
      };
    }
    if (colName === 'notifications') {
      return {
        add: async () => ({ id: 'notif-1' }),
      };
    }
    if (colName === 'productPrivate') return { doc: (id) => ({ id, path: `mock/productPrivate/${id}`, get: async () => ({ exists: true, data: () => ({ packageDimensions, packageDetailsUpdatedAt: '2026-12-01T00:00:00.000Z', costPerItem: 7000 }) }) }) };
    if (colName === 'orderItemFinanceSnapshots') return { doc: (id) => ({ id, path: `mock/orderItemFinanceSnapshots/${id}` }) };
    if (colName === 'supplierPickupMappings' || colName === 'sellers' || colName === 'shippingQuotes' || colName === 'shippingQuoteConsumptions' || colName === 'shippingQuoteContexts') return { doc: (id) => ({ id, path: `mock/${colName}/${id}` }) };
    throw new Error(`Unexpected collection ${colName}`);
  });

  mock.method(adminDb, 'runTransaction', async (txCallback) => {
    const tx = {
      get: async (ref) => {
        if (ref.path?.includes('shippingQuotes')) return { exists: true, data: () => quote };
        if (ref.path?.includes('shippingQuoteConsumptions')) return { exists: false, data: () => undefined };
        if (ref.path?.includes('shippingQuoteContexts')) return { exists: true, data: () => quoteContext };
        if (ref.path?.includes('supplierPickupMappings')) return { exists: true, id: pickup.mapping.id, data: () => pickup.mapping };
        if (ref.path?.includes('sellers')) return { exists: true, data: () => ({ status: 'approved' }) };
        if (ref.path?.includes('users/seller-carvings')) return { exists: true, data: () => ({ status: 'active', role: 'seller' }) };
        if (ref.path?.includes('productPrivate')) return { exists: true, data: () => ({ packageDimensions, packageDetailsUpdatedAt: '2026-12-01T00:00:00.000Z', costPerItem: 7000 }) };
        if (ref.path?.includes('products')) {
          return {
            exists: true,
            data: () => ({
              id: 'mirror-1',
              title: 'Hand-carved Teak Mirror',
              price: 14500,
              stock: 8,
              salesCount: 15,
              status: 'active',
              sellerId: 'seller-carvings',
              sellerStoreName: 'Royal Carvings',
            }),
          };
        }
        return { exists: false, data: () => null };
      },
      set: (ref, data) => {
        if (ref.path?.includes('orders')) {
          committedOrderRecord = data;
        }
        if (ref.path?.includes('carts')) {
          cartCleared = true;
        }
      },
      create: (ref, data) => {
        if (ref.path?.includes('orderItemFinanceSnapshots')) {
          committedOrderItemFinanceSnapshot = { ref, data };
        }
      },
      update: (ref, data) => {
        if (ref.path?.includes('products')) {
          committedProductUpdate = data;
        }
      },
    };
    return txCallback(tx);
  });

  const req = createMockRequest({
    checkoutRequestId: 'req-unique-id-12345682',
    customerDetails: validCustomerDetails,
    shippingAddress: validShippingAddress,
    paymentMethod: 'razorpay',
    shippingQuoteId: quoteId,
    items: [
      {
        productId: 'mirror-1',
        quantity: 2,
        unitPrice: 10, // Tampered client price!
        sellerId: 'attacker-id', // Tampered sellerId!
      },
    ],
    totalAmount: 1,
    taxAmount: 999999,
    discountAmount: 999999,
  });

  const res = await POST(req);
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.success, true);
  assert.equal(data.paymentMethod, 'razorpay');
  assert.equal(data.totalAmount, 29075.25); // persisted item total plus server-quoted shipping

  // Verify committed order record
  assert.ok(committedOrderRecord);
  assert.equal(committedOrderRecord.supplierEarningsPolicyVersion, 1);
  assert.equal(committedOrderRecord.pricing.shippingFee, 75.25);
  assert.equal(committedOrderRecord.shippingQuoteSnapshot.quoteId, quoteId);
  assert.equal(committedOrderRecord.items[0].unitPrice, 14500);
  assert.equal(committedOrderRecord.items[0].totalPrice, 29000);
  assert.equal(committedOrderRecord.items[0].sellerId, 'seller-carvings');
  assert.equal('wholesaleCost' in committedOrderRecord.items[0], false);
  assert.ok(committedOrderRecord.items[0].itemId);
  assert.equal(committedOrderRecord.items[0].fulfillmentStatus, 'awaiting_assignment');
  assert.equal(committedOrderRecord.pricing.totalAmount, 29075.25);
  assert.equal(committedOrderRecord.pricing.subtotal, 29000);
  assert.equal(committedOrderRecord.pricing.taxAmount, 4423.73);
  assert.equal(committedOrderRecord.pricing.preTaxAmount, 24576.27);
  assert.equal(committedOrderRecord.pricing.payableItemsTotal, 29000);
  assert.equal(committedOrderRecord.payment.method, 'razorpay');
  assert.equal(committedOrderRecord.payment.status, 'pending');
  assert.equal(committedOrderRecord.orderStatus, 'pending');
  assert.equal(committedOrderRecord.shippingAddress.country, 'India');
  assert.equal(committedOrderRecord.shippingAddress.phoneNumber, '+919876543210');
  assert.equal(committedOrderRecord.customerDetails.phone, '+919876543210');

  // Verify wholesale cost was not leaked
  assert.equal('costPerItem' in committedOrderRecord.items[0], false);
  assert.ok(committedOrderItemFinanceSnapshot);
  assert.equal(committedOrderItemFinanceSnapshot.data.orderId, 'ord-new-123');
  assert.equal(committedOrderItemFinanceSnapshot.data.productId, 'mirror-1');
  assert.equal(committedOrderItemFinanceSnapshot.data.supplierId, 'seller-carvings');
  assert.equal(committedOrderItemFinanceSnapshot.data.quantity, 2);
  assert.equal(committedOrderItemFinanceSnapshot.data.wholesaleUnitAmountPaise, 700000);

  // Verify atomic stock deduction
  assert.ok(committedProductUpdate);
  assert.equal(committedProductUpdate.stock, 6); // 8 - 2 = 6
  assert.equal(committedProductUpdate.salesCount, 17); // 15 + 2 = 17
  assert.equal(cartCleared, true);
});

test('route handler: cleanly aborts transaction with 400 when stock is depleted between read and commit', async () => {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({
    uid: 'user-101',
    email: 'aarav@example.com',
  }));

  let writesCommitted = false;
  const packageDimensions = { weightKg: 0.5, lengthCm: 10, widthCm: 8, heightCm: 4 };
  const trustedItem = validatePurchasableProduct({
    title: 'Rare Vintage Vase', price: 20000, stock: 1, status: 'active', sellerId: 'seller-vintage',
    packageDimensions, packageDetailsUpdatedAt: '2026-12-01T00:00:00.000Z',
  }, { productId: 'vase-1', quantity: 1 }).verifiedItem;
  const cleanAddress = validateShippingAddress(validShippingAddress).cleanAddress;
  const quoteId = '00000000-0000-4000-8000-000000000001';
  const pickup = pickupFixture('seller-vintage');
  const quote = {
    id: quoteId, userId: 'user-101', addressId: cleanAddress.id, createdAt: '2026-12-05T10:00:00.000Z',
    expiresAt: new Date(Date.now() + 60_000).toISOString(), currency: 'INR', totalShippingAmount: 75.25,
    supplierGroups: [pickup.group], cartFingerprint: createShippingCartFingerprint([trustedItem]),
    addressFingerprint: createShippingAddressFingerprint(cleanAddress), destinationPin: '302001', status: 'quoted',
    contextId: createShippingQuoteContextId('user-101'), requiresAcknowledgement: false,
  };
  const quoteContext = { userId: 'user-101', addressId: cleanAddress.id, latestQuoteId: quoteId, latestAmountPaise: 7525, cartFingerprint: quote.cartFingerprint, addressFingerprint: quote.addressFingerprint };

  mock.method(adminDb, 'collection', (colName) => {
    if (colName === 'policyAcceptances') return currentPolicyAcceptanceCollection();
    if (colName === 'users') {
      return {
        doc: (id) => ({
          id,
          path: `mock/users/${id}`,
          get: async () => ({
            exists: true,
            data: () => ({ role: 'customer', status: 'active' }),
          }),
        }),
      };
    }
    if (colName === 'checkoutRequests' || colName === 'paymentAttempts' || colName === 'checkoutCoordinations') {
      return {
        doc: (id) => ({
          id,
          path: `mock/${colName}/${id}`,
          get: async () => ({ exists: false }),
        }),
      };
    }
    if (colName === 'orders') {
      return {
        where: () => ({
          get: async () => ({ docs: [] }),
        }),
        doc: (id = 'ord-new-123') => ({
          id,
          path: `mock/orders/${id}`,
        }),
      };
    }
    if (colName === 'products') {
      return {
        doc: (id) => ({
          id,
          path: `mock/products/${id}`,
          get: async () => ({
            exists: true,
            data: () => ({
              id,
              title: 'Rare Vintage Vase',
              price: 20000,
              stock: 1, // Appears available during initial check
              salesCount: 3,
              status: 'active',
              sellerId: 'seller-vintage',
            }),
          }),
        }),
      };
    }
    if (colName === 'carts') {
      return {
        doc: (id) => ({
          id,
          path: `mock/carts/${id}`,
        }),
      };
    }
    if (colName === 'productPrivate') return { doc: (id) => ({ path: `mock/productPrivate/${id}`, get: async () => ({ exists: true, data: () => ({ packageDimensions, packageDetailsUpdatedAt: '2026-12-01T00:00:00.000Z' }) }) }) };
    if (colName === 'supplierPickupMappings' || colName === 'sellers' || colName === 'shippingQuotes' || colName === 'shippingQuoteConsumptions' || colName === 'shippingQuoteContexts') return { doc: (id) => ({ id, path: `mock/${colName}/${id}` }) };
    throw new Error(`Unexpected collection ${colName}`);
  });

  // Inside transaction, simulate that another buyer just grabbed the last unit!
  mock.method(adminDb, 'runTransaction', async (txCallback) => {
    const tx = {
      get: async (ref) => {
        if (ref.path?.includes('shippingQuotes')) return { exists: true, data: () => quote };
        if (ref.path?.includes('shippingQuoteConsumptions')) return { exists: false, data: () => undefined };
        if (ref.path?.includes('shippingQuoteContexts')) return { exists: true, data: () => quoteContext };
        if (ref.path?.includes('supplierPickupMappings')) return { exists: true, id: pickup.mapping.id, data: () => pickup.mapping };
        if (ref.path?.includes('sellers')) return { exists: true, data: () => ({ status: 'approved' }) };
        if (ref.path?.includes('users/seller-vintage')) return { exists: true, data: () => ({ status: 'active', role: 'seller' }) };
        if (ref.path?.includes('productPrivate')) return { exists: true, data: () => ({ packageDimensions, packageDetailsUpdatedAt: '2026-12-01T00:00:00.000Z' }) };
        if (ref.path?.includes('products')) {
          return {
            exists: true,
            data: () => ({
              id: 'vase-1',
              title: 'Rare Vintage Vase',
              price: 20000,
              stock: 0, // Depleted in the database right now!
              salesCount: 4,
              status: 'out_of_stock',
              sellerId: 'seller-vintage',
            }),
          };
        }
        return { exists: false, data: () => null };
      },
      set: () => {
        writesCommitted = true;
      },
      update: () => {
        writesCommitted = true;
      },
      create: () => {},
    };
    return txCallback(tx);
  });

  const req = createMockRequest({
    checkoutRequestId: 'req-unique-id-12345683',
    customerDetails: validCustomerDetails,
    shippingAddress: validShippingAddress,
    paymentMethod: 'razorpay',
    shippingQuoteId: quoteId,
    items: [{ productId: 'vase-1', quantity: 1 }],
  });

  const res = await POST(req);
  const data = await res.json();
  assert.equal(res.status, 400, JSON.stringify(data)); // Stock became unavailable after the initial server read.
  assert.match(data.error, /out_of_stock|not active|Insufficient stock/);
  assert.equal(writesCommitted, false); // Proves no partial deductions occurred!
});

test('route handler: consumes a valid Firestore coupon once when below its usage cap', async () => {
  const coupon = validFirestoreCoupon();
  const { documents, request } = setupCouponCheckout(coupon);

  const res = await POST(request(couponRequestId('valid'), 'SAVE10', 1, {
    couponTerms: {
      discountType: 'flat', discountValue: 999, minOrderValue: 999999,
      usageLimit: 999999, perUserLimit: 999999,
    },
  }));
  assert.equal(res.status, 200);
  assert.equal(documents.get('coupons/coupon-1').usageCount, 1);
  const order = [...documents.entries()].find(([path]) => path.startsWith('orders/'))?.[1];
  assert.deepEqual(order?.couponApplied, {
    couponId: 'coupon-1',
    code: 'SAVE10',
    termsSnapshot: {
      version: 1,
      discountType: 'percentage',
      discountValue: 10,
      minOrderValue: 0,
      validFrom: coupon.validFrom,
      validUntil: coupon.validUntil,
      usageLimit: 2,
      perUserLimit: 1,
    },
    discountAmount: 100,
    discountValue: 100,
  });
  assert.equal(order?.pricing?.discountAmount, 100);
});

test('route handler: omits absent optional shipping address fields from the persisted order', async () => {
  const coupon = validFirestoreCoupon();
  const { documents, request } = setupCouponCheckout(coupon);

  const response = await POST(request(couponRequestId('optional-address-fields')));
  assert.equal(response.status, 200);
  const order = [...documents.entries()].find(([path]) => path.startsWith('orders/'))?.[1];
  assert.ok(order);
  for (const field of ['alternatePhone', 'addressLine2', 'landmark', 'coordinates']) {
    assert.equal(Object.hasOwn(order.shippingAddress, field), false, `${field} must be omitted when absent`);
  }
});

test('route handler: rejects a registry mapping whose Firestore coupon code differs from the requested code', async () => {
  const coupon = validFirestoreCoupon();
  const { documents, request } = setupCouponCheckout(coupon);
  const codeId = createHash('sha256').update('OTHER10').digest('hex');
  documents.set(`couponCodes/${codeId}`, { couponId: 'coupon-1' });

  const res = await POST(request(couponRequestId('mismatched-registry'), 'OTHER10'));

  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /does not match/i);
  assert.equal(documents.get('coupons/coupon-1').usageCount, 0);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
});

test('route handler: rejects a Firestore coupon at its usage cap without changing usage', async () => {
  const coupon = validFirestoreCoupon({ usageLimit: 1, usageCount: 1 });
  const { documents, request } = setupCouponCheckout(coupon);

  const res = await POST(request(couponRequestId('at-cap')));
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /usage limit/i);
  assert.equal(documents.get('coupons/coupon-1').usageCount, 1);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
});

test('route handler: rejects missing and malformed usageCount when a limit is configured', async (t) => {
  for (const [label, usageCount] of [['missing', undefined], ['malformed', '0']]) {
    await t.test(label, async () => {
      const coupon = validFirestoreCoupon({ usageCount });
      const { documents, request } = setupCouponCheckout(coupon);
      const res = await POST(request(couponRequestId(`bad-count-${label}`)));
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /usage configuration/i);
      assert.equal(documents.get('coupons/coupon-1').usageCount, usageCount);
      assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
    });
  }
});

test('route handler: serializes concurrent prepaid checkouts for the same customer', async () => {
  const coupon = validFirestoreCoupon({ usageLimit: 1, usageCount: 0 });
  const { documents, request } = setupCouponCheckout(coupon);

  const [first, second] = await Promise.all([
    POST(request(couponRequestId('concurrent-a'), 'SAVE10', 1)),
    POST(request(couponRequestId('concurrent-b'), 'SAVE10', 2)),
  ]);
  assert.equal(documents.get('coupons/coupon-1').usageCount, 1);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 1);
});

test('route handler: rejects expired and inactive Firestore coupons without consuming usage', async (t) => {
  const cases = [
    ['expired', validFirestoreCoupon({ validUntil: new Date(Date.now() - 60_000).toISOString() })],
    ['inactive', validFirestoreCoupon({ isActive: false })],
  ];
  for (const [label, coupon] of cases) {
    await t.test(label, async () => {
      const { documents, request } = setupCouponCheckout(coupon);
      const res = await POST(request(couponRequestId(`invalid-${label}`)));
      assert.equal(res.status, 400);
      assert.equal(documents.get('coupons/coupon-1').usageCount, 0);
      assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
    });
  }
});

test('route handler: rejected checkout does not consume a valid coupon', async () => {
  const coupon = validFirestoreCoupon();
  const { documents, request } = setupCouponCheckout(coupon, { productStock: 10, transactionProductStock: 0 });

  const res = await POST(request(couponRequestId('no-stock')));
  assert.equal(res.status, 400);
  assert.equal(documents.get('coupons/coupon-1').usageCount, 0);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 0);
});

test('route handler: retrying the same checkout request does not consume coupon usage twice', async () => {
  const coupon = validFirestoreCoupon();
  const { documents, request } = setupCouponCheckout(coupon);
  const reqId = couponRequestId('retry');

  const first = await POST(request(reqId));
  const retry = await POST(request(reqId, 'SAVE10', 1, { termsAcknowledged: false }));
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).orderId, (await first.json()).orderId);
  assert.equal(documents.get('coupons/coupon-1').usageCount, 1);
  const orders = [...documents.entries()].filter(([path]) => path.startsWith('orders/'));
  assert.equal(orders.length, 1);
  assert.equal(orders[0][1].checkoutAcknowledgement.termsVersion, '2026-12-02');
});

test('route handler: a shipping quote consumption prevents reuse by a later checkout request', async () => {
  const { documents, request } = setupCouponCheckout(null);
  const quoteId = '00000000-0000-4000-8000-000000000001';
  const first = await POST(request(couponRequestId('quote-use-first'), ''));
  assert.equal(first.status, 200);
  assert.equal(documents.has(`shippingQuoteConsumptions/${quoteId}`), true);

  // Simulate an independently initiated later checkout after the active-order
  // coordination window has elapsed and the first order is terminal; quote
  // consumption remains authoritative even after ordinary retry guards clear.
  const firstBody = await first.json();
  const firstOrder = documents.get(`orders/${firstBody.orderId}`);
  firstOrder.payment.status = 'cancelled';
  firstOrder.orderStatus = 'cancelled';
  documents.set(`orders/${firstBody.orderId}`, firstOrder);
  documents.delete('checkoutRequests/_active_razorpay_user-101');
  const coordination = documents.get('checkoutRequests/_checkout_coord_user-101');
  documents.set('checkoutRequests/_checkout_coord_user-101', {
    ...coordination,
    createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
  });
  const second = await POST(request(couponRequestId('quote-use-second'), ''));
  assert.equal(second.status, 409);
  assert.match((await second.json()).error, /estimate has already been used/i);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 1);
});

test('route handler: exactly one simultaneous checkout consumes the same shipping quote', async () => {
  const { documents, request } = setupCouponCheckout(null);
  const responses = await Promise.all([
    POST(request(couponRequestId('same-quote-concurrent-a'), '', 1)),
    POST(request(couponRequestId('same-quote-concurrent-b'), '', 1)),
  ]);
  const statuses = (await Promise.all(responses.map(async (response) => ({ status: response.status, body: await response.json() }))))
    .map((response) => response.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('orders/')).length, 1);
  assert.equal([...documents.keys()].filter((path) => path.startsWith('shippingQuoteConsumptions/')).length, 1);
});

test('route handler: pending Razorpay order prevents a duplicate checkout while its payment is unresolved', async () => {
  const coupon = validFirestoreCoupon({ usageLimit: 10, perUserLimit: 1 });
  const { documents, request } = setupCouponCheckout(coupon);

  const first = await POST(request(couponRequestId('user-slot-prepaid'), 'SAVE10', 1));
  assert.equal(first.status, 200);
  const usageEntry = [...documents.entries()].find(([path]) => path.startsWith('couponUserUsage/'));
  assert.equal(usageEntry?.[1].occupiedCount, 1);
  const reservation = [...documents.entries()].find(([path]) => path.includes('/reservations/'))?.[1];
  assert.equal(reservation?.state, 'reserved');

  const second = await POST(request(couponRequestId('user-slot-second'), 'SAVE10', 2));
  assert.equal(second.status, 409);
  assert.match((await second.json()).error, /earlier online payment needs a status check/i);
  assert.equal(documents.get('coupons/coupon-1').usageCount, 1);
});

test('route handler: online payment starts with one reserved per-user slot', async () => {
  const coupon = validFirestoreCoupon({ usageLimit: 10, perUserLimit: 1 });
  const { documents, request } = setupCouponCheckout(coupon);
  const response = await POST(request(couponRequestId('online-reservation'), 'SAVE10', 1, { paymentMethod: 'razorpay' }));
  assert.equal(response.status, 200);
  const usage = [...documents.entries()].find(([path]) => path.startsWith('couponUserUsage/'))?.[1];
  const reservation = [...documents.entries()].find(([path]) => path.includes('/reservations/'))?.[1];
  assert.equal(usage?.occupiedCount, 1);
  assert.equal(reservation?.state, 'reserved');
});

test('route handler: concurrent same-customer checkouts cannot take the final per-user slot twice', async () => {
  const coupon = validFirestoreCoupon({ usageLimit: 10, perUserLimit: 1 });
  const { documents, request } = setupCouponCheckout(coupon);
  const responses = await Promise.all([
    POST(request(couponRequestId('per-user-race-a'), 'SAVE10', 1)),
    POST(request(couponRequestId('per-user-race-b'), 'SAVE10', 2)),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  const usage = [...documents.entries()].find(([path]) => path.startsWith('couponUserUsage/'))?.[1];
  assert.equal(usage?.occupiedCount, 1);
  assert.equal(documents.get('coupons/coupon-1').usageCount, 1);
  assert.equal([...documents.keys()].filter((path) => /^orders\/order-/.test(path)).length, 1);
});

test('route handler: different authenticated customers receive independent coupon slots', async () => {
  const coupon = validFirestoreCoupon({ usageLimit: 10, perUserLimit: 1 });
  const first = setupCouponCheckout(coupon, { customerId: 'customer-one' });
  const firstResponse = await POST(first.request(couponRequestId('different-customer-one')));
  assert.equal(firstResponse.status, 200);

  mock.restoreAll();
  const second = setupCouponCheckout({ ...coupon, usageCount: 1 }, { customerId: 'customer-two' });
  const secondResponse = await POST(second.request(couponRequestId('different-customer-two')));
  assert.equal(secondResponse.status, 200);
  const usagePaths = [...second.documents.keys()].filter((path) => path.startsWith('couponUserUsage/'));
  assert.equal(usagePaths.length, 2);
});

test('route handler: legacy captured orders seed a complete per-user baseline', async () => {
  const coupon = validFirestoreCoupon({ usageLimit: 10, perUserLimit: 1 });
  const { documents, request } = setupCouponCheckout(coupon, {
    legacyOrders: [{
      id: 'legacy-captured-use',
      data: {
        couponApplied: { code: 'SAVE10', discountValue: 100 },
        payment: { method: 'razorpay', status: 'captured' },
        orderStatus: 'confirmed',
      },
    }],
  });

  const response = await POST(request(couponRequestId('legacy-limit')));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /per-customer usage limit/i);
  const usage = [...documents.entries()].find(([path]) => path.startsWith('couponUserUsage/'))?.[1];
  assert.equal(usage?.state, 'ready');
  assert.equal(usage?.occupiedCount, 1);
  const legacyReservation = [...documents.entries()].find(([path]) => path.endsWith('/reservations/legacy-captured-use'))?.[1];
  assert.equal(legacyReservation?.state, 'consumed');
  assert.equal([...documents.keys()].filter((path) => /^orders\/order-/.test(path)).length, 0);
});

test('route handler: oversized legacy history blocks coupon checkout without a partial baseline', async () => {
  const coupon = validFirestoreCoupon({ usageLimit: 10, perUserLimit: 5 });
  const legacyOrders = Array.from({ length: 9 }, (_, index) => ({
    id: `legacy-order-${index}`,
    data: { couponApplied: { code: 'SAVE10', discountValue: 100 }, payment: { method: 'razorpay', status: 'captured' } },
  }));
  const { documents, request } = setupCouponCheckout(coupon, { legacyOrders });

  const response = await POST(request(couponRequestId('oversized-history')));
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /requires reconciliation/i);
  const usage = [...documents.entries()].find(([path]) => path.startsWith('couponUserUsage/'))?.[1];
  assert.equal(usage?.state, 'blocked');
  assert.equal('occupiedCount' in usage, false);
  assert.equal(documents.get('coupons/coupon-1').usageCount, 0);
});

test('route handler: hardcoded campaign names are rejected unless Firestore defines them', async () => {
  for (const code of ['CASAIO10', 'WELCOME500']) {
    const { request } = setupCouponCheckout(null);
    const response = await POST(request(couponRequestId(`missing-${code}`), code));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /invalid or expired/i);
  }
});

test('route handler: campaign-like code uses only the Firestore definition and ignores browser discount values', async () => {
  const coupon = validFirestoreCoupon({ code: 'CASAIO10', discountValue: 3 });
  const { documents, request } = setupCouponCheckout(coupon);
  const response = await POST(request(couponRequestId('authoritative-campaign'), 'casaio10', 1, { discountAmount: 900 }));
  assert.equal(response.status, 200);
  assert.equal(documents.get('coupons/coupon-1').usageCount, 1);
  const order = [...documents.entries()].find(([path]) => path.startsWith('orders/'))?.[1];
  assert.equal(order?.pricing?.discountAmount, 30);
});
