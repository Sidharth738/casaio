import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { acquireProductionConcurrencyLease, consumeProductionRateLimit, consumeRateLimit, releaseProductionConcurrencyLease } from './rate-limit.ts';
import { consumeShippingProviderCallLimit, consumeShippingQuoteRequestLimit } from '../shipping/quote-request-control.ts';

const networkBlockedFetch = async () => {
  throw new Error('External network access is disabled in rate-limit tests.');
};
globalThis.fetch = networkBlockedFetch;

function assertEvalRequest(call, expectedBody) {
  assert.equal(call.url, 'https://rate-limit.test');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(Object.fromEntries(new Headers(call.init.headers)), {
    authorization: 'Bearer test-token',
    'content-type': 'application/json',
  });
  assert.deepEqual(JSON.parse(call.init.body), expectedBody);
  assert.equal(call.init.signal instanceof AbortSignal, true);
}

test('rate limiter rejects requests after the configured quota', () => {
  const first = consumeRateLimit('test-key', 2, 1000, 1000);
  const second = consumeRateLimit('test-key', 2, 1000, 1001);
  const third = consumeRateLimit('test-key', 2, 1000, 1002);
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, true);
  assert.equal(third.allowed, false);
  assert.equal(third.retryAfterSeconds, 1);
});

test('rate limiter resets after the window', () => {
  const result = consumeRateLimit('reset-key', 1, 1000, 2000);
  assert.equal(result.allowed, true);
  assert.equal(consumeRateLimit('reset-key', 1, 1000, 2999).allowed, false);
  assert.equal(consumeRateLimit('reset-key', 1, 1000, 3000).allowed, true);
});

test('production limiter fails closed when distributed configuration is missing', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousRequired = process.env.REQUIRE_DISTRIBUTED_RATE_LIMIT;
  const previousUrl = process.env.UPSTASH_REDIS_REST_URL;
  const previousToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  let fetchCalled = false;
  globalThis.fetch = async () => { fetchCalled = true; throw new Error('Unexpected fetch'); };
  process.env.NODE_ENV = 'production';
  delete process.env.REQUIRE_DISTRIBUTED_RATE_LIMIT;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  try {
    const result = await consumeProductionRateLimit('missing-provider', 1, 60);
    assert.equal(result.available, false);
    assert.equal(result.allowed, false);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = networkBlockedFetch;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousRequired === undefined) delete process.env.REQUIRE_DISTRIBUTED_RATE_LIMIT;
    else process.env.REQUIRE_DISTRIBUTED_RATE_LIMIT = previousRequired;
    if (previousUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = previousUrl;
    if (previousToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = previousToken;
  }
});

