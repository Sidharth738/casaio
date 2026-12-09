import type { Metadata } from 'next';
import Link from 'next/link';
import { Container } from '@/components/ui/Container';
import { createPageMetadata } from '@/lib/seo';
import { CURRENT_POLICY_VERSIONS } from '@/lib/auth/policy-acceptance';

export const metadata: Metadata = createPageMetadata({
  title: 'Privacy Policy',
  description: 'How Casaio uses information through its storefront and services.',
  path: '/privacy',
});

export default function PrivacyPolicyPage() {
  return (
    <Container className="py-12 sm:py-16">
      <article className="mx-auto max-w-3xl space-y-8">
        <header className="space-y-3">
          <p className="text-xs font-semibold uppercase tracking-widest text-orange-700">Customer Information</p>
          <h1 className="font-serif text-3xl font-bold text-zinc-950 sm:text-4xl">Privacy Policy</h1>
          <p className="text-xs text-zinc-500">Content revision: {CURRENT_POLICY_VERSIONS.privacy}</p>
          <p className="text-sm leading-7 text-zinc-600">
            This page describes information handled by the Casaio website based on its current features.
          </p>
        </header>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Accounts and sign-in</h2>
          <p>
            When you create or use an account, Firebase Authentication handles sign-in using the
            available email and Google sign-in options. Casaio uses Firestore for account profile
            information and the server creates a session cookie after authentication.
          </p>
        </section>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Orders and addresses</h2>
          <p>
            When you place an order or save an address, the information needed for the order and
            account features is stored in Firestore. Order records include order, address, and payment
            status information used to process and display the order.
          </p>
        </section>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Payments</h2>
          <p>
            Online checkout uses Razorpay Checkout to process payments. Casaio records payment-related
            order information, including provider references and status, to verify and manage orders.
            Payment processing is provided through Razorpay.
          </p>
        </section>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Service providers</h2>
          <p>
            The current website integrates Firebase for authentication and data storage, Razorpay for
            online payment processing, and Google Places for address suggestions. No analytics service
            was identified in the current code review. Each service is used for the feature described
            on this page; this page does not state additional provider data practices.
          </p>
        </section>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Contact messages</h2>
          <p>
            If you submit the contact form, your name, email address, and message are stored in
            Firestore. Casaio also attempts to send an email notification about the submission.
          </p>
        </section>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Browser storage and address suggestions</h2>
          <p>
            The storefront uses browser local storage for cart, wishlist, and regional currency
            preferences. An authenticated session is also maintained with a server-side cookie.
          </p>
          <p>
            If you use address autocomplete, the address text you enter is sent through Casaio&apos;s
            service to Google Places to retrieve suggestions.
          </p>
        </section>

        <section className="space-y-3 text-sm leading-7 text-zinc-600">
          <h2 className="text-lg font-semibold text-zinc-900">Questions about your information</h2>
          <p>
            For questions or requests about information associated with your Casaio account or a
            contact submission, please use the <Link className="font-semibold text-orange-700 underline" href="/contact">contact page</Link>.
            The appropriate privacy contact, request handling process, and data retention details have
            not been provided in the current published information.
          </p>
        </section>

        <p className="border-t border-zinc-200 pt-5 text-xs leading-6 text-zinc-500">
          This summary reflects the website features described above. It does not state a retention
          period or make a claim about legal compliance.
        </p>
      </article>
    </Container>
  );
}
