import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeShippingProviderCallLimit, consumeShippingQuoteRequestLimit, ShippingQuoteLimitError } from './quote-request-control.ts';

test('shipping quote requests use a per-user distributed bucket without exposing the user ID', async () => {
  let seen;
  await consumeShippingQuoteRequestLimit('customer-secret-id', async (...args) => {
    seen = args;
    return { allowed: true, available: true, retryAfterSeconds: 300 };
  });
  assert.match(seen[0], /^shipping-quote-user:[a-f0-9]{64}$/);
  assert.equal(seen[0].includes('customer-secret-id'), false);
  assert.equal(seen[1], 5);
  assert.equal(seen[2], 300);
});

test('the aggregate budget charges one unit for each provider lookup and fails closed when unavailable', async () => {
  let seen;
  await consumeShippingProviderCallLimit(async (...args) => {
    seen = args;
    return { allowed: true, available: true, retryAfterSeconds: 60 };
  });
  assert.deepEqual(seen, ['shiprocket-serviceability-global', 120, 60]);
  await assert.rejects(
    consumeShippingProviderCallLimit(async () => ({ allowed: false, available: false, retryAfterSeconds: 60 })),
    (error) => error instanceof ShippingQuoteLimitError && error.status === 503,
  );
});

test('per-user and aggregate quotas return retryable 429 responses after limits are reached', async () => {
  for (const consume of [
    () => consumeShippingQuoteRequestLimit('user-1', async () => ({ allowed: false, available: true, retryAfterSeconds: 42 })),
    () => consumeShippingProviderCallLimit(async () => ({ allowed: false, available: true, retryAfterSeconds: 17 })),
  ]) {
    await assert.rejects(consume(), (error) => error instanceof ShippingQuoteLimitError && error.status === 429 && error.retryAfterSeconds > 0);
  }
});
