import assert from 'node:assert/strict';
import test from 'node:test';
import { getPaymentConfirmationState } from './confirmation-state.ts';

test('failed Razorpay attempt remains pending because it does not terminally fail the order', () => {
  assert.equal(getPaymentConfirmationState({
    orderStatus: 'pending',
    payment: { method: 'razorpay', status: 'failed' },
  }), 'pending');
});

test('authorized payment is pending capture and captured payment is never reported as failed', () => {
  assert.equal(getPaymentConfirmationState({
    orderStatus: 'pending',
    payment: { method: 'razorpay', status: 'authorized' },
  }), 'pending');
  assert.equal(getPaymentConfirmationState({
    orderStatus: 'confirmed',
    payment: { method: 'razorpay', status: 'captured' },
  }), 'confirmed');
});

test('historical international COD order state remains readable without applying new-checkout address rules', () => {
  const historicalOrder = {
    orderStatus: 'confirmed',
    payment: { method: 'cod', status: 'pending' },
    shippingAddress: { country: 'United Kingdom', postalCode: 'SW1A 1AA' },
  };
  const original = structuredClone(historicalOrder);

  assert.equal(getPaymentConfirmationState(historicalOrder), 'confirmed');
  assert.deepEqual(historicalOrder, original);
});
