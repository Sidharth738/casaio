import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHECKOUT_LAUNCH_PREPARING_LEASE_MS,
  decideCheckoutLaunchClaim,
  isCheckoutLaunchBlocking,
} from './checkout-launch-claim-state.ts';

const base = { userId: 'user-a', orderId: 'order-a', claimId: 'claim-a', now: 1_000_000 };

test('claim generation is order scoped and distinct orders can acquire independently', () => {
  const first = decideCheckoutLaunchClaim(undefined, false, base);
  const otherOrder = decideCheckoutLaunchClaim(undefined, false, {
    ...base, userId: 'user-b', orderId: 'order-b', claimId: 'claim-b',
  });
  assert.equal(first.kind, 'acquired');
  assert.equal(otherOrder.kind, 'acquired');
  if (first.kind === 'acquired' && otherOrder.kind === 'acquired') {
    assert.equal(first.claim.generation, 1);
    assert.equal(otherOrder.claim.orderId, 'order-b');
  }
});

test('a fresh preparing claim conflicts; an expired preparing worker is fenced by a new claim ID', () => {
  const first = decideCheckoutLaunchClaim(undefined, false, base);
  assert.equal(first.kind, 'acquired');
  if (first.kind !== 'acquired') return;
  assert.equal(Date.parse(first.claim.leaseUntil) - base.now, CHECKOUT_LAUNCH_PREPARING_LEASE_MS);
  assert.deepEqual(decideCheckoutLaunchClaim(first.claim, false, { ...base, claimId: 'claim-b', now: base.now + 1 }), {
    kind: 'conflict', state: 'preparing',
  });
  const reclaimed = decideCheckoutLaunchClaim(first.claim, false, {
    ...base, claimId: 'claim-c', now: base.now + CHECKOUT_LAUNCH_PREPARING_LEASE_MS + 1,
  });
  assert.equal(reclaimed.kind, 'acquired');
  if (reclaimed.kind === 'acquired') {
    assert.equal(reclaimed.claim.claimId, 'claim-c');
    assert.equal(reclaimed.claim.generation, 2);
  }
});

test('launch-authorized claims never expire; only a prelaunch-released claim can be reacquired', () => {
  const authorized = {
    userId: 'user-a', orderId: 'order-a', claimId: 'claim-a', generation: 1,
    state: 'launch_authorized', createdAt: new Date(0).toISOString(),
    leaseUntil: new Date(1).toISOString(), razorpayOrderId: 'rzp-order-a',
  };
  assert.equal(isCheckoutLaunchBlocking(authorized, 10_000), true);
  assert.deepEqual(decideCheckoutLaunchClaim(authorized, true, { ...base, claimId: 'claim-b' }), {
    kind: 'conflict', state: 'launch_authorized',
  });
  const released = { ...authorized, state: 'released_unattempted' };
  const next = decideCheckoutLaunchClaim(released, true, { ...base, claimId: 'claim-b' });
  assert.equal(next.kind, 'acquired');
  if (next.kind === 'acquired') {
    assert.equal(next.claim.generation, 2);
    assert.equal(next.claim.razorpayOrderId, 'rzp-order-a');
  }
});

test('an authorized claim stays blocking regardless of elapsed time until trusted payment reconciliation', () => {
  const authorized = {
    userId: 'user-a', orderId: 'order-a', claimId: 'claim-a', generation: 1,
    state: 'launch_authorized', createdAt: new Date(0).toISOString(),
    leaseUntil: new Date(1).toISOString(), razorpayOrderId: 'rzp-order-a',
  };
  assert.equal(isCheckoutLaunchBlocking(authorized, Number.MAX_SAFE_INTEGER), true);
  assert.deepEqual(decideCheckoutLaunchClaim(authorized, true, {
    ...base, claimId: 'claim-after-dismissal', now: Number.MAX_SAFE_INTEGER,
  }), { kind: 'conflict', state: 'launch_authorized' });
});

test('claims released by the previous dismissal flow remain blocked', () => {
  const previouslyDismissed = {
    userId: 'user-a', orderId: 'order-a', claimId: 'claim-a', generation: 1,
    state: 'released_unattempted', createdAt: new Date(0).toISOString(),
    releasedAt: new Date(1).toISOString(),
    releaseReason: 'checkout_dismissed_provider_order_unattempted',
    razorpayOrderId: 'rzp-order-a',
  };
  assert.deepEqual(decideCheckoutLaunchClaim(previouslyDismissed, true, {
    ...base, claimId: 'claim-b',
  }), { kind: 'conflict', state: 'blocked' });
  assert.equal(isCheckoutLaunchBlocking(previouslyDismissed), true);
});
