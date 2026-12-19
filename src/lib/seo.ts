import type { Metadata } from 'next';

export const SITE_NAME = 'Casaio';
export const SITE_DESCRIPTION =
  'Discover premium home decor, modern furniture, decorative lighting and artisan-inspired accessories at Casaio. Explore curated collections and shop online.';
export const SITE_URL = 'https://casaio.in';

interface PageMetadataOptions {
  title: string;
  description: string;
  path: string;
  image?: string;
  imageAlt?: string;
  robots?: Metadata['robots'];
}

export function absoluteUrl(path = '/') {
  return `${SITE_URL}${path.startsWith('/') ? path : `/${path}`}`;
}

export function cleanDescription(value: string, maxLength = 160) {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length > maxLength
    ? `${normalized.slice(0, maxLength - 3).trimEnd()}...`
    : normalized;
}

export function isSubstantiveDescription(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length >= 24 && normalized.split(' ').length >= 4;
}

export function descriptionOrFallback(value: unknown, fallback: string, maxLength = 160) {
  return cleanDescription(isSubstantiveDescription(value) ? value : fallback, maxLength);
}

export function createPageMetadata({
  title,
  description,
  path,
  image = absoluteUrl('/casaio-logo.jpeg'),
  imageAlt = `${SITE_NAME} home furnishings`,
  robots,
}: PageMetadataOptions): Metadata {
  const socialTitle = `${title} | ${SITE_NAME}`;
  return {
    title,
    description,
    alternates: {
      canonical: path,
      languages: {
        'en-IN': path,
        'x-default': path,
      },
    },
    category: 'Home decor and furnishings',
    other: {
      'geo.region': 'IN',
      'geo.placename': 'India',
      'content-language': 'en-IN',
    },
    openGraph: {
      title: socialTitle,
      description,
      url: absoluteUrl(path),
      siteName: SITE_NAME,
      type: 'website',
      images: [{ url: image, alt: imageAlt }],
    },
    twitter: {
      card: 'summary_large_image',
      title: socialTitle,
      description,
      images: [image],
    },
    ...(robots ? { robots } : {}),
  };
}

export function safeJsonLd(value: unknown) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export const organizationJsonLd = {
  '@context': 'https://schema.org',
  '@type': 'Organization',
  '@id': `${SITE_URL}/#organization`,
  name: SITE_NAME,
  url: SITE_URL,
  logo: absoluteUrl('/casaio-logo.jpeg'),
  description: SITE_DESCRIPTION,
  email: 'casaio.official@gmail.com',
  areaServed: [
    {
      '@type': 'Country',
      name: 'India',
      identifier: 'IN',
    },
  ],
  currenciesAccepted: 'INR',
  paymentAccepted: 'Razorpay, UPI, Cards',
  priceRange: 'INR',
  availableLanguage: ['English', 'Hindi'],
  contactPoint: {
    '@type': 'ContactPoint',
    contactType: 'customer support',
    email: 'casaio.official@gmail.com',
    areaServed: 'IN',
    availableLanguage: ['English', 'Hindi'],
  },
  knowsAbout: [
    'Home decor',
    'Furniture',
    'Decorative lighting',
    'Online shopping',
  ],
  sameAs: ['https://www.instagram.com/casaio.official/'],
};

export const websiteJsonLd = {
  '@context': 'https://schema.org',
  '@type': 'WebSite',
  '@id': `${SITE_URL}/#website`,
  name: SITE_NAME,
  url: SITE_URL,
  publisher: { '@id': `${SITE_URL}/#organization` },
  inLanguage: 'en-IN',
  potentialAction: {
    '@type': 'SearchAction',
    target: {
      '@type': 'EntryPoint',
      urlTemplate: `${SITE_URL}/products?q={search_term_string}`,
    },
    'query-input': 'required name=search_term_string',
  },
};
