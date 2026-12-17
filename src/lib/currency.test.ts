import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BASE_CURRENCY,
  DEFAULT_REGION_CODE,
  EXCHANGE_RATE_MAX_AGE_MS,
  formatConvertedCurrency,
  getRegion,
  normalizeExchangeRateSnapshot,
} from './currency';

test('resolves supported regions and currencies', () => {
  assert.equal(getRegion('US').currency, 'USD');
  assert.equal(DEFAULT_REGION_CODE, 'IN');
  assert.equal(getRegion('missing').currency, 'INR');
});

test('converts an INR base amount using the supplied rate', () => {
  assert.equal(formatConvertedCurrency(1000, 'USD', 0.01, 'en-US'), '$10.00');
  assert.equal(formatConvertedCurrency(1000, 'INR', 1, 'en-IN'), new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(1000));
});

const now = Date.parse('2026-12-02T12:00:00.000Z');
const validSnapshot = {
  base: BASE_CURRENCY,
  rates: { INR: 1, GBP: 0.009, EUR: 0.011, AED: 0.044 },
  asOf: '2026-12-02T00:00:00.000Z',
  fetchedAt: new Date(now).toISOString(),
};

test('uses a valid foreign-currency rate from a fresh snapshot', () => {
  const snapshot = normalizeExchangeRateSnapshot(validSnapshot, now);
  assert.equal(snapshot.rates.GBP, 0.009);
  assert.equal(formatConvertedCurrency(1000, 'GBP', snapshot.rates.GBP, 'en-GB'), new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(9));
  assert.equal(snapshot.asOf, validSnapshot.asOf);
});

test('does not convert with a missing foreign-currency rate', () => {
  const snapshot = normalizeExchangeRateSnapshot({ ...validSnapshot, rates: { INR: 1 } }, now);
  assert.equal(snapshot.rates.GBP, undefined);
  assert.equal(formatConvertedCurrency(1234.56, 'GBP', snapshot.rates.GBP ?? 0, 'en-GB'), new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(1234.56));
});

test('exchange-rate provider failure returns only a safe INR fallback', () => {
  const snapshot = normalizeExchangeRateSnapshot({
    base: BASE_CURRENCY,
    rates: { INR: 1 },
    asOf: null,
    fallback: true,
  }, now);
  assert.deepEqual(snapshot.rates, { INR: 1 });
  assert.equal(snapshot.asOf, null);
  assert.equal(formatConvertedCurrency(1000, 'AED', 0, 'en-AE'), new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(1000));
});

test('uses valid cached rates within the existing 25-hour cache window', () => {
  const cached = {
    ...validSnapshot,
    fetchedAt: new Date(now - EXCHANGE_RATE_MAX_AGE_MS).toISOString(),
  };
  assert.equal(normalizeExchangeRateSnapshot(cached, now).rates.GBP, 0.009);
});

test('rejects stale, invalid, and untrusted rate snapshots', () => {
  const stale = { ...validSnapshot, fetchedAt: new Date(now - EXCHANGE_RATE_MAX_AGE_MS - 1).toISOString() };
  const invalidRate = { ...validSnapshot, rates: { INR: 1, GBP: -0.009 } };
  const missingTimestamp = { ...validSnapshot, fetchedAt: undefined };

  assert.deepEqual(normalizeExchangeRateSnapshot(stale, now).rates, { INR: 1 });
  assert.equal(normalizeExchangeRateSnapshot(invalidRate, now).rates.GBP, undefined);
  assert.deepEqual(normalizeExchangeRateSnapshot(missingTimestamp, now).rates, { INR: 1 });
});

test('uses each currency default minor-unit precision', () => {
  assert.equal(formatConvertedCurrency(12.345, 'INR', 1, 'en-IN'), new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(12.345));
  assert.equal(formatConvertedCurrency(12.345, 'JPY', 1, 'ja-JP'), new Intl.NumberFormat('ja-JP', { style: 'currency', currency: 'JPY' }).format(12.345));
  assert.equal(formatConvertedCurrency(12.345, 'EUR', 1, 'de-DE'), new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(12.345));
});

test('shipping estimates display in the selected currency while their authoritative value remains INR', () => {
  const persistedShippingAmountINR = 75.25;
  assert.equal(formatConvertedCurrency(persistedShippingAmountINR, 'INR', 1, 'en-IN'), new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(75.25));
  assert.equal(formatConvertedCurrency(persistedShippingAmountINR, 'GBP', 0.009, 'en-GB'), new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(0.67725));
  assert.equal(persistedShippingAmountINR, 75.25);
});
