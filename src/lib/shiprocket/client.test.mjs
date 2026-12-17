import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const { ShiprocketClient, ShiprocketError } = await import('@/lib/shiprocket/client');
const { ShippingQuoteLimitError } = await import('@/lib/shipping/quote-request-control.ts');
Module._resolveFilename = originalResolveFilename;

const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('Shiprocket client authenticates once and caches the token for safe reads', async () => {
  let logins = 0;
  let calls = 0;
  const fetcher = async (input) => {
    const url = String(input);
    if (url.endsWith('/auth/login')) { logins += 1; return response({ token: 'unit-test-token' }); }
    calls += 1; return response({ data: [] });
  };
  const client = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake', operationsEnabled: false }, fetcher);
  await client.getPickupLocations();
  await client.getPickupLocations();
  assert.equal(logins, 1);
  assert.equal(calls, 2);
});

test('Shiprocket mutations remain disabled unless explicitly enabled', async () => {
  let calls = 0;
  const client = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake' }, async () => { calls += 1; return response({}); });
  await assert.rejects(client.createOrder({}), (error) => error instanceof ShiprocketError && error.code === 'operation_disabled');
  assert.equal(calls, 0);
});

test('prepaid rate lookup is an authenticated GET with cod=0 and a separate default-off gate', async () => {
  let calls = 0;
  const paths = [];
  const fetcher = async (input, init) => {
    const url = String(input);
    paths.push({ url, method: init?.method });
    if (url.endsWith('/auth/login')) return response({ token: 'unit-test-token' });
    calls += 1;
    return response({ status: 200, data: { available_courier_companies: [] } });
  };
  const disabled = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake', operationsEnabled: false }, fetcher);
  await assert.rejects(disabled.getCourierServiceability({
    pickup_postcode: '302001', delivery_postcode: '110001', cod: 0,
    weight: '0.5', length: 10, breadth: 8, height: 4,
  }), (error) => error instanceof ShiprocketError && error.code === 'rate_lookup_disabled');
  assert.equal(paths.length, 0);

  const enabled = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake', operationsEnabled: false, rateLookupsEnabled: true }, fetcher, Date.now, async () => {});
  await enabled.getCourierServiceability({
    pickup_postcode: '302001', delivery_postcode: '110001', cod: 0,
    weight: '0.5', length: 10, breadth: 8, height: 4,
  });
  assert.equal(calls, 1);
  assert.equal(paths.at(-1).method, 'GET');
  const query = new URL(paths.at(-1).url).searchParams;
  assert.equal(query.get('cod'), '0');
  assert.equal(query.get('pickup_postcode'), '302001');
  assert.equal(query.get('delivery_postcode'), '110001');
  assert.equal(query.get('weight'), '0.5');
  assert.equal(query.get('length'), '10');
  assert.equal(query.get('breadth'), '8');
  assert.equal(query.get('height'), '4');
  await assert.rejects(enabled.createOrder({}), (error) => error instanceof ShiprocketError && error.code === 'operation_disabled');
  assert.equal(calls, 1);
});

test('read-only rate lookup enforces its request timeout deterministically and reports no raw provider error', async () => {
  const immediateTimers = {
    setTimeout(callback) { callback(); return 1; },
    clearTimeout() {},
  };
  const fetcher = async (input, init) => {
    if (String(input).endsWith('/auth/login')) return response({ token: 'unit-test-token' });
    if (init.signal.aborted) throw new Error('aborted');
    return response({ data: [] });
  };
  const client = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake', rateLookupsEnabled: true, timeoutMs: 1000 }, fetcher, Date.now, async () => {}, immediateTimers);
  await assert.rejects(client.getCourierServiceability({
    pickup_postcode: '302001', delivery_postcode: '110001', cod: 0,
    weight: '0.5', length: 10, breadth: 8, height: 4,
  }), (error) => error instanceof ShiprocketError && error.code === 'timeout' && !error.message.includes('aborted'));
});

test('read-only rate lookup observes the request-wide deadline before its per-call timeout', async () => {
  let calls = 0;
  const client = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake', rateLookupsEnabled: true, timeoutMs: 5000 }, async () => { calls += 1; return response({}); }, () => 1000, async () => {});
  await assert.rejects(client.getCourierServiceability({
    pickup_postcode: '302001', delivery_postcode: '110001', cod: 0,
    weight: '0.5', length: 10, breadth: 8, height: 4,
  }, { deadlineAt: 999 }), (error) => error instanceof ShiprocketError && error.code === 'timeout');
  assert.equal(calls, 0);
});

