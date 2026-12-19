import { parseProductPackageDimensions } from '@/lib/products/package-dimensions';

export type SupplierShippingIssueCode =
  | 'seller_record_missing'
  | 'seller_not_approved'
  | 'user_record_missing'
  | 'user_not_active'
  | 'user_role_not_seller'
  | 'pickup_mapping_missing'
  | 'pickup_mapping_not_active'
  | 'pickup_mapping_supplier_mismatch'
  | 'pickup_mapping_unverified'
  | 'pickup_mapping_incomplete'
  | 'pickup_mapping_invalid_address';

export type ProductShippingReadinessCode =
  | 'package_details_required'
  | 'package_details_update_required'
  | 'package_dimensions_must_use_whole_cm'
  | 'product_not_active'
  | SupplierShippingIssueCode;

export type ProductShippingReadinessStatus =
  | 'package_details_required'
  | 'package_details_complete'
  | 'shipping_eligibility_pending'
  | 'shipping_ready';

export type ProductShippingReadinessCheckState = 'loading' | 'available' | 'unavailable';

export interface ProductShippingReadinessSummary {
  status: ProductShippingReadinessStatus;
  reasons: ProductShippingReadinessCode[];
  packageDetailsComplete: boolean;
}

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

export function getSupplierShippingEligibilityIssues(
  supplierId: string,
  seller: unknown,
  user: unknown,
  mappingDocumentId: string | null,
  mappingValue: unknown,
): SupplierShippingIssueCode[] {
  const issues: SupplierShippingIssueCode[] = [];
  const sellerData = record(seller);
  const userData = record(user);
  const mapping = record(mappingValue);

  if (!sellerData) issues.push('seller_record_missing');
  else if (sellerData.status !== 'approved') issues.push('seller_not_approved');

  if (!userData) issues.push('user_record_missing');
  else {
    if (userData.status !== 'active') issues.push('user_not_active');
    if (userData.role !== 'seller') issues.push('user_role_not_seller');
  }

  if (!mapping) {
    issues.push('pickup_mapping_missing');
    return issues;
  }
  if (mappingDocumentId !== supplierId || mapping.supplierId !== supplierId) {
    issues.push('pickup_mapping_supplier_mismatch');
  }
  if (mapping.status !== 'active') issues.push('pickup_mapping_not_active');
  const verifiedAt = typeof mapping.shiprocketVerifiedAt === 'string' ? Date.parse(mapping.shiprocketVerifiedAt) : Number.NaN;
  if (!Number.isFinite(verifiedAt)) issues.push('pickup_mapping_unverified');

  const address = record(mapping.addressSnapshot);
  if (!mapping.pickupLocationId || !mapping.pickupLocationName || !address) {
    issues.push('pickup_mapping_incomplete');
  } else if (
    typeof address.country !== 'string' || address.country.trim().toLowerCase() !== 'india' ||
    typeof address.postalCode !== 'string' || !/^\d{6}$/.test(address.postalCode.trim())
  ) {
    issues.push('pickup_mapping_invalid_address');
  }

  return issues;
}

export function getProductShippingReadiness(input: {
  productStatus: unknown;
  packageDimensions: unknown;
  packageDetailsUpdatedAt: unknown;
  supplierIssues: SupplierShippingIssueCode[];
}): { status: ProductShippingReadinessStatus; reasons: ProductShippingReadinessCode[]; packageDetailsComplete: boolean } {
  const dimensions = parseProductPackageDimensions(input.packageDimensions);
  const packageTimestamp = typeof input.packageDetailsUpdatedAt === 'string'
    ? Date.parse(input.packageDetailsUpdatedAt)
    : Number.NaN;
  if (!dimensions || !Number.isFinite(packageTimestamp)) {
    return {
      status: 'package_details_required',
      reasons: [
        ...(dimensions ? ['package_details_update_required' as const] : ['package_details_required' as const]),
        ...input.supplierIssues,
        ...(input.productStatus !== 'active' ? ['product_not_active' as const] : []),
      ],
      packageDetailsComplete: false,
    };
  }

  const reasons: ProductShippingReadinessCode[] = [...input.supplierIssues];
  if (![dimensions.lengthCm, dimensions.widthCm, dimensions.heightCm].every(Number.isSafeInteger)) {
    reasons.push('package_dimensions_must_use_whole_cm');
  }
  if (input.productStatus !== 'active') reasons.push('product_not_active');

  if (reasons.length === 0) {
    return { status: 'shipping_ready', reasons, packageDetailsComplete: true };
  }
  const onlyProductStatusBlocks = reasons.length === 1 && reasons[0] === 'product_not_active';
  return {
    status: onlyProductStatusBlocks ? 'package_details_complete' : 'shipping_eligibility_pending',
    reasons,
    packageDetailsComplete: true,
  };
}

export const PRODUCT_SHIPPING_READINESS_LABELS: Record<ProductShippingReadinessStatus, string> = {
  package_details_required: 'Package details required',
  package_details_complete: 'Package details complete',
  shipping_eligibility_pending: 'Shipping eligibility pending',
  shipping_ready: 'Shipping ready',
};

