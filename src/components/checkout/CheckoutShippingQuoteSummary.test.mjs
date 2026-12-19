import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import { CheckoutGrandTotal, CheckoutShippingQuoteSummary } from './CheckoutShippingQuoteSummary';
import { calculateAuthoritativePricing } from '@/lib/orders/checkout-validation';
import { formatCurrency } from '@/lib/utils';

test('checkout displays the isolated ₹5 test estimate and its illustrative total', () => {
  const illustrativeTotal = calculateAuthoritativePricing(100, null, 5).pricing.totalAmount;
  const markup = renderToStaticMarkup(React.createElement('section', null,
    React.createElement(CheckoutShippingQuoteSummary, {
      shippingAmount: 5,
      isLoading: false,
      isTestEstimate: true,
      formatPrice: (amount) => formatCurrency(amount, 'INR'),
    }),
    React.createElement(CheckoutGrandTotal, {
      grandTotal: illustrativeTotal,
      formatPrice: (amount) => formatCurrency(amount, 'INR'),
    }),
  ));

  assert.match(markup, /Shipping charge[\s\S]*₹5/);
  assert.match(markup, /Grand Total[\s\S]*₹105/);
  assert.match(markup, /TEST SHIPPING ESTIMATE/);
  assert.match(markup, /Orders and payments are disabled/);
});
