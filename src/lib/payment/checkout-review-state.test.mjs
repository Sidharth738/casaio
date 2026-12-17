import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isPrimaryCheckoutActionDisabled,
  shouldRequirePaymentReviewAfterError,
  shouldRequirePaymentReviewFromStatus,
  UNCERTAIN_CHECKOUT_MESSAGE,
} from './checkout-review-state.ts';

test('SDK unavailable after launch authorization requires payment review', () => {
  assert.equal(shouldRequirePaymentReviewAfterError('razorpay', 'authorized'), true);
  assert.match(UNCERTAIN_CHECKOUT_MESSAGE, /Do not pay again/);
  assert.match(UNCERTAIN_CHECKOUT_MESSAGE, /Refresh payment status/);
  assert.match(UNCERTAIN_CHECKOUT_MESSAGE, /contact support/);
});

test('generic error while launch request is pending remains uncertain', () => {
  assert.equal(shouldRequirePaymentReviewAfterError('razorpay', 'request_pending'), true);
});

test('definitive pre-authorization rejection can retry only when status explicitly allows it', () => {
  assert.equal(shouldRequirePaymentReviewAfterError('razorpay', 'rejected'), false);
  assert.equal(shouldRequirePaymentReviewFromStatus(true), false);
  assert.equal(shouldRequirePaymentReviewFromStatus(false), true);
  assert.equal(isPrimaryCheckoutActionDisabled(false, false, false), false);
});

test('payment review disables the primary checkout action', () => {
  assert.equal(isPrimaryCheckoutActionDisabled(false, true, false), true);
});

