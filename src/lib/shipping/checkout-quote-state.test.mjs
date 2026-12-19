import test from 'node:test';
import assert from 'node:assert/strict';
import { isShippingQuoteReady } from '@/lib/shipping/checkout-quote-state';

const quote = { expiresAt: '2026-12-05T12:15:00.000Z' };

test('checkout requires an available current shipping quote', () => {
  assert.equal(isShippingQuoteReady(null, false, false, false, Date.parse('2026-12-05T12:00:00.000Z')), false);
  assert.equal(isShippingQuoteReady(quote, true, false, false, Date.parse('2026-12-05T12:00:00.000Z')), false);
  assert.equal(isShippingQuoteReady(quote, false, false, false, Date.parse('2026-12-05T12:00:00.000Z')), true);
});

test('expired and malformed quotes cannot enable checkout', () => {
  assert.equal(isShippingQuoteReady(quote, false, false, false, Date.parse('2026-12-05T12:15:00.000Z')), false);
  assert.equal(isShippingQuoteReady({ expiresAt: 'invalid' }, false, false, false), false);
});

test('a local test estimate can never authorize checkout or payment', () => {
  assert.equal(isShippingQuoteReady({ ...quote, testEstimate: true }, false, false, false), false);
});

test('a changed quote requires explicit customer review', () => {
  assert.equal(isShippingQuoteReady(quote, false, true, false, Date.parse('2026-12-05T12:00:00.000Z')), false);
  assert.equal(isShippingQuoteReady(quote, false, true, true, Date.parse('2026-12-05T12:00:00.000Z')), true);
});
