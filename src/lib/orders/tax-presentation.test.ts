import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateAuthoritativePricing } from './checkout-validation';
import { getTaxPresentation } from './tax-presentation';

test('Indian destination keeps the existing GST labels', () => {
  const labels = getTaxPresentation('India');
  assert.equal(labels.itemsSubtotalLabel, 'Items subtotal (GST-inclusive)');
  assert.equal(labels.taxLabel, 'Includes GST (18%)');
  assert.equal(labels.cartTaxLabel, 'GST (18%)');
  assert.equal(labels.cartTaxDetail, 'Included in item prices');
  assert.equal(labels.productTaxLabel, 'Inclusive of listed taxes.');
  assert.equal(getTaxPresentation('IN').taxLabel, 'Includes GST (18%)');
});

test('international destinations use neutral tax labels', () => {
  for (const country of ['GB', 'DE', 'FR', 'IT', 'ES', 'NL', 'IE', 'AE', 'Germany', 'United Arab Emirates']) {
    const labels = getTaxPresentation(country, 0.18);
    assert.equal(labels.itemsSubtotalLabel, 'Items subtotal');
    assert.equal(labels.taxLabel, 'Tax breakdown');
    assert.equal(labels.cartTaxLabel, 'Tax breakdown');
    assert.equal(labels.cartTaxDetail, 'Shown at checkout');
    assert.equal(labels.productTaxLabel, 'Tax breakdown shown at checkout.');
    assert.doesNotMatch(`${labels.itemsSubtotalLabel} ${labels.taxLabel} ${labels.cartTaxLabel}`, /GST\s*\(18%\)|Indian GST/i);
  }
});

test('tax display destination does not alter the stored tax amount or payable total', () => {
  const pricing = calculateAuthoritativePricing(1000).pricing;
  const pricingBeforePresentation = { ...pricing };

  getTaxPresentation('GB', pricing.taxRate);
  getTaxPresentation('IN', pricing.taxRate);

  assert.deepEqual(pricing, pricingBeforePresentation);
  assert.equal(pricing.taxAmount, 152.54);
  assert.equal(pricing.totalAmount, 1000);
});

test('historical order pricing is left untouched when destination labels are selected', () => {
  const historicalPricing = Object.freeze({
    subtotal: 1200,
    discountAmount: 100,
    shippingFee: 0,
    taxAmount: 167.8,
    totalAmount: 1100,
  });
  const order = Object.freeze({
    shippingAddress: Object.freeze({ country: 'United Kingdom' }),
    pricing: historicalPricing,
  });

  const labels = getTaxPresentation(order.shippingAddress.country);
  assert.equal(labels.taxLabel, 'Tax breakdown');
  assert.deepEqual(order.pricing, {
    subtotal: 1200,
    discountAmount: 100,
    shippingFee: 0,
    taxAmount: 167.8,
    totalAmount: 1100,
  });
});
