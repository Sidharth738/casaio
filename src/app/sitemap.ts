import type { MetadataRoute } from 'next';
import { getPublicCategorySitemapData, getPublicProductSitemapData } from '@/lib/firebase/server-catalog';
import { absoluteUrl } from '@/lib/seo';

const SITEMAP_DATA_TIMEOUT_MS = 5_000;

// Product/category URLs are runtime data; do not freeze the sitemap at build
// time when Firebase is unavailable in the build container.
export const dynamic = 'force-dynamic';

async function withTimeout<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Sitemap data lookup timed out')), SITEMAP_DATA_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const staticRoutes: MetadataRoute.Sitemap = [
    { url: absoluteUrl('/'), changeFrequency: 'daily', priority: 1 },
    { url: absoluteUrl('/products'), changeFrequency: 'daily', priority: 0.9 },
    { url: absoluteUrl('/categories'), changeFrequency: 'weekly', priority: 0.8 },
    { url: absoluteUrl('/contact'), changeFrequency: 'yearly', priority: 0.4 },
    { url: absoluteUrl('/faq'), changeFrequency: 'monthly', priority: 0.6 },
    { url: absoluteUrl('/track-order'), changeFrequency: 'monthly', priority: 0.4 },
    { url: absoluteUrl('/shipping-policy'), changeFrequency: 'yearly', priority: 0.4 },
    { url: absoluteUrl('/returns-refunds'), changeFrequency: 'yearly', priority: 0.4 },
    { url: absoluteUrl('/privacy'), changeFrequency: 'yearly', priority: 0.3 },
    { url: absoluteUrl('/terms'), changeFrequency: 'yearly', priority: 0.3 },
  ];

  // Firebase is not available in the build container. Static routes remain
  // valid and the dynamic entries are generated on the first runtime request.
  if (process.env.NEXT_PHASE === 'phase-production-build') return staticRoutes;

  let categoryRoutes: MetadataRoute.Sitemap = [];
  try {
    const categories = await withTimeout(getPublicCategorySitemapData());
    categoryRoutes = categories.map((category) => ({
      url: absoluteUrl(`/categories/${category.slug}`),
      ...(category.updatedAt ? { lastModified: new Date(category.updatedAt) } : {}),
      changeFrequency: 'weekly',
      priority: 0.7,
    }));
  } catch {
    // Keep the public static routes available if Firestore is temporarily unavailable.
  }

  let productRoutes: MetadataRoute.Sitemap = [];
  try {
    const products = await withTimeout(getPublicProductSitemapData());
    productRoutes = products.map((product) => ({
      url: absoluteUrl(`/products/${product.slug}`),
      ...(product.updatedAt ? { lastModified: new Date(product.updatedAt) } : {}),
      changeFrequency: 'weekly',
      priority: 0.8,
    }));
  } catch {
    // Keep the public static routes available if Firestore is temporarily unavailable.
  }

  return [...staticRoutes, ...categoryRoutes, ...productRoutes];
}
