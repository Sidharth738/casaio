import type { Metadata } from 'next';
import './globals.css';
import { AuthProvider } from '@/context/AuthContext';
import { WishlistProvider } from '@/context/WishlistContext';
import { CartProvider } from '@/context/CartContext';
import { JsonLd } from '@/components/seo/JsonLd';
import { absoluteUrl, organizationJsonLd, SITE_DESCRIPTION, SITE_NAME, SITE_URL, websiteJsonLd } from '@/lib/seo';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: 'Premium Home Decor, Furniture & Lighting Online | Casaio',
    template: '%s | Casaio',
  },
  description: SITE_DESCRIPTION,
  category: 'Home decor and furnishings',
  other: {
    'geo.region': 'IN',
    'geo.placename': 'India',
    'content-language': 'en-IN',
  },
  keywords: [
    'Casaio',
    'luxury furniture',
    'modern decor',
    'dropshipping',
    'artisan lighting',
    'interior design',
    'home furnishing India',
    'premium homeware',
  ],
  authors: [{ name: SITE_NAME, url: SITE_URL }],
  creator: 'Casaio',
  publisher: 'Casaio',
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      'max-snippet': -1,
      'max-image-preview': 'large',
    },
  },
  openGraph: {
    title: 'Casaio | Premium Curated Living',
    description: 'Elevate your sanctuary with timeless home furnishings and decor.',
    url: SITE_URL,
    siteName: SITE_NAME,
    type: 'website',
    locale: 'en_IN',
    images: [
      {
        url: absoluteUrl('/casaio-logo.jpeg'),
        width: 562,
        height: 562,
        alt: 'Casaio logo',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Casaio | Premium Curated Living',
    description: 'Elevate your sanctuary with timeless home furnishings and decor.',
    creator: SITE_NAME,
    images: [absoluteUrl('/casaio-logo.jpeg')],
  },
  icons: {
    icon: [{ url: '/casaio-logo.jpeg', type: 'image/jpeg' }],
    apple: '/casaio-logo.jpeg',
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      className="h-full antialiased"
    >
      <head>
        <link rel="preconnect" href="https://images.unsplash.com" />
        <link rel="dns-prefetch" href="https://firebasestorage.googleapis.com" />
      </head>
      <body className="min-h-full flex flex-col bg-[#FBFBF9] text-zinc-900 font-sans selection:bg-orange-100 selection:text-orange-900">
        <AuthProvider>
          <WishlistProvider>
            <CartProvider>
              <JsonLd data={organizationJsonLd} />
              <JsonLd data={websiteJsonLd} />
              {children}
            </CartProvider>
          </WishlistProvider>
        </AuthProvider>
      </body>
    </html>
  );
}
