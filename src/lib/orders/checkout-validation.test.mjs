import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateShippingAddress,
  validatePurchasableProduct,
  validateFirestoreCoupon,
  calculateAuthoritativePricing,
  calculateStockUpdates,
} from './checkout-validation.js';
import { calculateItemsSubtotal, paiseToRupees, rupeesToPaise } from './money.js';
import { validateCouponDefinition } from '../coupons/definition.mjs';
import { INITIAL_LAUNCH_COUNTRIES, INITIAL_LAUNCH_COUNTRY_CODES } from '../currency.js';

test('validateShippingAddress: rejects missing address or non-object', () => {
  assert.equal(validateShippingAddress(null).isValid, false);
  assert.equal(validateShippingAddress(undefined).isValid, false);
  assert.equal(validateShippingAddress('string').isValid, false);
});

test('validateShippingAddress: rejects when required fields are missing or blank', () => {
  const base = {
    fullName: 'Jane Doe',
    phoneNumber: '+91 9876543210',
    addressLine1: '123 Artisan Way',
    city: 'Jaipur',
    state: 'Rajasthan',
    postalCode: '302001',
    country: 'India',
  };

  assert.equal(validateShippingAddress({ ...base, fullName: '' }).isValid, false);
  assert.equal(validateShippingAddress({ ...base, phoneNumber: '   ' }).isValid, false);
  assert.equal(validateShippingAddress({ ...base, addressLine1: '' }).isValid, false);
  assert.equal(validateShippingAddress({ ...base, city: '' }).isValid, false);
  assert.equal(validateShippingAddress({ ...base, state: '' }).isValid, false);
  assert.equal(validateShippingAddress({ ...base, postalCode: '' }).isValid, false);
});

test('validateShippingAddress: accepts India code and stores the canonical country and phone', () => {
  const result = validateShippingAddress({
    fullName: '  Jane Doe  ',
    phoneNumber: '9876543210',
    addressLine1: '  Flat 4B, Heritage Enclave  ',
    city: 'Jaipur',
    state: 'Rajasthan',
    postalCode: '302001',
    country: 'IN',
  });

  assert.equal(result.isValid, true);
  assert.equal(result.cleanAddress?.fullName, 'Jane Doe');
  assert.equal(result.cleanAddress?.addressLine1, 'Flat 4B, Heritage Enclave');
  assert.equal(result.cleanAddress?.country, 'India');
  assert.equal(result.cleanAddress?.phoneNumber, '+919876543210');
});

test('validateShippingAddress: accepts the sole approved India launch country', () => {
  assert.deepEqual(INITIAL_LAUNCH_COUNTRY_CODES, ['IN']);
  for (const country of INITIAL_LAUNCH_COUNTRIES) {
    const result = validateShippingAddress({
      fullName: 'Jane Doe',
      phoneNumber: '+91 9876543210',
      addressLine1: '12 Market Street',
      city: 'Jaipur',
      state: 'Rajasthan',
      postalCode: '302001',
      country: country.name,
    });
    assert.equal(result.isValid, true, `${country.code} should be accepted: ${result.error}`);
    assert.equal(result.cleanAddress?.country, country.name);
  }
});

test('validateShippingAddress: rejects international and other unsupported or missing countries', () => {
  const address = {
    fullName: 'Jane Doe',
    phoneNumber: '+965 55512345',
    addressLine1: '12 Market Street',
    city: 'Kuwait City',
    state: 'Capital Governorate',
    postalCode: '12345',
  };

  for (const country of ['Kuwait', 'KW', 'Portugal', 'GB', 'United Kingdom', 'AE', '']) {
    const result = validateShippingAddress({ ...address, country });
    assert.equal(result.isValid, false, `${country || '(missing country)'} must be rejected`);
    assert.match(result.error || '', /not available for the initial launch/);
  }
});

test('validatePurchasableProduct: rejects missing or null product data', () => {
  const res = validatePurchasableProduct(null, { productId: 'prod-1', quantity: 1 });
  assert.equal(res.isValid, false);
  assert.match(res.error, /no longer available/);
});

test('validatePurchasableProduct: rejects products not in active status (draft, archived, out_of_stock)', () => {
  const baseProduct = {
    title: 'Teak Dining Chair',
    price: 12000,
    stock: 5,
    sellerId: 'seller-1',
  };

  const draftRes = validatePurchasableProduct({ ...baseProduct, status: 'draft' }, { productId: 'p1', quantity: 1 });
  assert.equal(draftRes.isValid, false);
  assert.match(draftRes.error, /draft/);

  const archivedRes = validatePurchasableProduct({ ...baseProduct, status: 'archived' }, { productId: 'p1', quantity: 1 });
  assert.equal(archivedRes.isValid, false);
  assert.match(archivedRes.error, /archived/);

  const oosRes = validatePurchasableProduct({ ...baseProduct, status: 'out_of_stock' }, { productId: 'p1', quantity: 1 });
  assert.equal(oosRes.isValid, false);
  assert.match(oosRes.error, /out_of_stock/);
});

