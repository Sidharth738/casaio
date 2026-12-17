import { Suspense } from 'react';
import type { Metadata } from 'next';
import ProductsClientPage from './ProductsClientPage';
import { createPageMetadata } from '@/lib/seo';

export const metadata: Metadata = createPageMetadata({
  title: 'Curated Furniture, Lighting & Home Decor',
  description: 'Browse curated home furnishings, lighting, and decor from suppliers on Casaio.',
  path: '/products',
});

export default function ProductsPage() {
  return (
    <Suspense fallback={<div className="min-h-screen" />}>
      <ProductsClientPage />
    </Suspense>
  );
}
