import test from 'node:test';
import assert from 'node:assert/strict';
import { assertShippingQuoteDeadline, awaitShippingQuoteOperation, ShippingQuoteDeadlineError } from './deadline.ts';

test('an expired deadline prevents starting a database operation', async () => {
  let started = false;
  await assert.rejects(
    awaitShippingQuoteOperation(async () => { started = true; return 'quote'; }, 10, () => 10),
    ShippingQuoteDeadlineError,
  );
  assert.equal(started, false);
});

test('a slow database read times out without exposing its late result as a quote', async () => {
  let finishRead;
  const read = new Promise((resolve) => { finishRead = resolve; });
  let timedOut;
  const waiting = awaitShippingQuoteOperation(() => read, 1000, () => 0, (callback) => {
    timedOut = callback;
    return 1;
  }, () => {});
  timedOut();
  await assert.rejects(waiting, ShippingQuoteDeadlineError);
  finishRead({ totalShippingAmount: 0 });
  await Promise.resolve();
});

test('deadline checks can be repeated immediately before starting provider work', () => {
  assert.throws(() => assertShippingQuoteDeadline(20, 20), ShippingQuoteDeadlineError);
  assert.doesNotThrow(() => assertShippingQuoteDeadline(21, 20));
});
