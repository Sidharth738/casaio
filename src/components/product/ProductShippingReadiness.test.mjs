import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ProductReadinessUnavailableNotice, ProductShippingReadiness } from './ProductShippingReadiness';

const product = { packageDimensions: { lengthCm: 30, widthCm: 20, heightCm: 10, weightKg: 2 } };

test('loading and unavailable checks never infer shipping readiness from product fields', () => {
  const loading = renderToStaticMarkup(React.createElement(ProductShippingReadiness, {
    product, checkState: 'loading',
  }));
  assert.match(loading, /Checking shipping readiness/);
  assert.doesNotMatch(loading, /Shipping ready/);

  const unavailable = renderToStaticMarkup(React.createElement(ProductShippingReadiness, {
    product, checkState: 'unavailable',
  }));
  assert.match(unavailable, /Readiness check unavailable/);
  assert.match(unavailable, /Do not treat this product as shipping-ready/);
  assert.doesNotMatch(unavailable, /Shipping ready/);
});

test('every returned blocker displays a reason, next action and responsible party', () => {
  const html = renderToStaticMarkup(React.createElement(ProductShippingReadiness, {
    product,
    checkState: 'available',
    readiness: {
      status: 'shipping_eligibility_pending',
      packageDetailsComplete: true,
      reasons: ['seller_not_approved', 'pickup_mapping_missing'],
    },
  }));

  assert.match(html, /Seller approval required/);
  assert.match(html, /Review the seller application in Admin/);
  assert.match(html, /Pickup mapping missing/);
  assert.match(html, /genuine matching pickup location/);
  assert.match(html, /Responsible:/);
  assert.match(html, /Admin and Shiprocket account operator/);
});

test('unavailable notice retry control invokes the supplied retry action', () => {
  let retryCalled = false;
  const notice = ProductReadinessUnavailableNotice({ onRetry: () => { retryCalled = true; }, isRetrying: false });
  const findButton = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (node.type === 'button') return node;
    const children = node.props?.children;
    for (const child of Array.isArray(children) ? children : [children]) {
      const button = findButton(child);
      if (button) return button;
    }
    return null;
  };
  const button = findButton(notice);
  assert.ok(button);
  assert.equal(button.props.children, 'Retry readiness check');
  button.props.onClick();
  assert.equal(retryCalled, true);
});

test('successful shipping readiness is distinct from an unavailable check', () => {
  const html = renderToStaticMarkup(React.createElement(ProductShippingReadiness, {
    product,
    checkState: 'available',
    readiness: { status: 'shipping_ready', packageDetailsComplete: true, reasons: [] },
  }));
  assert.match(html, /Shipping ready/);
  assert.doesNotMatch(html, /Readiness check unavailable/);
});