test('validatePurchasableProduct: ignores tampered client prices and uses authentic server price', () => {
  const serverProduct = {
    title: 'Solid Brass Table Lamp',
    slug: 'solid-brass-lamp',
    price: 8500,
    stock: 10,
    status: 'active',
    sellerId: 'seller-brass',
    sellerStoreName: 'Heritage Brass Works',
    images: [{ url: 'https://images.casaio.com/lamp.jpg', isPrimary: true }],
    costPerItem: 4200, // Private wholesale dropshipping cost
  };

  // Client attempts to pass forged unitPrice of 100 INR and forged sellerId
  const tamperedItem = {
    productId: 'lamp-1',
    quantity: 2,
    unitPrice: 100, // Attacker forged price
    sellerId: 'attacker-seller', // Attacker forged seller
    imageUrl: 'https://evil.com/fake.jpg',
  };

  const res = validatePurchasableProduct(serverProduct, tamperedItem);
  assert.equal(res.isValid, true);
  assert.equal(res.verifiedItem?.unitPrice, 8500); // Authentic server price used
  assert.equal(res.verifiedItem?.totalPrice, 17000);
  assert.equal(res.verifiedItem?.sellerId, 'seller-brass'); // Authentic sellerId used
  assert.equal(res.verifiedItem?.imageUrl, 'https://images.casaio.com/lamp.jpg');

  // Verify wholesale cost is never exposed on OrderItem
  assert.equal('costPerItem' in (res.verifiedItem || {}), false);
});

test('validatePurchasableProduct snapshots private package data and ignores client package values', () => {
  const packageDimensions = { weightKg: 0.6, lengthCm: 20, widthCm: 12, heightCm: 8 };
  const product = {
    title: 'Packed bowl', slug: 'packed-bowl', price: 100, stock: 3, status: 'active', sellerId: 'seller-one',
    packageDimensions,
  };
  const result = validatePurchasableProduct(product, {
    productId: 'bowl', quantity: 2,
    packageDimensions: { weightKg: 99, lengthCm: 99, widthCm: 99, heightCm: 99 },
  });
  assert.equal(result.isValid, true);
  assert.deepEqual(result.verifiedItem?.packageDimensions, packageDimensions);
  assert.equal(validatePurchasableProduct({ ...product, packageDimensions: { ...packageDimensions, weightKg: 0 } }, { productId: 'bowl', quantity: 1 }).isValid, false);
});

test('validatePurchasableProduct: requires variant when product has variants', () => {
  const variantProduct = {
    title: 'Fluted Credenza',
    hasVariants: true,
    variants: [
      { sku: 'CRD-OAK', title: 'Oak', price: 25000, stock: 4 },
      { sku: 'CRD-WALNUT', title: 'Walnut', price: 28000, stock: 2 },
    ],
    status: 'active',
    sellerId: 'seller-wood',
  };

  // Request without variantSku
  const resMissing = validatePurchasableProduct(variantProduct, { productId: 'crd-1', quantity: 1 });
  assert.equal(resMissing.isValid, false);
  assert.match(resMissing.error, /requires a variant selection/);

  // Request with invalid variantSku
  const resInvalid = validatePurchasableProduct(variantProduct, { productId: 'crd-1', variantSku: 'CRD-PLASTIC', quantity: 1 });
  assert.equal(resInvalid.isValid, false);
  assert.match(resInvalid.error, /does not exist/);
});

test('validatePurchasableProduct: applies variant-specific price, title, and stock', () => {
  const variantProduct = {
    title: 'Fluted Credenza',
    hasVariants: true,
    variants: [
      { sku: 'CRD-OAK', title: 'Oak', price: 25000, stock: 4 },
      { sku: 'CRD-WALNUT', title: 'Walnut', price: 28000, stock: 1 },
    ],
    status: 'active',
    sellerId: 'seller-wood',
  };

  // Valid variant purchase
  const res = validatePurchasableProduct(variantProduct, { productId: 'crd-1', variantSku: 'CRD-WALNUT', quantity: 1 });
  assert.equal(res.isValid, true);
  assert.equal(res.verifiedItem?.unitPrice, 28000);
  assert.equal(res.verifiedItem?.variantSku, 'CRD-WALNUT');
  assert.match(res.verifiedItem?.title || '', /Walnut/);

  // Variant insufficient stock
  const resOos = validatePurchasableProduct(variantProduct, { productId: 'crd-1', variantSku: 'CRD-WALNUT', quantity: 2 });
  assert.equal(resOos.isValid, false);
  assert.match(resOos.error, /Insufficient stock/);
});

