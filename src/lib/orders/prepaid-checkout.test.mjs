import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const checkoutSurfaces = [
  'src/app/(shop)/checkout/page.tsx',
  'src/app/(shop)/cart/page.tsx',
  'src/components/layout/Footer.tsx',
];

test('customer checkout surfaces offer Razorpay online payment only', async () => {
  const sources = await Promise.all(checkoutSurfaces.map((path) => readFile(path, 'utf8')));
  const combined = sources.join('\n');
  assert.doesNotMatch(combined, /Cash on Delivery|\bCOD\b|paymentMethod\s*===\s*['"]cod['"]/i);
  assert.match(sources[0], /Online payment/);
  assert.match(sources[0], /Razorpay/);
  assert.match(sources[0], /Secure payment/);
  assert.match(sources[1], /processed through Razorpay/);
  assert.match(sources[2], /Pay online through Razorpay/);
});

test('checkout presents delivery estimate under the address and uses only two main sections', async () => {
  const [checkout, quoteSummary] = await Promise.all([
    readFile(checkoutSurfaces[0], 'utf8'),
    readFile('src/components/checkout/CheckoutShippingQuoteSummary.tsx', 'utf8'),
  ]);

  assert.match(checkout, /Delivery Address/);
  assert.match(checkout, /data-testid="checkout-delivery-estimate"/);
  assert.match(checkout, /Delivery estimate/);
  assert.match(checkout, /Refresh estimate/);
  assert.match(checkout, /Estimate unavailable/);
  assert.match(checkout, /Add a valid Indian delivery address/);
  assert.doesNotMatch(checkout, /Shipping Method|Step 3:|Payment Method/);
  assert.match(checkout, /Step 2: Payment/);
  assert.match(checkout, /<CheckoutShippingQuoteSummary/);
  assert.equal((quoteSummary.match(/<span>Shipping charge<\/span>/g) || []).length, 1);
  assert.equal((quoteSummary.match(/formatPrice\(shippingAmount\)/g) || []).length, 1);
  assert.match(checkout, /shipping charge is shown in the order summary/);
  assert.match(checkout, /isShippingQuoteReady\(currentShippingQuote/);
  assert.match(checkout, /Waiting for shipping estimate/);
  assert.match(checkout, /href="\/terms"/);
  assert.match(checkout, /href="\/shipping-policy"/);
  assert.match(checkout, /href="\/returns-refunds"/);
  assert.match(checkout, /grid-cols-1 lg:grid-cols-12/);
  assert.match(checkout, /sm:flex-row sm:flex-wrap sm:items-center/);
});

test('local test shipping estimates are visibly marked and cannot authorize order creation', async () => {
  const checkout = await readFile(checkoutSurfaces[0], 'utf8');
  const quoteSummary = await readFile('src/components/checkout/CheckoutShippingQuoteSummary.tsx', 'utf8');
  const orderRoute = await readFile('src/app/api/orders/create/route.ts', 'utf8');

  assert.match(checkout, /isTestEstimate:\s*data\.testEstimate === true/);
  assert.match(checkout, /currentShippingQuote\?\.isTestEstimate/);
  assert.match(checkout, /TEST Estimate — Payment Disabled/);
  assert.match(quoteSummary, /Orders and payments are disabled/);
  assert.match(orderRoute, /typeof shippingQuoteId !== 'string' \|\| !\/\^\[0-9a-f-\]\{36\}\$\/i\.test\(shippingQuoteId\)/);
  assert.equal(/^[0-9a-f-]{36}$/i.test('local-test-quote-not-persisted'), false);
});

