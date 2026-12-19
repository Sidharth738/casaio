import test from 'node:test';
import assert from 'node:assert/strict';
import { PRODUCT_SHIPPING_READINESS_ENDPOINT, requestProductShippingReadiness } from './readiness-request';

const response = (ok, payload) => ({ ok, json: async () => payload });
const readinessResponse = (summary) => response(true, { readiness: { productA: summary } });

test('readiness request uses no-store and rejects failed API responses', async () => {
  const calls = [];
  const fetchMock = async (...args) => {
    calls.push(args);
    return response(false, { error: 'private server detail must not reach the UI' });
  };

  await assert.rejects(requestProductShippingReadiness(fetchMock), /readiness check failed/i);
  assert.deepEqual(calls, [[PRODUCT_SHIPPING_READINESS_ENDPOINT, { cache: 'no-store' }]]);
});

test('retry after a failed request can load a later successful response', async () => {
  const replies = [
    response(false, { error: 'temporary server failure' }),
    response(true, { readiness: { productA: { status: 'shipping_ready', reasons: [], packageDetailsComplete: true } } }),
  ];
  let calls = 0;
  const fetchMock = async () => {
    calls += 1;
    return replies.shift();
  };

  await assert.rejects(requestProductShippingReadiness(fetchMock));
  const readiness = await requestProductShippingReadiness(fetchMock);
  assert.equal(calls, 2);
  assert.equal(readiness.productA.status, 'shipping_ready');
});

test('malformed readiness response is an error, not an empty ready result', async () => {
  await assert.rejects(
    requestProductShippingReadiness(async () => response(true, { readiness: [] })),
    /response was invalid/i,
  );
  await assert.rejects(
    requestProductShippingReadiness(async () => response(true, {})),
    /response was invalid/i,
  );
});

test('shipping-ready requires complete package details', async () => {
  await assert.rejects(
    requestProductShippingReadiness(async () => readinessResponse({
      status: 'shipping_ready', reasons: [], packageDetailsComplete: false,
    })),
    /response was invalid/i,
  );
});

test('shipping-ready rejects any blocking reasons', async () => {
  await assert.rejects(
    requestProductShippingReadiness(async () => readinessResponse({
      status: 'shipping_ready', reasons: ['pickup_mapping_missing'], packageDetailsComplete: true,
    })),
    /response was invalid/i,
  );
});

test('blocked statuses require package state and reason codes to agree', async () => {
  const invalidSummaries = [
    { status: 'shipping_eligibility_pending', reasons: [], packageDetailsComplete: true },
    { status: 'shipping_eligibility_pending', reasons: ['package_details_required'], packageDetailsComplete: true },
    { status: 'package_details_required', reasons: ['product_not_active'], packageDetailsComplete: false },
    { status: 'package_details_required', reasons: ['package_details_required'], packageDetailsComplete: true },
    { status: 'package_details_complete', reasons: ['product_not_active', 'pickup_mapping_missing'], packageDetailsComplete: true },
  ];

  for (const summary of invalidSummaries) {
    await assert.rejects(
      requestProductShippingReadiness(async () => readinessResponse(summary)),
      /response was invalid/i,
    );
  }
});

test('valid shipping-ready response is accepted', async () => {
  const readiness = await requestProductShippingReadiness(async () => readinessResponse({
    status: 'shipping_ready', reasons: [], packageDetailsComplete: true,
  }));

  assert.deepEqual(readiness.productA, {
    status: 'shipping_ready', reasons: [], packageDetailsComplete: true,
  });
});

test('valid incomplete and blocked product responses are preserved', async () => {
  const payload = {
    readiness: {
      packageMissing: {
        status: 'package_details_required',
        reasons: ['package_details_required', 'seller_not_approved'],
        packageDetailsComplete: false,
      },
      supplierBlocked: {
        status: 'shipping_eligibility_pending',
        reasons: ['pickup_mapping_missing'],
        packageDetailsComplete: true,
      },
      inactiveProduct: {
        status: 'package_details_complete',
        reasons: ['product_not_active'],
        packageDetailsComplete: true,
      },
    },
  };

  const readiness = await requestProductShippingReadiness(async () => response(true, payload));
  assert.deepEqual(readiness, payload.readiness);
});
