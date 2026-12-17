export type CheckoutPaymentMethod = 'razorpay';
export type CheckoutLaunchRequestState = 'not_started' | 'request_pending' | 'authorized' | 'rejected';

export const UNCERTAIN_CHECKOUT_MESSAGE =
  'Payment status is pending reconciliation. Do not pay again. Refresh payment status; contact support if it remains unresolved.';

export function shouldRequirePaymentReviewAfterError(
  paymentMethod: CheckoutPaymentMethod,
  launchState: CheckoutLaunchRequestState,
): boolean {
  return launchState === 'request_pending' || launchState === 'authorized';
}

/** Only an explicit status response that allows retry clears the review gate. */
export function shouldRequirePaymentReviewFromStatus(retryAvailable: boolean): boolean {
  return !retryAvailable;
}

export function isPrimaryCheckoutActionDisabled(
  isProcessing: boolean,
  paymentNeedsReview: boolean,
  otherConditionsDisable: boolean,
): boolean {
  return isProcessing || paymentNeedsReview || otherConditionsDisable;
}
