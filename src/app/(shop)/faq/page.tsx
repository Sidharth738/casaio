import type { Metadata } from 'next';
import Link from 'next/link';
import { Container } from '@/components/ui/Container';
import { JsonLd } from '@/components/seo/JsonLd';
import { absoluteUrl, createPageMetadata } from '@/lib/seo';

export const metadata: Metadata = createPageMetadata({
  title: 'Frequently Asked Questions',
  description: 'Answers about Casaio products, payments, shipping, returns, seller accounts, and order tracking.',
  path: '/faq',
});

const faqs = [
  {
    question: 'What does Casaio sell?',
    answer:
      'Casaio is an online marketplace for curated home decor, furniture, decorative lighting, and artisan-inspired accessories from listed sellers.',
  },
  {
    question: 'Which locations does Casaio deliver to?',
    answer:
      'Casaio currently accepts orders for delivery within India. Shipping availability, charges, and delivery timing are shown or confirmed during checkout and fulfillment.',
  },
  {
    question: 'How can I pay for an order?',
    answer:
      'Eligible online payment methods are provided through Razorpay at checkout. The available options may include UPI and cards, subject to your payment provider.',
  },
  {
    question: 'How do I track my Casaio order?',
    answer:
      'Use the Order Status page and enter the order information supplied by Casaio. Account holders can also find order updates under My Orders.',
  },
  {
    question: 'How do returns and refunds work?',
    answer:
      'Customers may submit a return request within 7 days of carrier-confirmed delivery. Casaio reviews eligibility, and approved refunds are processed using the applicable refund method.',
  },
  {
    question: 'Can I sell products on Casaio?',
    answer:
      'Manufacturers and sellers can apply through the Sell on Casaio registration page. Applications are reviewed before seller access is approved.',
  },
] as const;

export default function FAQPage() {
  return (
    <Container className="py-12 sm:py-16">
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          '@id': absoluteUrl('/faq#faq'),
          mainEntity: faqs.map((faq) => ({
            '@type': 'Question',
            name: faq.question,
            acceptedAnswer: {
              '@type': 'Answer',
              text: faq.answer,
            },
          })),
        }}
      />
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'Home', item: absoluteUrl('/') },
            { '@type': 'ListItem', position: 2, name: 'Frequently Asked Questions', item: absoluteUrl('/faq') },
          ],
        }}
      />
      <article className="mx-auto max-w-3xl space-y-6">
        <p className="text-xs font-semibold uppercase tracking-widest text-orange-700">Customer Care</p>
        <h1 className="font-serif text-3xl font-bold text-zinc-950 sm:text-4xl">Frequently Asked Questions</h1>
        <p className="text-sm leading-7 text-zinc-600">
          Direct answers to common questions about shopping and selling on Casaio.
        </p>
        <section className="divide-y divide-zinc-200 border-y border-zinc-200">
          {faqs.map((faq) => (
            <div key={faq.question} className="py-5">
              <h2 className="text-base font-semibold text-zinc-900">{faq.question}</h2>
              <p className="mt-2 text-sm leading-7 text-zinc-600">{faq.answer}</p>
            </div>
          ))}
        </section>
        <p className="text-sm leading-7 text-zinc-600">
          Need order-specific help? Use the <Link className="font-semibold text-orange-700 underline" href="/contact">contact page</Link>
          {' '}or <Link className="font-semibold text-orange-700 underline" href="/track-order">check order status</Link>.
        </p>
      </article>
    </Container>
  );
}
