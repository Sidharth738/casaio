import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'server-only') return undefined;
  return originalLoad.call(this, request, ...args);
};
const domain = await import('@/lib/returns/domain');
Module._load = originalLoad;

const base = {
  itemHasStableId: true,
  shipmentMatchCount: 1,
  shipmentStatus: 'delivered',
  reconciliationRequired: false,
  deliveryTimestamp: '2026-12-01T12:00:00.000Z',
  timestampSource: 'verified_provider_delivery_time',
  requestAcceptedAt: '2026-12-08T11:59:59.999Z',
};

test('verified delivery time supports the 168-hour window and exclusive expiry boundary', () => {
  assert.equal(domain.evaluateReturnEligibility(base).outcome, 'eligible');
  assert.deepEqual(domain.evaluateReturnEligibility({
    ...base, requestAcceptedAt: '2026-12-08T12:00:00.000Z',
  }), { outcome: 'ineligible', reason: '168_hour_window_expired', deliveryTimestamp: '2026-12-01T12:00:00.000Z' });
});

test('unknown delivery timestamp semantics always require manual review', () => {
  const result = domain.evaluateReturnEligibility({ ...base, timestampSource: 'unverified_webhook_receipt' });
  assert.equal(result.outcome, 'manual_review');
  assert.equal(result.reason, 'provider_delivery_time_semantics_unverified');
});

test('missing or malformed delivery evidence and unresolved shipment corrections require manual review', () => {
  assert.equal(domain.evaluateReturnEligibility({ ...base, deliveryTimestamp: undefined, timestampSource: 'missing' }).outcome, 'manual_review');
  assert.equal(domain.evaluateReturnEligibility({ ...base, deliveryTimestamp: 'not-a-time' }).outcome, 'manual_review');
  assert.equal(domain.evaluateReturnEligibility({ ...base, reconciliationRequired: true }).outcome, 'manual_review');
  assert.equal(domain.evaluateReturnEligibility({ ...base, shipmentStatus: 'return_to_origin' }).outcome, 'ineligible');
  assert.equal(domain.evaluateReturnEligibility({ ...base, shipmentStatus: 'in_transit', manualReviewReason: 'payment_state_requires_manual_review' }).outcome, 'ineligible');
});

test('supplier-reported delivery and order-level delivered state cannot establish eligibility', () => {
  assert.equal(domain.evaluateReturnEligibility({
    itemHasStableId: true, shipmentMatchCount: 0, shipmentStatus: undefined,
    timestampSource: 'missing', requestAcceptedAt: base.requestAcceptedAt,
  }).outcome, 'manual_review');
});

test('ambiguous legacy items and shipment associations require manual review', () => {
  assert.equal(domain.evaluateReturnEligibility({ ...base, itemHasStableId: false }).reason, 'legacy_item_identity_missing');
  assert.equal(domain.evaluateReturnEligibility({ ...base, shipmentMatchCount: 2 }).reason, 'shipment_association_ambiguous');
});

test('unit claims are scoped to the Casaio order', () => {
  assert.notEqual(
    domain.deterministicReturnUnitClaimId('order-one', 'same-item', 0),
    domain.deterministicReturnUnitClaimId('order-two', 'same-item', 0),
  );
});

test('return request input enforces closed reason codes, unit indices, and an explanation for other', () => {
  assert.equal(domain.parseReturnRequest({ reasonCode: 'damaged', items: [{ itemId: 'order-item_0001', unitIndexes: [0] }] })?.selections.length, 1);
  assert.equal(domain.parseReturnRequest({ reasonCode: 'other', items: [{ itemId: 'order-item_0001', unitIndexes: [0] }] }), null);
  assert.equal(domain.parseReturnRequest({ reasonCode: 'changed_mind', items: [{ itemId: 'order-item_0001', unitIndexes: [0] }] }), null);
  assert.equal(domain.parseReturnRequest({ reasonCode: 'defective', items: [{ itemId: 'order-item_0001', unitIndexes: [0, 0] }] }), null);
});

test('state transitions are centrally constrained and customer projections are allowlisted', () => {
  assert.equal(domain.canTransitionReturnState('evidence_review', 'approved'), false);
  assert.equal(domain.canTransitionReturnState('evidence_review', 'under_review'), true);
  const projection = domain.projectCustomerReturn({
    id: 'return', orderId: 'order', state: 'evidence_review', stateVersion: 1,
    reasonCode: 'damaged', customerId: 'private', requestFingerprint: 'secret', adminNotes: 'private',
  });
  assert.equal('customerId' in projection, false);
  assert.equal('requestFingerprint' in projection, false);
  assert.equal('adminNotes' in projection, false);
  const withDecision = domain.projectCustomerReturn({ ...projection, decision: { state: 'rejected', actorUid: 'internal', reason: 'internal note', decidedAt: '2026-12-01T00:00:00Z' } });
  assert.deepEqual(withDecision.decision, { state: 'rejected', decidedAt: '2026-12-01T00:00:00.000Z' });
  assert.deepEqual(domain.projectCustomerReturnHistoryEvent({ nextState: 'evidence_review', reason: 'private admin reason', createdAt: '2026-12-01T00:00:00Z' }), {
    state: 'evidence_review', createdAt: '2026-12-01T00:00:00Z',
  });
});

test('customer history product summaries aggregate units without exposing internal allocation fields', () => {
  assert.deepEqual(domain.projectCustomerReturnItems([
    { title: 'Lamp', variantSku: 'L-1', supplierId: 'private-supplier', unitIndex: 0 },
    { title: 'Lamp', variantSku: 'L-1', supplierId: 'private-supplier', unitIndex: 1 },
    { title: 'Chair', unitIndex: 0, orderItemId: 'private-item' },
  ]), [
    { title: 'Lamp', variantSku: 'L-1', quantity: 2 },
    { title: 'Chair', quantity: 1 },
  ]);
});
