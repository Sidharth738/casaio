import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'server-only') return undefined;
  return originalLoad.call(this, request, ...args);
};
const { checkAdminCancellationEligibility } = await import('@/lib/orders/admin-cancellation');
Module._load = originalLoad;

const base = {
  orderStatus: 'confirmed', cancellationStatus: 'none',
  payment: { method: 'razorpay', status: 'captured', razorpayPaymentId: 'pay_123' },
  items: [
    { fulfillmentStatus: 'awaiting_assignment' },
    { fulfillmentStatus: 'rejected' },
  ],
};

test('admin cancellation allows only fully pre-supplier-work captured orders', () => {
  assert.deepEqual(checkAdminCancellationEligibility(base, []), { eligible: true });
  assert.equal(checkAdminCancellationEligibility({ ...base, payment: { ...base.payment, reconciliationRequired: true } }, []).eligible, false);
  assert.equal(checkAdminCancellationEligibility({ ...base, payment: { ...base.payment, status: 'pending' } }, []).eligible, false);
  assert.equal(checkAdminCancellationEligibility({ ...base, items: [{ fulfillmentStatus: 'packed' }] }, []).eligible, false);
  assert.equal(checkAdminCancellationEligibility({ ...base, items: [{ fulfillmentStatus: 'dispatched' }] }, []).eligible, false);
  assert.equal(checkAdminCancellationEligibility({ ...base, items: [{ fulfillmentStatus: 'delivered' }] }, []).eligible, false);
  assert.equal(checkAdminCancellationEligibility({ ...base, payment: { method: 'cod', status: 'pending' } }, []).eligible, true);
});

test('supplier-reported delivery alone is not carrier evidence', () => {
  assert.equal(checkAdminCancellationEligibility(base, [{ supplierReportedStatus: 'delivered' }]).eligible, true);
  assert.equal(checkAdminCancellationEligibility(base, [{ status: 'in_transit', carrierConfirmedDeliveredAt: '2026-12-01T00:00:00Z' }]).eligible, false);
});

test('multi-supplier orders are blocked conservatively when any item has started supplier work', () => {
  const mixed = { ...base, items: [{ fulfillmentStatus: 'assigned' }, { fulfillmentStatus: 'accepted' }] };
  assert.equal(checkAdminCancellationEligibility(mixed, []).eligible, false);
});
