import type { Metadata } from 'next';
import Link from 'next/link';
import { Container } from '@/components/ui/Container';
import { createPageMetadata } from '@/lib/seo';
import { CURRENT_POLICY_VERSIONS } from '@/lib/auth/policy-acceptance';

export const metadata: Metadata = createPageMetadata({
  title: 'Terms of Service',
  description: 'Information about using the Casaio storefront and placing orders.',
  path: '/terms',
});

export default function TermsOfServicePage() {
  return (
    <Container className="py-12 sm:py-16">
      <article className="mx-auto max-w-3xl space-y-8">
        <header className="space-y-3">
          <p className="text-xs font-semibold uppercase tracking-widest text-orange-700">Casaio</p>
          <h1 className="font-serif text-3xl font-bold text-zinc-950 sm:text-4xl">Terms of Service</h1>
          <p className="text-xs text-zinc-500">Content revision: {CURRENT_POLICY_VERSIONS.terms}</p>
          <p className="text-sm leading-7 text-zinc-600">
            These terms summarize how the current Casaio storefront works. Some order and cancellation
            terms still require confirmation and legal review.
          </p>
        </header>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Accounts</h2>
          <p>
            You can create an account using the sign-in options shown on the website. Account features
            use Firebase Authentication and a Casaio profile. Use accurate contact information so you
            can access account and order updates.
          </p>
        </section>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Orders and order status</h2>
          <p>
            Checkout requires an account and the requested contact and delivery details. When checkout
            is submitted, Casaio creates an order record. You can review its current status from your
            account. The point at which an order is formally accepted, and any order review or rejection
            conditions, have not been specified in the current published terms.
          </p>
        </section>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Payment</h2>
          <p>
            The payment options available for an order are shown during checkout. Online payments use
            Razorpay Checkout; Casaio updates the order&apos;s payment status after verification.
          </p>
        </section>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Cancellations, returns, and refunds</h2>
          <p>
            Cancellation actions may be available from an order in your account depending on its current
            status. For return eligibility, return arrangements, exchanges, and refund timing, see the
            <Link className="font-semibold text-orange-700 underline" href="/returns-refunds"> Returns &amp; Refunds page</Link>;
            those details are not fully specified there yet. Contact Casaio if you need help with an order.
          </p>
        </section>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Using the storefront</h2>
          <p>
            Provide the contact and delivery information requested at checkout and review your order
            details before submitting it. Shipping availability and estimates depend on the destination
            and shipping service; see the <Link className="font-semibold text-orange-700 underline" href="/shipping-policy">Shipping &amp; Delivery page</Link>.
          </p>
        </section>

        <p className="border-t border-zinc-200 pt-5 text-xs leading-6 text-zinc-500">
          Governing law, jurisdiction, order acceptance, cancellation conditions, and other legal terms
          require confirmation by Casaio&apos;s owner and legal adviser before this page is treated as final.
        </p>
      </article>
    </Container>
  );
}
