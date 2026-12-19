import type { Metadata } from 'next';
import Link from 'next/link';
import { Container } from '@/components/ui/Container';
import { JsonLd } from '@/components/seo/JsonLd';
import { absoluteUrl, createPageMetadata } from '@/lib/seo';

export const metadata: Metadata = createPageMetadata({
  title: 'Shipping & Delivery',
  description: 'Shipping information for Casaio orders within India.',
  path: '/shipping-policy',
});

export default function ShippingPolicyPage() {
  return (
    <Container className="py-12 sm:py-16">
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'Home', item: absoluteUrl('/') },
            { '@type': 'ListItem', position: 2, name: 'Shipping & Delivery', item: absoluteUrl('/shipping-policy') },
          ],
        }}
      />
      <article className="mx-auto max-w-3xl space-y-6">
        <p className="text-xs font-semibold uppercase tracking-widest text-orange-700">Customer Experience</p>
        <h1 className="font-serif text-3xl font-bold text-zinc-950 sm:text-4xl">Shipping &amp; Delivery</h1>
        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Orders within India</h2>
          <p>
            Casaio currently accepts new orders for delivery within India. The shipping charge is
            calculated and shown at checkout; review the charge and total in INR before payment.
            Shipping arrangements are handled manually. Delivery timing depends on the arrangements
            available for your address and is not guaranteed on this page.
          </p>
          <p>
            For an order already placed, sign in and review its status and any shipment updates on your{' '}
            <Link className="font-semibold text-orange-700 underline" href="/account/orders">orders page</Link>.
          </p>
        </section>
        <p className="border-t border-zinc-200 pt-5 text-xs leading-6 text-zinc-500">
          Shipping availability and timing are confirmed as arrangements are made for each order. No
          delivery-time or tracking guarantee is made here.
        </p>
      </article>
    </Container>
  );
}
