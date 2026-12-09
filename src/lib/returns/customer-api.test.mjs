import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchCustomerReturns, submitCustomerReturn, CustomerReturnApiError } from '@/lib/returns/customer-api';

test('empty customer history is represented as an empty list', async () => {
  const result = await fetchCustomerReturns(async (url, init) => {
    assert.equal(url, '/api/returns');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    return Response.json({ returns: [] });
  });
  assert.deepEqual(result, []);
});

test('submission sends only customer-selected reason, description and unit indexes with idempotency key', async () => {
  let requests = 0;
  const fetcher = async (url, init) => {
    requests += 1;
    assert.equal(url, '/api/orders/order-1/returns');
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.headers['Idempotency-Key'], 'same-request-key-123');
    const body = JSON.parse(init.body);
    assert.deepEqual(body, { reasonCode: 'wrong_item', description: 'Different product arrived', items: [{ itemId: 'item_000001', unitIndexes: [0, 2] }] });
    for (const forbidden of ['customerId', 'state', 'eligible', 'deliveryTimestamp', 'refundAmount', 'acceptedAt']) assert.equal(forbidden in body, false);
    return Response.json({ returnId: 'a'.repeat(64), state: 'evidence_review', manualReview: true, message: 'Received for review', duplicate: false }, { status: 202 });
  };
  const payload = { reasonCode: 'wrong_item', description: 'Different product arrived', items: [{ itemId: 'item_000001', unitIndexes: [0, 2] }] };
  await submitCustomerReturn('order-1', payload, 'same-request-key-123', fetcher);
  await submitCustomerReturn('order-1', payload, 'same-request-key-123', fetcher);
  assert.equal(requests, 2);
});

test('API errors remain visible and transport failures are marked uncertain for safe retry', async () => {
  await assert.rejects(
    submitCustomerReturn('order-1', { reasonCode: 'damaged', items: [{ itemId: 'item_000001', unitIndexes: [0] }] }, 'request-key-12345', async () => Response.json({ error: 'Selection is ineligible.' }, { status: 409 })),
    (error) => error instanceof CustomerReturnApiError && error.status === 409 && !error.uncertain && /ineligible/.test(error.message),
  );
  await assert.rejects(
    submitCustomerReturn('order-1', { reasonCode: 'damaged', items: [{ itemId: 'item_000001', unitIndexes: [0] }] }, 'request-key-12345', async () => { throw new Error('offline'); }),
    (error) => error instanceof CustomerReturnApiError && error.uncertain && /Return History/.test(error.message),
  );
});