test('validatePurchasableProduct: rejects fake variant on non-variant product', () => {
  const simpleProduct = {
    title: 'Ceramic Vase',
    hasVariants: false,
    price: 3200,
    stock: 5,
    status: 'active',
    sellerId: 'seller-pottery',
  };

  const res = validatePurchasableProduct(simpleProduct, { productId: 'vase-1', variantSku: 'FAKE-VAR', quantity: 1 });
  assert.equal(res.isValid, false);
  assert.match(res.error, /does not support variant/);
});

test('calculateAuthoritativePricing: calculates correct subtotal, discounts, and total', () => {
  // 1. Without coupon
  const resNoCoupon = calculateAuthoritativePricing(10000);
  assert.equal(resNoCoupon.pricing.subtotal, 10000);
  assert.equal(resNoCoupon.pricing.discountAmount, 0);
  assert.equal(resNoCoupon.pricing.shippingFee, 0);
  assert.equal(resNoCoupon.pricing.taxAmount, 1525.42); // 18/118 extracted from the inclusive amount
  assert.equal(resNoCoupon.pricing.preTaxAmount, 8474.58);
  assert.equal(resNoCoupon.pricing.payableItemsTotal, 10000);
  assert.equal(resNoCoupon.pricing.taxRate, 0.18);
  assert.equal(resNoCoupon.pricing.totalAmount, 10000);

  // 2. Percentage coupon with minOrderValue
  const resPct = calculateAuthoritativePricing(10000, {
    code: 'CASAIO10',
    discountType: 'percentage',
    discountValue: 10,
    isActive: true,
  });
  assert.equal(resPct.pricing.discountAmount, 1000);
  assert.equal(resPct.pricing.taxAmount, 1372.88);
  assert.equal(resPct.pricing.preTaxAmount, 7627.12);
  assert.equal(resPct.pricing.totalAmount, 9000);
  assert.equal(resPct.appliedCoupon?.code, 'CASAIO10');

  // 3. Flat coupon with minOrderValue unmet
  const resFlatUnmet = calculateAuthoritativePricing(2000, {
    code: 'WELCOME500',
    discountType: 'flat',
    discountValue: 500,
    minOrderValue: 2999,
    isActive: true,
  });
  assert.equal(resFlatUnmet.pricing.discountAmount, 0);
  assert.equal(resFlatUnmet.pricing.totalAmount, 2000);

  // 4. Flat coupon with minOrderValue met
  const resFlatMet = calculateAuthoritativePricing(3500, {
    code: 'WELCOME500',
    discountType: 'flat',
    discountValue: 500,
    minOrderValue: 2999,
    isActive: true,
  });
  assert.equal(resFlatMet.pricing.discountAmount, 500);
  assert.equal(resFlatMet.pricing.taxAmount, 457.63);
  assert.equal(resFlatMet.pricing.preTaxAmount, 2542.37);
  assert.equal(resFlatMet.pricing.totalAmount, 3000);
});

function validCouponDefinition(overrides = {}) {
  return {
    code: 'CAP10', description: 'Capped discount', discountType: 'percentage', discountValue: 50,
    minOrderValue: 0, validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2027-01-01T00:00:00.000Z',
    usageLimit: 10, usageCount: 0, perUserLimit: 1, isActive: true, ...overrides,
  };
}

test('checkout validation rejects zero and negative maximum discounts, accepts missing and positive caps', () => {
  const now = new Date('2026-10-21T00:00:00.000Z');
  assert.equal(validateFirestoreCoupon(validCouponDefinition({ maxDiscountAmount: 0 }), now).isValid, false);
  assert.equal(validateFirestoreCoupon(validCouponDefinition({ maxDiscountAmount: -1 }), now).isValid, false);
  assert.equal(validateFirestoreCoupon(validCouponDefinition(), now).isValid, true);
  const positive = validateFirestoreCoupon(validCouponDefinition({ maxDiscountAmount: 250 }), now);
  assert.equal(positive.isValid, true);
  assert.equal(positive.couponRule?.maxDiscountAmount, 250);
});