test('ambiguous provider mutation failures are not automatically retried', async () => {
  const paths = [];
  const fetcher = async (input) => {
    const url = String(input); paths.push(url);
    if (url.endsWith('/auth/login')) return response({ token: 'unit-test-token' });
    return response({ error: 'unauthorized' }, 401);
  };
  const client = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake', operationsEnabled: true }, fetcher);
  await assert.rejects(client.assignAwb(12), (error) => error instanceof ShiprocketError && error.code === 'authentication');
  assert.equal(paths.filter((url) => url.endsWith('/auth/login')).length, 1);
  assert.equal(paths.filter((url) => url.endsWith('/courier/assign/awb')).length, 1);
});

test('invalid tracking references are rejected before network access', async () => {
  let calls = 0;
  const client = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake' }, async () => { calls += 1; return response({}); });
  await assert.rejects(client.getTrackingByAwb('bad/awb'), ShiprocketError);
  assert.equal(calls, 0);
});

test('missing credentials fail without attempting provider access', async () => {
  let calls = 0;
  const client = new ShiprocketClient({}, async () => { calls += 1; return response({}); });
  await assert.rejects(client.getPickupLocations(), (error) => error instanceof ShiprocketError && error.code === 'configuration');
  assert.equal(calls, 0);
});

test('safe GET refreshes an expired provider token once after 401', async () => {
  let logins = 0;
  let reads = 0;
  const fetcher = async (input) => {
    const url = String(input);
    if (url.endsWith('/auth/login')) { logins += 1; return response({ token: `token-${logins}` }); }
    reads += 1;
    return reads === 1 ? response({}, 401) : response({ data: [] });
  };
  const client = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake' }, fetcher);
  await client.getPickupLocations();
  assert.equal(logins, 2);
  assert.equal(reads, 2);
});

const serviceabilityInput = {
  pickup_postcode: '302001', delivery_postcode: '110001', cod: 0,
  weight: '0.5', length: 10, breadth: 8, height: 4,
};

test('each outbound serviceability request consumes exactly one global quota unit', async () => {
  let quotaCalls = 0;
  let requests = 0;
  const client = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake', rateLookupsEnabled: true }, async (input) => {
    if (String(input).endsWith('/auth/login')) return response({ token: 'unit-test-token' });
    requests += 1;
    return response({ status: 200, data: { available_courier_companies: [] } });
  }, Date.now, async () => { quotaCalls += 1; });
  await client.getCourierServiceability(serviceabilityInput);
  assert.equal(requests, 1);
  assert.equal(quotaCalls, 1);
});

test('a 401 retry is separately charged and repeated 401 stops after one retry', async () => {
  let quotaCalls = 0;
  let requests = 0;
  let logins = 0;
  const client = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake', rateLookupsEnabled: true }, async (input) => {
    const url = String(input);
    if (url.endsWith('/auth/login')) return response({ token: `token-${++logins}` });
    requests += 1;
    return response({}, 401);
  }, Date.now, async () => { quotaCalls += 1; });
  await assert.rejects(client.getCourierServiceability(serviceabilityInput), (error) => error instanceof ShiprocketError && error.code === 'provider' && error.status === 401);
  assert.equal(requests, 2);
  assert.equal(quotaCalls, 2);
  assert.equal(logins, 2);
});

test('quota exhaustion on a 401 retry prevents the second provider request and propagates fail-closed status', async () => {
  let quotaCalls = 0;
  let requests = 0;
  let logins = 0;
  const client = new ShiprocketClient({ email: 'test@example.invalid', password: 'fake', rateLookupsEnabled: true }, async (input) => {
    const url = String(input);
    if (url.endsWith('/auth/login')) return response({ token: `token-${++logins}` });
    requests += 1;
    return response({}, 401);
  }, Date.now, async () => {
      quotaCalls += 1;
      if (quotaCalls === 2) throw new ShippingQuoteLimitError(503, 60, 'rate limit unavailable');
  });
  await assert.rejects(client.getCourierServiceability(serviceabilityInput), (error) => error instanceof ShippingQuoteLimitError && error.status === 503);
  assert.equal(requests, 1);
  assert.equal(quotaCalls, 2);
  assert.equal(logins, 2);
});
