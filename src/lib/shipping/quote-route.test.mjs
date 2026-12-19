import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';
import { currentPolicyAcceptanceCollection } from '../firebase/policy-acceptance-test-fixture.mjs';

const savedEnv = {
  NODE_ENV: process.env.NODE_ENV,
  UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
  UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
  SHIPROCKET_EMAIL: process.env.SHIPROCKET_EMAIL,
  SHIPROCKET_PASSWORD: process.env.SHIPROCKET_PASSWORD,
  SHIPROCKET_RATE_LOOKUPS_ENABLED: process.env.SHIPROCKET_RATE_LOOKUPS_ENABLED,
  CASAIO_LOCAL_TEST_SHIPPING_QUOTE: process.env.CASAIO_LOCAL_TEST_SHIPPING_QUOTE,
};

const networkBlockedFetch = async () => {
  throw new Error('External network access is disabled in shipping quote route tests.');
};
let activeFetch = networkBlockedFetch;
globalThis.fetch = (...args) => activeFetch(...args);

process.env.SHIPROCKET_EMAIL = 'shiprocket@secret.test';
process.env.SHIPROCKET_PASSWORD = 'secret-shiprocket-password';
process.env.SHIPROCKET_RATE_LOOKUPS_ENABLED = 'true';

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const { adminAuth, adminDb } = await import('@/lib/firebase/admin');
const { POST } = await import('@/app/api/shipping/quote/route');
Module._resolveFilename = originalResolveFilename;

afterEach(() => {
  mock.restoreAll();
  activeFetch = networkBlockedFetch;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function createQuoteRequest({ clientTestControls = false } = {}) {
  return {
    url: clientTestControls
      ? 'http://localhost/api/shipping/quote?testShippingQuote=true'
      : 'http://localhost/api/shipping/quote',
    headers: new Headers(clientTestControls ? { 'x-casaio-test-shipping-quote': 'true' } : {}),
    cookies: {
      get: (name) => name === 'casaio_session'
        ? { value: 'valid-customer-session' }
        : clientTestControls && name === 'casaio_test_shipping_quote'
          ? { value: 'true' }
          : undefined,
    },
    json: async () => ({ addressId: 'addr-secret-1' }),
  };
}

function setupQuoteFirestore({
  packageDimensions = { weightKg: 0.5, lengthCm: 10, widthCm: 8, heightCm: 4 },
  packageDetailsUpdatedAt = '2026-12-10T10:00:00.000Z',
  pickupMappingMissing = false,
} = {}) {
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: 'customer-secret-uid', email: 'customer@secret.test' }));
  const collectionCalls = [];
  const documents = new Map([
    ['users/customer-secret-uid', { role: 'customer', status: 'active' }],
    ['carts/customer-secret-uid', { items: [{ productId: 'prod-1', quantity: 1 }] }],
    ['addresses/addr-secret-1', {
      userId: 'customer-secret-uid',
      fullName: 'Aarav Secret',
      phoneNumber: '+91 9876543210',
      addressLine1: '42 Secret Lane',
      city: 'Jaipur',
      state: 'Rajasthan',
      postalCode: '302001',
      country: 'India',
    }],
    ['products/prod-1', {
      title: 'Lamp',
      slug: 'lamp',
      price: 1000,
      stock: 5,
      status: 'active',
      sellerId: 'seller-1',
      sellerStoreName: 'Seller One',
      images: [],
    }],
    ['productPrivate/prod-1', {
      ...(packageDimensions ? { packageDimensions, packageDetailsUpdatedAt } : {}),
    }],
    ['packagingProfiles/small', {
      profileId: 'small',
      displayName: 'Small',
      configurationVersion: 1,
      lengthCm: 10,
      widthCm: 8,
      heightCm: 4,
      tareWeightKg: 0.1,
      maxSupportedGrossWeightKg: 2,
      isActive: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }],
    ...(!pickupMappingMissing ? [['supplierPickupMappings/seller-1', {
      id: 'seller-1',
      supplierId: 'seller-1',
      status: 'active',
      configurationVersion: 1,
      pickupLocationId: 'pickup-1',
      pickupLocationName: 'Jaipur Hub',
      shiprocketVerifiedAt: '2026-12-01T00:00:00.000Z',
      addressSnapshot: {
        name: 'Seller One',
        email: 'seller@secret.test',
        phone: '9876543210',
        address: '1 Seller Road',
        city: 'Jaipur',
        state: 'Rajasthan',
        country: 'India',
        postalCode: '302002',
      },
      updatedAt: '2026-12-01T00:00:00.000Z',
    }]] : []),
    ['sellers/seller-1', { status: 'approved' }],
    ['users/seller-1', { role: 'seller', status: 'active' }],
  ]);

  mock.method(adminDb, 'collection', (name) => {
    collectionCalls.push(name);
    return name === 'policyAcceptances'
      ? currentPolicyAcceptanceCollection()
      : {
          doc: (id) => ({
            get: async () => ({ exists: documents.has(`${name}/${id}`), id, data: () => documents.get(`${name}/${id}`) }),
          }),
        };
  });
  return { collectionCalls, documents };
}

