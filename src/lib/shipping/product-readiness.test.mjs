import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getProductShippingReadiness,
  getProductShippingReadinessHeadline,
  PRODUCT_SHIPPING_READINESS_GUIDANCE,
  getSupplierShippingEligibilityIssues,
} from './product-readiness';

const validPackage = { lengthCm: 30, widthCm: 20, heightCm: 10, weightKg: 2.5 };
const activeSeller = { status: 'approved' };
const activeSellerUser = { status: 'active', role: 'seller' };
const activePickupMapping = {
  supplierId: 'seller-1', status: 'active', shiprocketVerifiedAt: '2026-12-10T10:00:00.000Z',
  pickupLocationId: 'pickup-1', pickupLocationName: 'Warehouse',
  addressSnapshot: { country: 'India', postalCode: '302001' },
};

test('existing product without saved package details requires a seller update', () => {
  const result = getProductShippingReadiness({
    productStatus: 'active', packageDimensions: undefined, packageDetailsUpdatedAt: undefined, supplierIssues: [],
  });
  assert.equal(result.status, 'package_details_required');
  assert.equal(result.packageDetailsComplete, false);
  assert.ok(result.reasons.includes('package_details_required'));
});

test('valid packed product details are complete but never shipping-ready without supplier eligibility', () => {
  const supplierIssues = getSupplierShippingEligibilityIssues(
    'seller-1', activeSeller, { ...activeSellerUser, status: 'suspended' }, null, null,
  );
  const result = getProductShippingReadiness({
    productStatus: 'active', packageDimensions: validPackage,
    packageDetailsUpdatedAt: '2026-12-10T10:00:00.000Z', supplierIssues,
  });
  assert.equal(result.packageDetailsComplete, true);
  assert.equal(result.status, 'shipping_eligibility_pending');
  assert.ok(result.reasons.includes('user_not_active'));
  assert.ok(result.reasons.includes('pickup_mapping_missing'));
});

test('shipping-ready requires package data, an active product and all seller and pickup checks', () => {
  const supplierIssues = getSupplierShippingEligibilityIssues(
    'seller-1', activeSeller, activeSellerUser, 'seller-1', activePickupMapping,
  );
  const result = getProductShippingReadiness({
    productStatus: 'active', packageDimensions: validPackage,
    packageDetailsUpdatedAt: '2026-12-10T10:00:00.000Z', supplierIssues,
  });
  assert.deepEqual(supplierIssues, []);
  assert.equal(result.status, 'shipping_ready');
});

test('fractional dimensions are valid product details but remain ineligible for whole-centimetre rate lookup', () => {
  const result = getProductShippingReadiness({
    productStatus: 'active',
    packageDimensions: { ...validPackage, lengthCm: 30.5 },
    packageDetailsUpdatedAt: '2026-12-10T10:00:00.000Z',
    supplierIssues: [],
  });
  assert.equal(result.packageDetailsComplete, true);
  assert.equal(result.status, 'shipping_eligibility_pending');
  assert.ok(result.reasons.includes('package_dimensions_must_use_whole_cm'));
});

test('valid but undated package data requires an explicit saved package-details update', () => {
  const result = getProductShippingReadiness({
    productStatus: 'active', packageDimensions: validPackage, packageDetailsUpdatedAt: undefined,
    supplierIssues: [],
  });
  assert.equal(result.status, 'package_details_required');
  assert.equal(result.packageDetailsComplete, false);
  assert.ok(result.reasons.includes('package_details_update_required'));
});

test('seller profile, approval, user and mapping failures are returned as separate reasons', () => {
  const cases = [
    ['missing seller profile', null, activeSellerUser, 'seller-1', activePickupMapping, 'seller_record_missing'],
    ['seller approval required', { status: 'pending' }, activeSellerUser, 'seller-1', activePickupMapping, 'seller_not_approved'],
    ['missing seller user', activeSeller, null, 'seller-1', activePickupMapping, 'user_record_missing'],
    ['inactive seller user', activeSeller, { ...activeSellerUser, status: 'suspended' }, 'seller-1', activePickupMapping, 'user_not_active'],
    ['invalid seller role', activeSeller, { ...activeSellerUser, role: 'customer' }, 'seller-1', activePickupMapping, 'user_role_not_seller'],
    ['missing mapping', activeSeller, activeSellerUser, null, null, 'pickup_mapping_missing'],
    ['inactive mapping', activeSeller, activeSellerUser, 'seller-1', { ...activePickupMapping, status: 'inactive' }, 'pickup_mapping_not_active'],
    ['mapping supplier mismatch', activeSeller, activeSellerUser, 'another-seller', activePickupMapping, 'pickup_mapping_supplier_mismatch'],
    ['unverified mapping', activeSeller, activeSellerUser, 'seller-1', { ...activePickupMapping, shiprocketVerifiedAt: 'invalid' }, 'pickup_mapping_unverified'],
    ['incomplete mapping', activeSeller, activeSellerUser, 'seller-1', { ...activePickupMapping, pickupLocationName: '', addressSnapshot: null }, 'pickup_mapping_incomplete'],
    ['invalid pickup address', activeSeller, activeSellerUser, 'seller-1', { ...activePickupMapping, addressSnapshot: { country: 'India', postalCode: '12345' } }, 'pickup_mapping_invalid_address'],
  ];

  for (const [label, seller, user, mappingId, mapping, expectedIssue] of cases) {
    const issues = getSupplierShippingEligibilityIssues('seller-1', seller, user, mappingId, mapping);
    assert.ok(issues.includes(expectedIssue), `${label} should report ${expectedIssue}`);
  }
});

test('all simultaneous package and supplier blockers are retained for diagnostics', () => {
  const supplierIssues = getSupplierShippingEligibilityIssues(
    'seller-1', { status: 'pending' }, { status: 'suspended', role: 'customer' }, null, null,
  );
  const result = getProductShippingReadiness({
    productStatus: 'draft', packageDimensions: undefined, packageDetailsUpdatedAt: undefined, supplierIssues,
  });

  assert.deepEqual(result.reasons, [
    'package_details_required',
    'seller_not_approved',
    'user_not_active',
    'user_role_not_seller',
    'pickup_mapping_missing',
    'product_not_active',
  ]);
  assert.equal(result.status, 'package_details_required');
  assert.equal(result.packageDetailsComplete, false);
  assert.equal(getProductShippingReadinessHeadline(result), 'Packaging details missing or invalid');
  for (const reason of result.reasons) assert.ok(PRODUCT_SHIPPING_READINESS_GUIDANCE[reason]);
});

test('readiness headlines distinguish shipping-ready, account, pickup, package and product states', () => {
  const headline = (reasons, status = 'shipping_eligibility_pending') =>
    getProductShippingReadinessHeadline({ status, reasons, packageDetailsComplete: true });

  assert.equal(headline([], 'shipping_ready'), 'Shipping ready');
  assert.equal(headline(['seller_not_approved']), 'Seller approval required');
  assert.equal(headline(['user_not_active']), 'Seller account inactive or invalid role');
  assert.equal(headline(['pickup_mapping_missing']), 'Pickup mapping missing');
  assert.equal(headline(['pickup_mapping_unverified']), 'Pickup mapping invalid or unverified');
  assert.equal(headline(['product_not_active'], 'package_details_complete'), 'Product is not active');
});
