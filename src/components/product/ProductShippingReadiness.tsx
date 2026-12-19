'use client';

import type { Product } from '@/types';
import { parseProductPackageDimensions } from '@/lib/products/package-dimensions';
import {
  PRODUCT_SHIPPING_READINESS_GUIDANCE,
  getProductShippingReadinessHeadline,
  type ProductShippingReadinessCheckState,
  type ProductShippingReadinessCode,
  type ProductShippingReadinessSummary,
} from '@/lib/shipping/product-readiness';

export type { ProductShippingReadinessSummary } from '@/lib/shipping/product-readiness';

export function ProductReadinessUnavailableNotice({
  onRetry,
  isRetrying,
}: {
  onRetry: () => void;
  isRetrying: boolean;
}) {
  return (
    <div role="alert" aria-live="polite" className="flex flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h2 className="font-semibold">Readiness check unavailable</h2>
        <p className="mt-1">Casaio could not verify shipping eligibility. Do not assume a product is ready for a shipping estimate.</p>
      </div>
      <button
        type="button"
        onClick={onRetry}
        disabled={isRetrying}
        className="min-h-10 shrink-0 rounded-md border border-amber-800 px-3 py-2 font-semibold text-amber-950 hover:bg-amber-100 disabled:cursor-wait disabled:opacity-60"
      >
        {isRetrying ? 'Checking…' : 'Retry readiness check'}
      </button>
    </div>
  );
}

export function ProductShippingReadiness({
  product,
  readiness,
  checkState,
}: {
  product: Product;
  readiness?: ProductShippingReadinessSummary;
  checkState: ProductShippingReadinessCheckState;
}) {
  const dimensions = parseProductPackageDimensions(product.packageDimensions);
  const savedPackage = dimensions
    ? `Saved package: ${dimensions.lengthCm} x ${dimensions.widthCm} x ${dimensions.heightCm} cm - ${dimensions.weightKg} kg`
    : 'No valid saved package details';

  if (checkState === 'loading') {
    return (
      <div role="status" aria-live="polite" className="min-w-[190px] space-y-1.5">
        <div className="text-[11px] text-zinc-700">{savedPackage}</div>
        <span className="inline-flex rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10px] font-semibold text-zinc-700">
          Checking shipping readiness…
        </span>
      </div>
    );
  }

  if (checkState === 'unavailable' || !readiness) {
    return (
      <div role="status" aria-live="polite" className="min-w-[190px] space-y-1.5">
        <div className="text-[11px] text-zinc-700">{savedPackage}</div>
        <span className="inline-flex rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-900">
          Readiness check unavailable
        </span>
        <p className="text-[10px] leading-4 text-amber-950">
          Shipping eligibility could not be verified. Do not treat this product as shipping-ready; use the retry control above.
        </p>
      </div>
    );
  }

  const headline = getProductShippingReadinessHeadline(readiness);
  const ready = headline === 'Shipping ready';

  return (
    <div className="min-w-[190px] space-y-2">
      <div className="text-[11px] text-zinc-700">{savedPackage}</div>
      <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${ready ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-amber-200 bg-amber-50 text-amber-950'}`}>
        {headline}
      </span>
      {readiness.reasons.length > 0 && (
        <ul aria-label="Shipping readiness issues" className="space-y-2">
          {readiness.reasons.map((reason: ProductShippingReadinessCode) => {
            const guidance = PRODUCT_SHIPPING_READINESS_GUIDANCE[reason];
            return (
              <li key={reason} className="rounded border border-zinc-200 bg-white p-2 text-[10px] leading-4 text-zinc-700">
                <strong className="block text-zinc-900">{guidance.title}</strong>
                <span className="block"><strong>Next action:</strong> {guidance.nextAction}</span>
                <span className="block"><strong>Responsible:</strong> {guidance.responsibleParty}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