test('production limiter accepts a valid Lua result and enforces the returned count', async () => {
  const previous = { node: process.env.NODE_ENV, url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN };
  process.env.NODE_ENV = 'production';
  process.env.UPSTASH_REDIS_REST_URL = 'https://rate-limit.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  globalThis.fetch = async (_input, init) => {
    assert.match(init.body, /INCR/);
    assert.match(init.body, /EXPIRE/);
    return new Response(JSON.stringify({ result: [2, 59] }), { status: 200 });
  };
  try {
    const result = await consumeProductionRateLimit('valid-result', 2, 60);
    assert.deepEqual(result, { allowed: true, retryAfterSeconds: 60, available: true });
  } finally {
    globalThis.fetch = networkBlockedFetch;
    if (previous.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.node;
    if (previous.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = previous.url;
    if (previous.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = previous.token;
  }
});

test('production limiter fails closed for malformed, expired, and provider-error responses', async () => {
  const previous = { node: process.env.NODE_ENV, url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN };
  process.env.NODE_ENV = 'production';
  process.env.UPSTASH_REDIS_REST_URL = 'https://rate-limit.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  for (const response of [
    new Response('{"result":["not-a-count",59]}', { status: 200 }),
    new Response('{"result":[1,0]}', { status: 200 }),
    new Response('{"error":"script failed"}', { status: 200 }),
    new Response('upstream failure', { status: 503 }),
  ]) {
    globalThis.fetch = async () => response.clone();
    const result = await consumeProductionRateLimit('invalid-result', 2, 60);
    assert.equal(result.available, false);
    assert.equal(result.allowed, false);
  }
  globalThis.fetch = async () => { throw new Error('timeout'); };
  try {
    const result = await consumeProductionRateLimit('timeout-result', 2, 60);
    assert.equal(result.available, false);
    assert.equal(result.allowed, false);
  } finally {
    globalThis.fetch = networkBlockedFetch;
    if (previous.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.node;
    if (previous.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = previous.url;
    if (previous.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = previous.token;
  }
});

test('distributed concurrency lease acquires atomically and releases only for its token', async () => {
  const env = { NODE_ENV: 'production', UPSTASH_REDIS_REST_URL: 'https://rate-limit.test', UPSTASH_REDIS_REST_TOKEN: 'test-token' };
  const calls = [];
  const fetchImpl = async (_url, init) => {
    calls.push(init.body);
    return new Response(JSON.stringify({ result: calls.length === 1 ? 'OK' : calls.length === 2 ? null : 1 }), { status: 200 });
  };
  assert.deepEqual(await acquireProductionConcurrencyLease('user-key', 'token-a', 125, env, fetchImpl), { acquired: true, available: true });
  assert.deepEqual(await acquireProductionConcurrencyLease('user-key', 'token-b', 125, env, fetchImpl), { acquired: false, available: true });
  assert.equal(await releaseProductionConcurrencyLease('user-key', 'token-a', env, fetchImpl), true);
  assert.match(calls[0], /'NX'/);
  assert.match(calls[2], /ARGV\[1\]/);
});

test('all shipping rate-limit and lease operations serialize flat EVAL commands at the REST base URL', async () => {
  const previous = {
    node: process.env.NODE_ENV,
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
  };
  process.env.NODE_ENV = 'production';
  process.env.UPSTASH_REDIS_REST_URL = 'https://rate-limit.test/';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const result = calls.length === 1 ? [1, 300] : [1, 60];
    return new Response(JSON.stringify({ result }), { status: 200 });
  };

  try {
    const userId = 'customer-123';
    const userHash = createHash('sha256').update(userId).digest('hex');
    await consumeShippingQuoteRequestLimit(userId);
    assert.equal(calls.length, 1);
    await consumeShippingProviderCallLimit();
    assert.equal(calls.length, 2);

    const env = {
      NODE_ENV: 'production',
      UPSTASH_REDIS_REST_URL: 'https://rate-limit.test/',
      UPSTASH_REDIS_REST_TOKEN: 'test-token',
    };
    let leaseCall;
    const leaseFetch = async (url, init) => {
      leaseCall = { url: String(url), init };
      return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
    };
    assert.deepEqual(await acquireProductionConcurrencyLease('user-hash', 'lease-token', 125, env, leaseFetch), {
      acquired: true, available: true,
    });
    let releaseCall;
    const releaseFetch = async (url, init) => {
      releaseCall = { url: String(url), init };
      return new Response(JSON.stringify({ result: 1 }), { status: 200 });
    };
    assert.equal(await releaseProductionConcurrencyLease('user-hash', 'lease-token', env, releaseFetch), true);

    assertEvalRequest(calls[0], [
      'EVAL',
      "local count = redis.call('INCR', KEYS[1]); if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; local ttl = redis.call('TTL', KEYS[1]); return {count, ttl}",
      1,
      `casaio:ratelimit:shipping-quote-user:${userHash}`,
      '300',
    ]);
    assertEvalRequest(calls[1], [
      'EVAL',
      "local count = redis.call('INCR', KEYS[1]); if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; local ttl = redis.call('TTL', KEYS[1]); return {count, ttl}",
      1,
      'casaio:ratelimit:shiprocket-serviceability-global',
      '60',
    ]);
    assertEvalRequest(leaseCall, [
      'EVAL',
      "return redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2])",
      1,
      'casaio:lease:user-hash',
      'lease-token',
      '125',
    ]);
    assertEvalRequest(releaseCall, [
      'EVAL',
      "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
      1,
      'casaio:lease:user-hash',
      'lease-token',
    ]);
  } finally {
    globalThis.fetch = networkBlockedFetch;
    if (previous.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.node;
    if (previous.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = previous.url;
    if (previous.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = previous.token;
  }
});

test('Redis arity errors keep distributed rate limits and leases fail-closed', async () => {
  const previous = {
    node: process.env.NODE_ENV,
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
  };
  process.env.NODE_ENV = 'production';
  process.env.UPSTASH_REDIS_REST_URL = 'https://rate-limit.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  const redisErrorFetch = async () => new Response(
    JSON.stringify({ error: "ERR wrong number of arguments for 'eval' command" }),
    { status: 400 },
  );

  try {
    globalThis.fetch = redisErrorFetch;
    const rate = await consumeProductionRateLimit('redis-arity', 5, 300);
    assert.deepEqual(rate, { allowed: false, retryAfterSeconds: 60, available: false });

    const env = {
      NODE_ENV: 'production',
      UPSTASH_REDIS_REST_URL: 'https://rate-limit.test',
      UPSTASH_REDIS_REST_TOKEN: 'test-token',
    };
    const lease = await acquireProductionConcurrencyLease('arity-lease', 'token', 125, env, redisErrorFetch);
    assert.deepEqual(lease, { acquired: false, available: false });
    assert.equal(await releaseProductionConcurrencyLease('arity-lease', 'token', env, redisErrorFetch), false);
  } finally {
    globalThis.fetch = networkBlockedFetch;
    if (previous.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.node;
    if (previous.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = previous.url;
    if (previous.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = previous.token;
  }
});

test('distributed concurrency lease fails closed when Upstash is unavailable in production', async () => {
  const env = { NODE_ENV: 'production' };
  let leaseDiagnostic;
  const acquired = await acquireProductionConcurrencyLease(
    'user-key',
    'token-a',
    125,
    env,
    async () => { throw new Error('offline'); },
    { onFailure: (diag) => { leaseDiagnostic = diag; } },
  );
  const released = await releaseProductionConcurrencyLease('user-key', 'token-a', env, async () => { throw new Error('offline'); });
  assert.deepEqual(acquired, { acquired: false, available: false });
  assert.equal(released, false);
  assert.deepEqual(leaseDiagnostic, {
    operation: 'concurrency_lease_acquire',
    errorCategory: 'missing_configuration',
    httpStatus: null,
    errorCode: 'MISSING_URL_AND_TOKEN',
    requireDistributed: true,
    hasUrl: false,
    hasToken: false,
  });
});

test('production rate limiter and lease emit sanitized diagnostics on HTTP, payload, and timeout failures', async () => {
  const previous = { node: process.env.NODE_ENV, url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN };
  process.env.NODE_ENV = 'production';
  process.env.UPSTASH_REDIS_REST_URL = 'https://secret-redis.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'super-secret-upstash-token';
  const diagnostics = [];

  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'ERR syntax error near secret-redis.example.test' }), { status: 400 });
    await consumeProductionRateLimit('diag-key', 2, 60, { onFailure: (diag) => diagnostics.push(diag) });

    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    await consumeProductionRateLimit('diag-key', 2, 60, { onFailure: (diag) => diagnostics.push(diag) });

    globalThis.fetch = async () => { throw new DOMException('timed out', 'TimeoutError'); };
    await consumeProductionRateLimit('diag-key', 2, 60, { onFailure: (diag) => diagnostics.push(diag) });

    const leaseDiagnostics = [];
    await acquireProductionConcurrencyLease(
      'diag-lease',
      'token-1',
      125,
      process.env,
      async () => new Response(JSON.stringify({ error: 'ERR max daily request limit exceeded' }), { status: 429 }),
      { onFailure: (diag) => leaseDiagnostics.push(diag) },
    );

    assert.deepEqual(diagnostics, [
      {
        operation: 'rate_limit',
        errorCategory: 'http_error',
        httpStatus: 400,
        errorCode: 'REDIS_ERR_SYNTAX',
        requireDistributed: true,
        hasUrl: true,
        hasToken: true,
      },
      {
        operation: 'rate_limit',
        errorCategory: 'http_error',
        httpStatus: 401,
        errorCode: 'UPSTASH_UNAUTHORIZED',
        requireDistributed: true,
        hasUrl: true,
        hasToken: true,
      },
      {
        operation: 'rate_limit',
        errorCategory: 'timeout',
        httpStatus: null,
        errorCode: 'TimeoutError',
        requireDistributed: true,
        hasUrl: true,
        hasToken: true,
      },
    ]);
    assert.deepEqual(leaseDiagnostics, [
      {
        operation: 'concurrency_lease_acquire',
        errorCategory: 'http_error',
        httpStatus: 429,
        errorCode: 'UPSTASH_QUOTA_EXCEEDED',
        requireDistributed: true,
        hasUrl: true,
        hasToken: true,
      },
    ]);

    const serialized = JSON.stringify({ diagnostics, leaseDiagnostics });
    assert.equal(serialized.includes('secret-redis.example.test'), false);
    assert.equal(serialized.includes('super-secret-upstash-token'), false);
  } finally {
    globalThis.fetch = networkBlockedFetch;
    if (previous.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.node;
    if (previous.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = previous.url;
    if (previous.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = previous.token;
  }
});
