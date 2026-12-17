import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocationBundleId,
  assertFakeTestScope,
  assertSafePaise,
  authorizeLedgerAction,
  buildChildSet,
  canonicalJson,
  childReservationId,
  operationIdentity,
  paymentScopeKey,
  providerRefundKey,
  sha256Canonical,
  unitGenerationId,
  unitGuardId,
  validateComponents,
} from './ledger-model.ts';

const fakeScope = {
  provider: 'fake_test',
  environment: 'test',
  merchantAccountNamespace: 'casaio_fake_fixture',
  paymentId: 'fake_pay_ledger-fixture',
};

function unit(orderItemId = 'item-a', unitIndex = 0) {
  const guardId = unitGuardId('order-a', orderItemId, unitIndex);
  return {
    orderItemId,
    unitIndex,
    allocationId: allocationBundleId('scope', 'order-a', 'op-a', orderItemId, unitIndex),
    componentSetHash: 'a'.repeat(64),
    guardId,
    generationId: unitGenerationId(guardId, 1),
    reservationId: childReservationId('op-a', unitIndex + (orderItemId === 'item-a' ? 0 : 100)),
    amountPaise: 9000,
    currency: 'INR',
  };
}

test('ledger identities are deterministic and namespaced by payment scope', () => {
  assert.equal(paymentScopeKey(fakeScope), paymentScopeKey({ ...fakeScope }));
  assert.notEqual(paymentScopeKey(fakeScope), paymentScopeKey({ ...fakeScope, paymentId: 'fake_pay_another' }));
  assert.notEqual(providerRefundKey(fakeScope, 'fake_rfnd_one'), providerRefundKey(fakeScope, 'fake_rfnd_two'));
  assert.match(operationIdentity('scope', 'order-a', 'request-1'), /^[a-f0-9]{64}$/);
  assert.throws(() => unitGuardId('order-a', 'item-a', -1));
  assert.equal(unitGuardId('order-a', 'item-a', 0), unitGuardId('order-a', 'item-a', 0));
  assert.notEqual(unitGuardId('order-a', 'item-a', 0), unitGuardId('order-a', 'item-b', 0));
  assert.throws(() => assertFakeTestScope({ ...fakeScope, environment: 'live' }));
});

test('canonical identity rejects values whose coercion could alter a deterministic key', () => {
  assert.equal(canonicalJson(['v1', ['x', 2]]), '["v1",["x",2]]');
  assert.throws(() => canonicalJson(['v1', undefined]));
  assert.throws(() => canonicalJson(['v1', 1.2]));
  assert.equal(sha256Canonical(['same']), sha256Canonical(['same']));
});

test('INR paise and allocation components use safe integer arithmetic', () => {
  assert.equal(assertSafePaise(0, true), undefined);
  assert.throws(() => assertSafePaise(1.5));
  assert.throws(() => assertSafePaise(Number.MAX_SAFE_INTEGER + 1));
  assert.throws(() => validateComponents({
    merchandiseGross: { amountPaise: 10000, refundDeltaPaise: 10000 },
    couponDiscount: { amountPaise: 1000, refundDeltaPaise: -1000 },
    taxBreakdown: { amountPaise: 1800, refundDeltaPaise: 0 },
  }), /TAX_POLICY_NOT_APPROVED/);
  assert.equal(validateComponents({
    merchandiseGross: { amountPaise: 10000, refundDeltaPaise: 10000 },
    couponDiscount: { amountPaise: 1000, refundDeltaPaise: -1000 },
    taxBreakdown: { amountPaise: 0, refundDeltaPaise: 0 },
  }), 9000);
  assert.throws(() => validateComponents({
    merchandiseGross: { amountPaise: 10000, refundDeltaPaise: 10000 },
    couponDiscount: { amountPaise: 1000, refundDeltaPaise: -1000 },
    taxBreakdown: { amountPaise: 1800, refundDeltaPaise: 1800 },
  }), /TAX_BREAKDOWN_CANNOT_ADD_REFUND/);
  assert.throws(() => validateComponents({
    merchandiseGross: { amountPaise: 10000, refundDeltaPaise: 10000 },
    couponDiscount: { amountPaise: 1000, refundDeltaPaise: -1000 },
    outboundShipping: { amountPaise: 1, refundDeltaPaise: 2 },
  }), /SHIPPING_DELTA_MUST_MATCH_COMPONENT/);
  assert.throws(() => validateComponents({
    merchandiseGross: { amountPaise: -1, refundDeltaPaise: -1 },
    couponDiscount: { amountPaise: 0, refundDeltaPaise: 0 },
  }), /INVALID_INR_PAISE/);
  assert.throws(() => validateComponents({
    merchandiseGross: { amountPaise: 10000, refundDeltaPaise: 10000 },
    couponDiscount: { amountPaise: 1000, refundDeltaPaise: -1000 },
    approvedOther: { amountPaise: 1, refundDeltaPaise: 1 },
  }), /OTHER_COMPONENT_POLICY_NOT_APPROVED/);
  assert.throws(() => validateComponents({
    couponDiscount: { amountPaise: 1000, refundDeltaPaise: -1000 },
    merchandiseGross: { amountPaise: 10000, refundDeltaPaise: 10000 },
  }), /NON_CANONICAL_COMPONENT_ORDER/);
});

test('child set is stable, unique per physical unit, and sums in paise', () => {
  const left = unit('item-a', 0);
  const right = unit('item-b', 0);
  const first = buildChildSet([left, right]);
  const reversed = buildChildSet([right, left]);
  assert.equal(first.childReservationSetHash, reversed.childReservationSetHash);
  assert.equal(first.amountPaise, 18000);
  assert.deepEqual(first.ordered.map(({ childOrdinal }) => childOrdinal), [0, 1]);
  assert.throws(() => buildChildSet([left, { ...left, allocationId: 'different-allocation' }]), /DUPLICATE_PHYSICAL_UNIT/);
  assert.throws(() => buildChildSet([left, { ...right, allocationId: left.allocationId }]), /DUPLICATE_CHILD_ALLOCATION/);
});

test('unvalidated finance assignments keep every production action denied', () => {
  const financeActor = {
    actorId: 'maker-1', role: 'finance_maker', active: true, capabilities: ['refund:propose'],
  };
  assert.equal(authorizeLedgerAction(financeActor, 'create_operation', {
    provider: 'razorpay', environment: 'test', merchantAccountNamespace: 'casaio-test-account', paymentId: 'pay_test',
  }), false);
});
