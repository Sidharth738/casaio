'use client';

import type { Product } from '@/types';
import { parseProductPackageDimensions } from '@/lib/products/package-dimensions';
import {
  PRODUCT_SHIPPING_READINESS_LABELS,
  PRODUCT_SHIPPING_READINESS_MESSAGES,
  getProductShippingReadiness,
  type ProductShippingReadinessCode,
  type ProductShippingReadinessStatus,
} from '@/lib/shipping/product-readiness';

export interface ProductShippingReadinessSummary {
  status: ProductShippingReadinessStatus;
  reasons: ProductShippingReadinessCode[];
  packageDetailsComplete: boolean;
}

const statusClasses: Record<ProductShippingReadinessStatus, string> = {
  package_details_required: 'bg-rose-50 text-rose-800 border-rose-200',
  package_details_complete: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  shipping_eligibility_pending: 'bg-amber-50 text-amber-900 border-amber-200',
  shipping_ready: 'bg-emerald-50 text-emerald-800 border-emerald-200',
};

export function ProductShippingReadiness({
  product,
  readiness,
}: {
  product: Product;
  readiness?: ProductShippingReadinessSummary;
}) {
  const dimensions = parseProductPackageDimensions(product.packageDimensions);
  const fallback = getProductShippingReadiness({
    productStatus: product.status,
    packageDimensions: product.packageDimensions,
    packageDetailsUpdatedAt: product.packageDetailsUpdatedAt,
    supplierIssues: [],
  });
  const summary = readiness || (dimensions
    ? {
        ...fallback,
        status: fallback.status === 'package_details_required'
          ? fallback.status
          : 'shipping_eligibility_pending' as const,
        reasons: fallback.reasons.length ? fallback.reasons : [],
      }
    : fallback);
  const unresolved = !readiness && dimensions;

  return (
    <div className="min-w-[190px] space-y-1.5">
      <div className="text-[11px] text-zinc-700">
        {dimensions
          ? `${dimensions.lengthCm} × ${dimensions.widthCm} × ${dimensions.heightCm} cm · ${dimensions.weightKg} kg`
          : 'No valid package details'}
      </div>
      <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${statusClasses[summary.status]}`}>
        {PRODUCT_SHIPPING_READINESS_LABELS[summary.status]}
      </span>
      {summary.reasons.map((reason) => (
        <p key={reason} className="text-[10px] leading-4 text-zinc-500">
          {PRODUCT_SHIPPING_READINESS_MESSAGES[reason]}
        </p>
      ))}
      {unresolved && (
        <p className="text-[10px] leading-4 text-zinc-500">
          Supplier approval, active account and pickup mapping could not be confirmed. Refresh the page to check readiness.
        </p>
      )}
    </div>
  );
}
