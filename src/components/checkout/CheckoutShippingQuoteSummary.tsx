import React from 'react';

export function CheckoutShippingQuoteSummary({
  shippingAmount,
  isLoading,
  isTestEstimate,
  formatPrice,
}: {
  shippingAmount: number | null;
  isLoading: boolean;
  isTestEstimate: boolean;
  formatPrice: (amount: number) => string;
}) {
  return (
    <>
      <div className="flex justify-between text-zinc-600">
        <span>Shipping charge</span>
        <span className="font-mono font-medium text-zinc-900">
          {isLoading ? 'Calculating...' : shippingAmount !== null ? formatPrice(shippingAmount) : 'Estimate unavailable'}
        </span>
      </div>

      {isTestEstimate && (
        <p
          role="note"
          data-testid="checkout-test-shipping-estimate"
          className="rounded border border-amber-300 bg-amber-50 px-2 py-1.5 text-[11px] font-semibold text-amber-950"
        >
          TEST SHIPPING ESTIMATE — illustrative only. Orders and payments are disabled for this estimate.
        </p>
      )}
    </>
  );
}

export function CheckoutGrandTotal({
  grandTotal,
  formatPrice,
}: {
  grandTotal: number | null;
  formatPrice: (amount: number) => string;
}) {
  return (
    <>
      <div className="pt-3 border-t border-zinc-200/80 flex justify-between items-baseline">
        <span className="font-serif font-bold text-base text-zinc-950">Grand Total</span>
        <span className="font-serif font-bold text-xl text-zinc-950">
          {grandTotal !== null ? formatPrice(grandTotal) : 'Unavailable'}
        </span>
      </div>
    </>
  );
}