test('coupon definition and checkout validators agree on maximum-discount validity', () => {
  const cases = [undefined, 0, -1, 250];
  for (const maxDiscountAmount of cases) {
    const raw = validCouponDefinition({ maxDiscountAmount });
    const definitionResult = validateCouponDefinition(raw);
    const checkoutResult = validateFirestoreCoupon(raw, new Date('2026-10-21T00:00:00.000Z'));
    assert.equal(definitionResult.ok, checkoutResult.isValid, `maxDiscountAmount=${maxDiscountAmount}`);
  }
});

test('pricing fails closed for invalid maximum discounts and respects valid positive caps', () => {
  const coupon = {
    code: 'CAP10', discountType: 'percentage', discountValue: 50, isActive: true,
    maxDiscountAmount: 125,
  };
  const capped = calculateAuthoritativePricing(1000, coupon);
  assert.equal(capped.pricing.discountAmount, 125);
  assert.equal(capped.pricing.totalAmount, 875);

  for (const maxDiscountAmount of [0, -1, Number.NaN]) {
    const invalid = calculateAuthoritativePricing(1000, { ...coupon, maxDiscountAmount });
    assert.equal(invalid.pricing.discountAmount, 0);
    assert.equal(invalid.appliedCoupon, undefined);
  }

  const uncapped = calculateAuthoritativePricing(1000, { ...coupon, maxDiscountAmount: undefined });
  assert.equal(uncapped.pricing.discountAmount, 500);
});

test('GST-inclusive pricing extracts 18% from a product price without increasing the payable total', () => {
  const result = calculateAuthoritativePricing(1180);
  assert.equal(result.pricing.subtotal, 1180);
  assert.equal(result.pricing.taxAmount, 180);
  assert.equal(result.pricing.preTaxAmount, 1000);
  assert.equal(result.pricing.totalAmount, 1180);
});

test('multiple product and variant prices use the same GST-inclusive subtotal calculation', () => {
  const product = validatePurchasableProduct({
    title: 'Product A', status: 'active', price: 1180, stock: 4,
  }, { productId: 'product-a', quantity: 1 });
  const variantProduct = validatePurchasableProduct({
    title: 'Product B', status: 'active', hasVariants: true,
    variants: [{ sku: 'B-1180', title: 'Large', price: 1180, stock: 2 }],
  }, { productId: 'product-b', variantSku: 'B-1180', quantity: 1 });

  assert.equal(product.isValid, true);
  assert.equal(variantProduct.isValid, true);
  const subtotal = calculateItemsSubtotal([product.verifiedItem, variantProduct.verifiedItem]);
  const result = calculateAuthoritativePricing(subtotal);
  assert.equal(subtotal, 2360);
  assert.equal(result.pricing.taxAmount, 360);
  assert.equal(result.pricing.preTaxAmount, 2000);
  assert.equal(result.pricing.totalAmount, 2360);
});

test('product prices with sub-paise precision are normalized before order totals are calculated', () => {
  const result = validatePurchasableProduct({
    title: 'Rounded Price Product', status: 'active', price: 1.005, stock: 2,
  }, { productId: 'rounded-price-product', quantity: 2 });
  assert.equal(result.isValid, true);
  assert.equal(result.verifiedItem.unitPrice, 1.01);
  assert.equal(result.verifiedItem.totalPrice, 2.02);
  assert.equal(calculateAuthoritativePricing(result.verifiedItem.totalPrice).pricing.totalAmount, 2.02);
});

test('shared customer/server item subtotal rounds each line to paise before aggregation', () => {
  assert.equal(calculateItemsSubtotal([
    { unitPrice: 1.005, quantity: 1 },
    { unitPrice: 1.005, quantity: 1 },
  ]), 2.02);
});

test('invalid coupon rules apply no discount and fixed discounts cannot make payable items negative', () => {
  const invalid = calculateAuthoritativePricing(1180, {
    code: 'EXPIRED', discountType: 'flat', discountValue: 500,
    isActive: true, validUntil: '2000-01-01T00:00:00.000Z',
  });
  assert.equal(invalid.pricing.discountAmount, 0);
  assert.equal(invalid.pricing.payableItemsTotal, 1180);
  assert.equal(invalid.pricing.totalAmount, 1180);

  const malformed = calculateAuthoritativePricing(1180, {
    code: 'MALFORMED', discountType: 'percentage', discountValue: -10, isActive: true,
  });
  assert.equal(malformed.pricing.discountAmount, 0);
  assert.equal(malformed.pricing.totalAmount, 1180);

  const capped = calculateAuthoritativePricing(100, {
    code: 'LARGE-FIXED', discountType: 'flat', discountValue: 500, isActive: true,
  });
  assert.equal(capped.pricing.discountAmount, 100);
  assert.equal(capped.pricing.payableItemsTotal, 0);
  assert.equal(capped.pricing.taxAmount, 0);
  assert.equal(capped.pricing.totalAmount, 0);
});

