import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { ChevronRight, Star, Store } from 'lucide-react';
import { Container } from '@/components/ui/Container';
import { Card } from '@/components/ui/Card';
import { ProductImageGallery } from '@/components/product/ProductImageGallery';
import { ProductActions } from '@/components/product/ProductActions';
import { ProductCard } from '@/components/product/ProductCard';
import { ReviewsSection } from '@/components/review/ReviewsSection';
import { getActiveProductBySlug, getPublicCategoryBySlug, getRelatedPublicProducts } from '@/lib/firebase/server-catalog';
import type { Category, Product } from '@/types';
import { JsonLd } from '@/components/seo/JsonLd';
import {
  absoluteUrl,
  createPageMetadata,
  descriptionOrFallback,
  isSubstantiveDescription,
} from '@/lib/seo';
import { BASE_CURRENCY } from '@/lib/currency';
import { getSafeProductImageSource } from '@/lib/products/image-source';

interface ProductPageProps {
  params: Promise<{ slug: string }>;
}

function getProductSearchDescription(product: Product, maxLength = 160) {
  const sellerDescription = [product.shortDescription, product.description]
    .find(isSubstantiveDescription);
  return descriptionOrFallback(
    sellerDescription,
    `Explore ${product.title} by ${product.sellerStoreName} on Casaio. Review product details, price, availability, and delivery information for India.`,
    maxLength,
  );
}

export async function generateMetadata({ params }: ProductPageProps): Promise<Metadata> {
  const { slug } = await params;
  let product: Product | null = null;
  try {
    product = await getActiveProductBySlug(slug);
  } catch {
    // Graceful fallback during build
  }

  if (!product) {
    return {
      title: 'Product Not Found',
      robots: { index: false, follow: false },
    };
  }

  const primaryImage = product.images.find((img) => img.isPrimary) ?? product.images[0];
  const primaryImageSource = getSafeProductImageSource(primaryImage?.url, product.id);
  const description = getProductSearchDescription(product);
  return createPageMetadata({
    title: product.title,
    description,
    path: `/products/${product.slug}`,
    image: primaryImageSource
      ? primaryImageSource.startsWith('/') ? absoluteUrl(primaryImageSource) : primaryImageSource
      : undefined,
    imageAlt: primaryImage?.altText || product.title,
  });
}

export const revalidate = 60;