test('local development mock returns a non-persisted ₹5 quote without network or provider calls', async () => {
  const { collectionCalls } = setupQuoteFirestore({ pickupMappingMissing: true });
  process.env.NODE_ENV = 'development';
  process.env.CASAIO_LOCAL_TEST_SHIPPING_QUOTE = 'true';
  const fetchUrls = [];
  activeFetch = async (url) => {
    fetchUrls.push(String(url));
    throw new Error('Mock quote must not perform network requests.');
  };

  const response = await POST(createQuoteRequest());
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(body).sort(), [
    'currency', 'expiresAt', 'parcelCount', 'quoteId', 'requiresAcknowledgement', 'shippingAmount', 'testEstimate',
  ]);
  assert.equal(body.quoteId, 'local-test-quote-not-persisted');
  assert.equal(body.currency, 'INR');
  assert.equal(body.shippingAmount, 5);
  assert.equal(body.parcelCount, 1);
  assert.equal(body.requiresAcknowledgement, false);
  assert.equal(body.testEstimate, true);
  assert.ok(Date.parse(body.expiresAt) > Date.now());
  assert.deepEqual(fetchUrls, []);
  assert.equal(collectionCalls.includes('supplierPickupMappings'), false);
  assert.equal(collectionCalls.includes('shippingQuotes'), false);
  assert.equal(collectionCalls.includes('orders'), false);
});

test('client query, cookie and header cannot enable the local mock without the server opt-in', async () => {
  const { collectionCalls } = setupQuoteFirestore({ pickupMappingMissing: true });
  process.env.NODE_ENV = 'development';
  delete process.env.CASAIO_LOCAL_TEST_SHIPPING_QUOTE;
  const fetchUrls = [];
  activeFetch = async (url) => {
    fetchUrls.push(String(url));
    return new Response(JSON.stringify({ result: [1, 300] }), { status: 200 });
  };

  const response = await POST(createQuoteRequest({ clientTestControls: true }));
  const body = await response.json();

  assert.equal(response.status, 422);
  assert.match(body.error, /pickup location is not ready/i);
  assert.equal(body.testEstimate, undefined);
  assert.ok(collectionCalls.includes('supplierPickupMappings'));
  assert.ok(fetchUrls.every((url) => url.startsWith('https://secret-upstash-host.upstash.io')));
  assert.equal(fetchUrls.some((url) => /shiprocket/i.test(url)), false);
});

test('production ignores the local mock flag and still enforces pickup mapping eligibility', async () => {
  const { collectionCalls } = setupQuoteFirestore({ pickupMappingMissing: true });
  configureProdEnv();
  process.env.CASAIO_LOCAL_TEST_SHIPPING_QUOTE = 'true';
  const fetchUrls = [];
  activeFetch = async (url) => {
    fetchUrls.push(String(url));
    return new Response(JSON.stringify({ result: [1, 300] }), { status: 200 });
  };

  const response = await POST(createQuoteRequest({ clientTestControls: true }));
  const body = await response.json();

  assert.equal(response.status, 422);
  assert.match(body.error, /pickup location is not ready/i);
  assert.equal(body.testEstimate, undefined);
  assert.ok(collectionCalls.includes('supplierPickupMappings'));
  assert.ok(fetchUrls.length > 0);
  assert.equal(fetchUrls.some((url) => /shiprocket/i.test(url)), false);
});

test('quote rejects missing product package details before reaching Shiprocket', async () => {
  setupQuoteFirestore({ packageDimensions: null });
  configureProdEnv();
  let fetchCalls = 0;
  activeFetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ result: [1, 300] }), { status: 200 });
  };

  const response = await POST(createQuoteRequest());
  const body = await response.json();

  assert.equal(response.status, 422);
  assert.equal(body.error, 'Shipping cannot be estimated because this product is missing valid package details. Please contact the seller.');
  assert.equal(fetchCalls, 1, 'only the per-user limiter should run; no provider request is permitted');
});

test('quote does not treat undated legacy dimensions as saved product package details', async () => {
  setupQuoteFirestore({ packageDetailsUpdatedAt: null });
  configureProdEnv();
  let fetchCalls = 0;
  activeFetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ result: [1, 300] }), { status: 200 });
  };

  const response = await POST(createQuoteRequest());
  const body = await response.json();

  assert.equal(response.status, 422);
  assert.match(body.error, /missing valid package details/i);
  assert.equal(fetchCalls, 1, 'the Shiprocket serviceability endpoint must not be reached');
});

function configureProdEnv() {
  process.env.NODE_ENV = 'production';
  process.env.UPSTASH_REDIS_REST_URL = 'https://secret-upstash-host.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'secret-upstash-token-xyz';
  process.env.SHIPROCKET_EMAIL = 'shiprocket@secret.test';
  process.env.SHIPROCKET_PASSWORD = 'secret-shiprocket-password';
  process.env.SHIPROCKET_RATE_LOOKUPS_ENABLED = 'true';
}