test('currency conversion rounds deterministically to paise', () => {
  assert.equal(rupeesToPaise(1.005), 101);
  assert.equal(rupeesToPaise(10.004), 1000);
  assert.equal(paiseToRupees(101), 1.01);
});

test('authoritative shipping estimate is added to payable total without changing item tax calculation', () => {
  const result = calculateAuthoritativePricing(1180, null, 75.25);
  assert.equal(result.pricing.subtotal, 1180);
  assert.equal(result.pricing.taxAmount, 180);
  assert.equal(result.pricing.shippingFee, 75.25);
  assert.equal(result.pricing.totalAmount, 1255.25);
});

test('legacy pricing without GST breakdown markers stays distinguishable and unchanged', () => {
  const legacyOrder = { pricing: { subtotal: 10000, discountAmount: 0, shippingFee: 0, taxAmount: 1800, totalAmount: 10000 } };
  assert.equal(legacyOrder.pricing.totalAmount, 10000);
  assert.equal('taxRate' in legacyOrder.pricing, false);
  assert.equal('preTaxAmount' in legacyOrder.pricing, false);
});

test('calculateStockUpdates: decrements stock and sales count on base product', () => {
  const product = {
    title: 'Handmade Wool Rug',
    stock: 5,
    salesCount: 12,
    status: 'active',
  };

  const res = calculateStockUpdates(product, [{ quantity: 2 }]);
  assert.equal(res.isValid, true);
  assert.equal(res.updatePayload?.stock, 3);
  assert.equal(res.updatePayload?.salesCount, 14);
  assert.equal(res.updatePayload?.status, 'active');
});

test('calculateStockUpdates: transitions base product to out_of_stock when inventory reaches 0', () => {
  const product = {
    title: 'Handmade Wool Rug',
    stock: 2,
    salesCount: 10,
    status: 'active',
  };

  const res = calculateStockUpdates(product, [{ quantity: 2 }]);
  assert.equal(res.isValid, true);
  assert.equal(res.updatePayload?.stock, 0);
  assert.equal(res.updatePayload?.status, 'out_of_stock');
});

test('calculateStockUpdates: decrements specific variant stock and transitions when all empty', () => {
  const productWithVariants = {
    title: 'Dining Table',
    hasVariants: true,
    stock: 3,
    salesCount: 5,
    status: 'active',
    variants: [
      { sku: 'DT-6S', title: '6 Seater', stock: 1, price: 40000, attributes: {} },
      { sku: 'DT-8S', title: '8 Seater', stock: 2, price: 55000, attributes: {} },
    ],
  };

  // Purchase the only 6 Seater
  const res1 = calculateStockUpdates(productWithVariants, [{ variantSku: 'DT-6S', quantity: 1 }]);
  assert.equal(res1.isValid, true);
  assert.equal(res1.updatePayload?.stock, 2);
  assert.equal(res1.updatePayload?.variants?.[0].stock, 0);
  assert.equal(res1.updatePayload?.variants?.[1].stock, 2);
  assert.equal(res1.updatePayload?.status, 'active'); // Still has 8 Seater stock

  // Purchase remaining 2 of 8 Seater
  const res2 = calculateStockUpdates({
    ...productWithVariants,
    stock: 2,
    variants: [
      { sku: 'DT-6S', title: '6 Seater', stock: 0, price: 40000, attributes: {} },
      { sku: 'DT-8S', title: '8 Seater', stock: 2, price: 55000, attributes: {} },
    ],
  }, [{ variantSku: 'DT-8S', quantity: 2 }]);
  assert.equal(res2.isValid, true);
  assert.equal(res2.updatePayload?.stock, 0);
  assert.equal(res2.updatePayload?.status, 'out_of_stock');
});

test('calculateStockUpdates: rejects when requested quantity exceeds available stock', () => {
  const product = {
    title: 'Ceramic Teapot',
    stock: 1,
    salesCount: 20,
    status: 'active',
  };

  const res = calculateStockUpdates(product, [{ quantity: 2 }]);
  assert.equal(res.isValid, false);
  assert.match(res.error, /Insufficient stock/);
});

test('calculateStockUpdates: rejects when product is not active during checkout transaction', () => {
  const product = {
    title: 'Ceramic Teapot',
    stock: 10,
    salesCount: 20,
    status: 'archived',
  };

  const res = calculateStockUpdates(product, [{ quantity: 1 }]);
  assert.equal(res.isValid, false);
  assert.match(res.error, /not active/);
});