export default async function ProductDetailPage({ params }: ProductPageProps) {
  const { slug } = await params;

  let product: Product | null = null;
  try {
    product = await getActiveProductBySlug(slug);
  } catch {
    // Firestore error
  }

  if (!product) {
    notFound();
  }
  const productDescription = getProductSearchDescription(product, 500);

  let relatedProducts: Product[] = [];
  let category: Category | null = null;
  [relatedProducts, category] = await Promise.all([
    getRelatedPublicProducts(product.categorySlug, product.id, 4).catch(() => []),
    getPublicCategoryBySlug(product.categorySlug).catch(() => null),
  ]);
  const categoryHref = category ? `/categories/${category.slug}` : '/categories';
  const categoryName = category?.name ?? product.categorySlug.replace(/-/g, ' ');

  return (
    <div className="py-8 sm:py-12">
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'Product',
          name: product.title,
          description: productDescription,
          brand: {
            '@type': 'Brand',
            name: 'Casaio',
          },
          seller: {
            '@type': 'Organization',
            name: product.sellerStoreName,
          },
          image: product.images
            .filter((image) => image.url && image.mediaType !== 'video')
            .map((image) => getSafeProductImageSource(image.url, product.id))
            .filter((image): image is string => image !== null)
            .map((image) => image.startsWith('/') ? absoluteUrl(image) : image),
          ...(product.sku ? { sku: product.sku } : {}),
          offers: {
            '@type': 'Offer',
            url: absoluteUrl(`/products/${product.slug}`),
            priceCurrency: BASE_CURRENCY,
            price: product.price,
            availability: product.stock > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
          },
          ...(product.ratings.count > 0 ? {
            aggregateRating: {
              '@type': 'AggregateRating',
              ratingValue: product.ratings.average,
              reviewCount: product.ratings.count,
            },
          } : {}),
        }}
      />
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'Home', item: absoluteUrl('/') },
            { '@type': 'ListItem', position: 2, name: 'Products', item: absoluteUrl('/products') },
            ...(category ? [{
              '@type': 'ListItem',
              position: 3,
              name: category.name,
              item: absoluteUrl(categoryHref),
            }] : []),
            {
              '@type': 'ListItem',
              position: category ? 4 : 3,
              name: product.title,
              item: absoluteUrl(`/products/${product.slug}`),
            },
          ],
        }}
      />
      <Container>
        {/* Breadcrumb navigation */}
        <nav className="flex items-center gap-1.5 text-xs text-zinc-500 mb-8 overflow-x-auto whitespace-nowrap">
          <Link href="/" className="hover:text-zinc-900 transition-colors">
            Home
          </Link>
          <ChevronRight className="w-3.5 h-3.5 shrink-0" />
          <Link href="/products" className="hover:text-zinc-900 transition-colors">
            Products
          </Link>
          <ChevronRight className="w-3.5 h-3.5 shrink-0" />
          <Link
            href={categoryHref}
            className="hover:text-zinc-900 transition-colors"
          >
            {categoryName}
          </Link>
          <ChevronRight className="w-3.5 h-3.5 shrink-0" />
          <span className="text-zinc-900 font-medium truncate max-w-xs">{product.title}</span>
        </nav>

        {/* Main Product Showcase (2-column layout) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 xl:gap-14 items-start">
          {/* Left Column: Image Gallery */}
          <div className="lg:col-span-7">
            <ProductImageGallery productId={product.id} images={product.images} title={product.title} />
          </div>

          {/* Right Column: Details & Purchasing Actions */}
          <div className="lg:col-span-5 space-y-6">
            {/* Seller name */}
            <div className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-1.5 text-zinc-600">
                <Store className="w-3.5 h-3.5 text-orange-600" />
                <span>Curated by</span>
                <span className="font-semibold text-zinc-900">{product.sellerStoreName}</span>
              </div>
              <span className="text-[11px] text-zinc-500">Seller</span>
            </div>

            {/* Product Title */}
            <h1 className="font-serif text-2xl sm:text-3xl lg:text-4xl font-bold tracking-tight text-zinc-950 leading-tight">
              {product.title}
            </h1>

            {/* Rating & Review summary */}
            {product.ratings.count > 0 && (
              <div className="flex items-center gap-2">
                <div role="img" className="flex items-center text-orange-500" aria-label={`${product.ratings.average.toFixed(1)} out of 5 stars`}>
                  {Array.from({ length: 5 }).map((_, i) => (
                    <Star
                      key={i}
                      aria-hidden="true"
                      className={`w-4 h-4 ${
                        i < Math.floor(product.ratings.average)
                          ? 'fill-orange-500 text-orange-500'
                          : 'text-zinc-300'
                      }`}
                    />
                  ))}
                </div>
                <span className="text-xs font-semibold text-zinc-800">
                  {product.ratings.average.toFixed(1)}
                </span>
                <span className="text-xs text-zinc-500">
                  ({product.ratings.count} {product.ratings.count === 1 ? 'review' : 'reviews'})
                </span>
              </div>
            )}

            {/* Short overview */}
            {isSubstantiveDescription(product.shortDescription) && (
              <p className="text-sm text-zinc-600 leading-relaxed">
                {product.shortDescription}
              </p>
            )}

            {/* Product purchasing options */}
            <ProductActions product={product} />

            {/* Product Specifications & Details */}
            <div className="pt-6 border-t border-zinc-200/80 space-y-4">
              <h2 className="font-serif text-base font-bold text-zinc-900">
                Artisan Specifications
              </h2>

              <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs">
                <div>
                  <dt className="text-zinc-400 uppercase tracking-wider">Item SKU</dt>
                  <dd className="font-medium text-zinc-800 font-mono mt-0.5">{product.sku}</dd>
                </div>
                <div>
                  <dt className="text-zinc-400 uppercase tracking-wider">Category</dt>
                  <dd className="font-medium text-zinc-800 capitalize mt-0.5">
                    {categoryName}
                  </dd>
                </div>
                <div>
                  <dt className="text-zinc-400 uppercase tracking-wider">Available Stock</dt>
                  <dd className="font-medium text-zinc-800 mt-0.5">{product.stock} units</dd>
                </div>
              </dl>

              {product.tags && product.tags.length > 0 && (
                <div className="pt-2">
                  <p className="text-[11px] uppercase tracking-wider text-zinc-400 mb-1.5">Tags</p>
                  <div className="flex flex-wrap gap-1.5">
                    {product.tags.map((t) => (
                      <span
                        key={t}
                        className="text-[11px] px-2 py-0.5 rounded-md bg-zinc-100 text-zinc-600 border border-zinc-200"
                      >
                        #{t}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Detailed Description & Craftsmanship Section */}
        {isSubstantiveDescription(product.description) && (
          <section className="mt-16 sm:mt-24 pt-12 border-t border-zinc-200/80">
            <div className="max-w-3xl space-y-6">
              <h2 className="font-serif text-2xl font-bold text-zinc-950">
                The Story & Craftsmanship
              </h2>
              <div className="prose prose-zinc max-w-none text-sm text-zinc-700 leading-relaxed whitespace-pre-line">
                {product.description}
              </div>
            </div>
          </section>
        )}

        {/* Seller information */}
        <section className="mt-12">
          <Card className="p-6 sm:p-8 bg-[#F5F2EB]/60 border-zinc-200/80">
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-full bg-orange-600/10 border border-orange-600/20 flex items-center justify-center text-orange-700">
                  <Store className="w-6 h-6" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-serif font-bold text-base text-zinc-950">
                      {product.sellerStoreName}
                    </h3>
                  </div>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    Seller for this product.
                  </p>
                </div>
              </div>
            </div>
          </Card>
        </section>

        {/* Live Customer Reviews Section */}
        <ReviewsSection
          productId={product.id}
          initialRating={product.ratings?.average ?? 0}
          initialCount={product.ratings?.count ?? 0}
        />

        {/* Related Products Section */}
        {relatedProducts.length > 0 && (
          <section className="mt-16 sm:mt-24 pt-12 border-t border-zinc-200/80">
            <div className="flex items-center justify-between mb-8">
              <div>
                <p className="text-xs font-semibold text-orange-700 uppercase tracking-widest">
                  Complementary Creations
                </p>
                <h2 className="font-serif text-2xl sm:text-3xl font-bold text-zinc-950 mt-1">
                  You May Also Admire
                </h2>
              </div>
              <Link
                href={categoryHref}
                className="text-xs font-semibold text-zinc-800 hover:text-orange-700 flex items-center gap-1"
              >
                <span>View Full Sanctuary</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </Link>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
              {relatedProducts.map((rel) => (
                <ProductCard key={rel.id} product={rel} />
              ))}
            </div>
          </section>
        )}
      </Container>
    </div>
  );
}