function assertNoSensitiveLeak(text) {
  for (const sensitive of [
    'secret-upstash-host',
    'secret-upstash-token-xyz',
    'customer-secret-uid',
    'customer@secret.test',
    'addr-secret-1',
    '42 Secret Lane',
    '302001',
    '302002',
    '9876543210',
    'shiprocket@secret.test',
    'secret-shiprocket-password',
  ]) {
    assert.equal(text.includes(sensitive), false, `Must not leak ${sensitive}`);
  }
}

test('logs sanitized per_user_rate_limit diagnostic without leaking secrets or PII', async () => {
  setupQuoteFirestore();
  configureProdEnv();
  const logs = [];
  mock.method(console, 'error', (...args) => logs.push(args.map(String).join(' ')));
  activeFetch = async () => new Response(JSON.stringify({ error: 'ERR syntax error' }), { status: 400 });

  const response = await POST(createQuoteRequest());
  const body = await response.json();

  assert.equal(response.status, 503);
  assert.deepEqual(body, { error: 'Shipping estimates are temporarily unavailable. Please retry later.' });
  assert.equal(logs.length, 1);
  const entry = JSON.parse(logs[0]);
  assert.equal(entry.event, 'shipping_quote_503');
  assert.equal(entry.stage, 'per_user_rate_limit');
  assert.equal(entry.errorCategory, 'http_error');
  assert.equal(entry.providerHttpStatus, 400);
  assert.equal(entry.errorCode, 'REDIS_ERR_SYNTAX');
  assert.equal(entry.reachedShiprocketServiceability, false);
  assert.equal(entry.shiprocketHttpCallAttempted, false);
  assert.equal(entry.hasUpstashUrl, true);
  assert.equal(entry.hasUpstashToken, true);
  assertNoSensitiveLeak(logs[0]);
  assertNoSensitiveLeak(JSON.stringify(body));
});

test('logs sanitized per_user_concurrency_lease diagnostic when rate limit passes but lease fails', async () => {
  setupQuoteFirestore();
  configureProdEnv();
  const logs = [];
  mock.method(console, 'error', (...args) => logs.push(args.map(String).join(' ')));
  let upstashCalls = 0;
  activeFetch = async (url) => {
    assert.equal(String(url), 'https://secret-upstash-host.upstash.io');
    upstashCalls += 1;
    if (upstashCalls === 1) return new Response(JSON.stringify({ result: [1, 300] }), { status: 200 });
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  };

  const response = await POST(createQuoteRequest());
  const body = await response.json();

  assert.equal(response.status, 503);
  assert.deepEqual(body, { error: 'Shipping estimates are temporarily unavailable. Please retry later.' });
  assert.equal(logs.length, 1);
  const entry = JSON.parse(logs[0]);
  assert.equal(entry.stage, 'per_user_concurrency_lease');
  assert.equal(entry.errorCategory, 'http_error');
  assert.equal(entry.providerHttpStatus, 401);
  assert.equal(entry.errorCode, 'UPSTASH_UNAUTHORIZED');
  assert.equal(entry.reachedShiprocketServiceability, false);
  assert.equal(entry.shiprocketHttpCallAttempted, false);
  assert.equal(entry.parcelCount, 1);
  assertNoSensitiveLeak(logs[0]);
});

test('logs sanitized global_provider_rate_limit diagnostic when Shiprocket serviceability hook fails', async () => {
  setupQuoteFirestore();
  configureProdEnv();
  const logs = [];
  mock.method(console, 'error', (...args) => logs.push(args.map(String).join(' ')));
  let upstashCalls = 0;
  activeFetch = async (url) => {
    const target = String(url);
    if (target.endsWith('/auth/login')) {
      return new Response(JSON.stringify({ token: 'eyJhbGciOiJub25lIn0.eyJleHAiOjk5OTk5OTk5OTl9.' }), { status: 200 });
    }
    if (target === 'https://secret-upstash-host.upstash.io') {
      upstashCalls += 1;
      if (upstashCalls === 1) return new Response(JSON.stringify({ result: [1, 300] }), { status: 200 });
      if (upstashCalls === 2) return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
      if (upstashCalls === 3) return new Response(JSON.stringify({ error: 'ERR max daily request limit exceeded' }), { status: 429 });
      return new Response(JSON.stringify({ result: 1 }), { status: 200 });
    }
    throw new Error(`Unexpected fetch to ${target}`);
  };

  const response = await POST(createQuoteRequest());
  const body = await response.json();

  assert.equal(response.status, 503);
  assert.deepEqual(body, { error: 'Shipping estimates are temporarily unavailable. Please retry later.' });
  assert.equal(logs.length, 1);
  const entry = JSON.parse(logs[0]);
  assert.equal(entry.stage, 'global_provider_rate_limit');
  assert.equal(entry.errorCategory, 'http_error');
  assert.equal(entry.providerHttpStatus, 429);
  assert.equal(entry.errorCode, 'UPSTASH_QUOTA_EXCEEDED');
  assert.equal(entry.reachedShiprocketServiceability, true);
  assert.equal(entry.shiprocketHttpCallAttempted, false);
  assert.equal(entry.parcelCount, 1);
  assertNoSensitiveLeak(logs[0]);
});
