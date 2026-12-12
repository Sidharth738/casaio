import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getProductShippingReadiness,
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