export const PRODUCT_SHIPPING_READINESS_MESSAGES: Record<ProductShippingReadinessCode, string> = {
  package_details_required: 'Enter valid packed length, width, height and weight.',
  package_details_update_required: 'Save the package details so Casaio can use a dated package record for shipping.',
  package_dimensions_must_use_whole_cm: 'Use whole-centimetre dimensions to receive a shipping estimate.',
  product_not_active: 'Set the product status to Active before it can be shipping-ready.',
  seller_record_missing: 'The supplier seller profile is missing.',
  seller_not_approved: 'The supplier application is not approved.',
  user_record_missing: 'The supplier user profile is missing.',
  user_not_active: 'The supplier user account is not active.',
  user_role_not_seller: 'The supplier user role is not Seller.',
  pickup_mapping_missing: 'No supplier pickup mapping is configured.',
  pickup_mapping_not_active: 'The supplier pickup mapping is not active.',
  pickup_mapping_supplier_mismatch: 'The pickup mapping is linked to a different supplier ID.',
  pickup_mapping_unverified: 'The pickup mapping has no valid Shiprocket verification timestamp.',
  pickup_mapping_incomplete: 'The pickup mapping is missing a pickup location or address.',
  pickup_mapping_invalid_address: 'The pickup mapping must have an Indian address and six-digit PIN code.',
};

export interface ProductShippingReadinessGuidance {
  title: string;
  nextAction: string;
  responsibleParty: string;
}

export const PRODUCT_SHIPPING_READINESS_GUIDANCE: Record<ProductShippingReadinessCode, ProductShippingReadinessGuidance> = {
  package_details_required: {
    title: 'Packaging details missing or invalid',
    nextAction: 'Enter and save the packed weight and dimensions in the product editor.',
    responsibleParty: 'Seller or admin',
  },
  package_details_update_required: {
    title: 'Packaging details need to be saved again',
    nextAction: 'Review the package values and save them to create a current package record.',
    responsibleParty: 'Seller or admin',
  },
  package_dimensions_must_use_whole_cm: {
    title: 'Dimensions are not valid for rate lookup',
    nextAction: 'Enter the measured length, width and height as whole centimetres.',
    responsibleParty: 'Seller or admin',
  },
  product_not_active: {
    title: 'Product is not active',
    nextAction: 'Review the listing and set it to Active only if it should be available for sale.',
    responsibleParty: 'Admin',
  },
  seller_record_missing: {
    title: 'Seller profile missing',
    nextAction: 'Check the product seller assignment and the corresponding seller profile.',
    responsibleParty: 'Admin',
  },
  seller_not_approved: {
    title: 'Seller approval required',
    nextAction: 'Review the seller application in Admin → Sellers.',
    responsibleParty: 'Admin',
  },
  user_record_missing: {
    title: 'Seller account record missing',
    nextAction: 'Review the account-to-seller profile link before enabling shipping.',
    responsibleParty: 'Admin',
  },
  user_not_active: {
    title: 'Seller account inactive',
    nextAction: 'Review the seller user account status; do not change it solely to clear this warning.',
    responsibleParty: 'Admin',
  },
  user_role_not_seller: {
    title: 'Seller account role is invalid',
    nextAction: 'Review the account role and seller profile association.',
    responsibleParty: 'Admin',
  },
  pickup_mapping_missing: {
    title: 'Pickup mapping missing',
    nextAction: 'Have the Shiprocket account operator register a genuine matching pickup location, then verify its existing ID in Admin → Shipments. Casaio does not register the provider location here.',
    responsibleParty: 'Admin and Shiprocket account operator',
  },
  pickup_mapping_not_active: {
    title: 'Pickup mapping is inactive',
    nextAction: 'Review the mapping in Admin → Shipments and verify the provider location is active.',
    responsibleParty: 'Admin and Shiprocket account operator',
  },
  pickup_mapping_supplier_mismatch: {
    title: 'Pickup mapping is linked to another supplier',
    nextAction: 'Check the supplier UID and correct the mapping through the authorized admin workflow.',
    responsibleParty: 'Admin',
  },
  pickup_mapping_unverified: {
    title: 'Pickup location is not verified',
    nextAction: 'Verify the existing location in Shiprocket, then record the verification in Admin → Shipments.',
    responsibleParty: 'Admin and Shiprocket account operator',
  },
  pickup_mapping_incomplete: {
    title: 'Pickup mapping details are incomplete',
    nextAction: 'Review the mapped location ID, name and saved address through the authorized admin workflow.',
    responsibleParty: 'Admin',
  },
  pickup_mapping_invalid_address: {
    title: 'Pickup address or PIN is invalid',
    nextAction: 'Confirm the provider location matches the supplier business address and has a valid Indian six-digit PIN.',
    responsibleParty: 'Admin and Shiprocket account operator',
  },
};

export function getProductShippingReadinessHeadline(
  readiness: ProductShippingReadinessSummary,
): string {
  if (readiness.status === 'shipping_ready' && readiness.reasons.length === 0) return 'Shipping ready';

  const reasons = new Set(readiness.reasons);
  if (reasons.has('package_details_required') || reasons.has('package_details_update_required')) {
    return 'Packaging details missing or invalid';
  }
  if (reasons.has('package_dimensions_must_use_whole_cm')) return 'Packaging dimensions invalid for rate lookup';
  if (reasons.has('seller_record_missing')) return 'Seller profile missing';
  if (reasons.has('seller_not_approved')) return 'Seller approval required';
  if (reasons.has('user_record_missing')) return 'Seller account record missing';
  if (reasons.has('user_not_active') || reasons.has('user_role_not_seller')) {
    return 'Seller account inactive or invalid role';
  }
  if (reasons.has('pickup_mapping_missing')) return 'Pickup mapping missing';
  if ([
    'pickup_mapping_not_active',
    'pickup_mapping_supplier_mismatch',
    'pickup_mapping_unverified',
    'pickup_mapping_incomplete',
    'pickup_mapping_invalid_address',
  ].some((reason) => reasons.has(reason as ProductShippingReadinessCode))) {
    return 'Pickup mapping invalid or unverified';
  }
  if (reasons.has('product_not_active')) return 'Product is not active';
  return 'Shipping eligibility needs review';
}
