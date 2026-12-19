export interface CheckoutQuoteState {
  expiresAt: string;
  testEstimate?: boolean;
}

/** A new order needs an unexpired server quote and explicit review after a changed charge. */
export function isShippingQuoteReady(
  quote: CheckoutQuoteState | null,
  loading: boolean,
  needsReview: boolean,
  reviewed: boolean,
  now = Date.now(),
): boolean {
  if (loading || !quote || quote.testEstimate === true || !Number.isFinite(Date.parse(quote.expiresAt)) || Date.parse(quote.expiresAt) <= now) return false;
  return !needsReview || reviewed;
}
