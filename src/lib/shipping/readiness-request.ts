import {
  PRODUCT_SHIPPING_READINESS_GUIDANCE,
  type ProductShippingReadinessSummary,
  type ProductShippingReadinessStatus,
} from '@/lib/shipping/product-readiness';

export const PRODUCT_SHIPPING_READINESS_ENDPOINT = '/api/shipping/product-readiness';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isReadinessSummary(value: unknown): value is ProductShippingReadinessSummary {
  if (!isRecord(value) || !Array.isArray(value.reasons) || typeof value.packageDetailsComplete !== 'boolean') return false;
  const statuses: readonly ProductShippingReadinessStatus[] = [
    'package_details_required', 'package_details_complete', 'shipping_eligibility_pending', 'shipping_ready',
  ];
  if (typeof value.status !== 'string' || !statuses.includes(value.status as ProductShippingReadinessStatus)) return false;
  if (!value.reasons.every((reason) => typeof reason === 'string' && Object.hasOwn(PRODUCT_SHIPPING_READINESS_GUIDANCE, reason))) return false;

  const reasons = value.reasons as ProductShippingReadinessSummary['reasons'];
  if (new Set(reasons).size !== reasons.length) return false;

  const hasPackageDetailsRequired = reasons.includes('package_details_required');
  const hasPackageDetailsUpdateRequired = reasons.includes('package_details_update_required');
  if (hasPackageDetailsRequired && hasPackageDetailsUpdateRequired) return false;

  switch (value.status as ProductShippingReadinessStatus) {
    case 'shipping_ready':
      return value.packageDetailsComplete && reasons.length === 0;
    case 'package_details_required':
      return !value.packageDetailsComplete && (hasPackageDetailsRequired !== hasPackageDetailsUpdateRequired);
    case 'package_details_complete':
      return value.packageDetailsComplete && reasons.length === 1 && reasons[0] === 'product_not_active';
    case 'shipping_eligibility_pending':
      return value.packageDetailsComplete && reasons.length > 0 &&
        !hasPackageDetailsRequired && !hasPackageDetailsUpdateRequired &&
        !(reasons.length === 1 && reasons[0] === 'product_not_active');
  }

  return false;
}

/** Fetches sanitized readiness diagnostics. A failed or malformed response must stay unavailable. */
export async function requestProductShippingReadiness(
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, ProductShippingReadinessSummary>> {
  const response = await fetchImpl(PRODUCT_SHIPPING_READINESS_ENDPOINT, { cache: 'no-store' });
  if (!response.ok) throw new Error('Shipping readiness check failed');

  const payload: unknown = await response.json();
  if (!isRecord(payload) || !isRecord(payload.readiness)) {
    throw new Error('Shipping readiness response was invalid');
  }

  if (!Object.values(payload.readiness).every(isReadinessSummary)) {
    throw new Error('Shipping readiness response was invalid');
  }

  return payload.readiness as Record<string, ProductShippingReadinessSummary>;
}
