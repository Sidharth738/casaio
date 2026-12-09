import type { Metadata } from 'next';
import Link from 'next/link';
import { Container } from '@/components/ui/Container';
import { createPageMetadata } from '@/lib/seo';

export const metadata: Metadata = createPageMetadata({
  title: 'Returns & Refunds',
  description: 'Returns and refund information currently published by Casaio.',
  path: '/returns-refunds',
});

export default function ReturnsRefundsPage() {
  return (
    <Container className="py-12 sm:py-16">
      <article className="mx-auto max-w-3xl space-y-6">
        <p className="text-xs font-semibold uppercase tracking-widest text-orange-700">Customer Experience</p>
        <h1 className="font-serif text-3xl font-bold text-zinc-950 sm:text-4xl">Returns &amp; Refunds</h1>
        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Return requests and review</h2>
          <p>
            Submit a return request within 7 days of carrier-confirmed delivery. Each request is
            reviewed by Casaio and remains subject to item eligibility and the information available
            for the order. A request is not an approval or a promise that a refund has been issued.
          </p>
          <p>
            Do not send an item back until Casaio has reviewed the request and provided instructions.
            Refunds are reviewed and processed manually; timing is not guaranteed on this page. Use the{' '}
            <Link className="font-semibold text-orange-700 underline" href="/contact">contact page</Link>.
          </p>
        </section>
        <p className="border-t border-zinc-200 pt-5 text-xs leading-6 text-zinc-500">
          Eligibility and any return arrangements are confirmed during review. This page does not
          change any rights that may apply under law.
        </p>
      </article>
    </Container>
  );
}
