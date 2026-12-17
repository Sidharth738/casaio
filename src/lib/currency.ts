export const BASE_CURRENCY = 'INR' as const;
export const DEFAULT_REGION_CODE = 'IN' as const;
export const EXCHANGE_RATE_MAX_AGE_MS = 25 * 60 * 60 * 1000;
export const EXCHANGE_RATE_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export type SupportedCurrency =
  | 'INR'
  | 'USD'
  | 'GBP'
  | 'EUR'
  | 'AED'
  | 'SGD'
  | 'AUD'
  | 'CAD'
  | 'JPY';

export interface RegionOption {
  code: string;
  name: string;
  currency: SupportedCurrency;
  locale: string;
  callingCode: string;
}

export const REGIONS: RegionOption[] = [
  { code: 'IN', name: 'India', currency: 'INR', locale: 'en-IN', callingCode: '+91' },
  { code: 'US', name: 'United States', currency: 'USD', locale: 'en-US', callingCode: '+1' },
  { code: 'GB', name: 'United Kingdom', currency: 'GBP', locale: 'en-GB', callingCode: '+44' },
  { code: 'DE', name: 'Germany', currency: 'EUR', locale: 'de-DE', callingCode: '+49' },
  { code: 'FR', name: 'France', currency: 'EUR', locale: 'fr-FR', callingCode: '+33' },
  { code: 'IT', name: 'Italy', currency: 'EUR', locale: 'it-IT', callingCode: '+39' },
  { code: 'ES', name: 'Spain', currency: 'EUR', locale: 'es-ES', callingCode: '+34' },
  { code: 'NL', name: 'Netherlands', currency: 'EUR', locale: 'nl-NL', callingCode: '+31' },
  { code: 'IE', name: 'Ireland', currency: 'EUR', locale: 'en-IE', callingCode: '+353' },
  { code: 'AE', name: 'United Arab Emirates', currency: 'AED', locale: 'en-AE', callingCode: '+971' },
  { code: 'SG', name: 'Singapore', currency: 'SGD', locale: 'en-SG', callingCode: '+65' },
  { code: 'AU', name: 'Australia', currency: 'AUD', locale: 'en-AU', callingCode: '+61' },
  { code: 'CA', name: 'Canada', currency: 'CAD', locale: 'en-CA', callingCode: '+1' },
  { code: 'JP', name: 'Japan', currency: 'JPY', locale: 'ja-JP', callingCode: '+81' },
];

/** Countries enabled for new checkout orders. This is not a provider serviceability guarantee. */
export const INITIAL_LAUNCH_COUNTRY_CODES = ['IN'] as const;

export const INITIAL_LAUNCH_COUNTRIES: RegionOption[] = INITIAL_LAUNCH_COUNTRY_CODES.map((code) =>
  REGIONS.find((region) => region.code === code)!,
);

export function getInitialLaunchCountry(country: string) {
  const normalized = country.trim().toLowerCase();
  if (!normalized) return undefined;
  return INITIAL_LAUNCH_COUNTRIES.find((region) =>
    region.code.toLowerCase() === normalized || region.name.toLowerCase() === normalized,
  );
}

export const SUPPORTED_CURRENCIES = REGIONS.map((region) => region.currency);

export interface ExchangeRateSnapshot {
  rates: Record<string, number>;
  asOf: string | null;
}

export function normalizeExchangeRateSnapshot(payload: unknown, now = Date.now()): ExchangeRateSnapshot {
  const fallback: ExchangeRateSnapshot = { rates: { [BASE_CURRENCY]: 1 }, asOf: null };
  if (!payload || typeof payload !== 'object') return fallback;

  const data = payload as {
    base?: unknown;
    rates?: unknown;
    asOf?: unknown;
    fetchedAt?: unknown;
    fallback?: unknown;
  };
  if (data.base !== BASE_CURRENCY || data.fallback === true || !data.rates || typeof data.rates !== 'object') return fallback;

  const fetchedAt = typeof data.fetchedAt === 'string' ? Date.parse(data.fetchedAt) : NaN;
  const age = now - fetchedAt;
  if (!Number.isFinite(fetchedAt) || age < -EXCHANGE_RATE_MAX_FUTURE_SKEW_MS || age > EXCHANGE_RATE_MAX_AGE_MS) return fallback;

  const rates: Record<string, number> = { [BASE_CURRENCY]: 1 };
  for (const currency of SUPPORTED_CURRENCIES) {
    if (currency === BASE_CURRENCY) continue;
    const rate = (data.rates as Record<string, unknown>)[currency];
    if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) rates[currency] = rate;
  }

  const asOf = typeof data.asOf === 'string' && Number.isFinite(Date.parse(data.asOf)) ? data.asOf : null;
  return { rates, asOf };
}

export function getRegion(code: string) {
  return REGIONS.find((region) => region.code === code) || REGIONS.find((region) => region.code === DEFAULT_REGION_CODE)!;
}

export function getRegionCodeForCountry(country: string) {
  const normalized = country.trim().toLowerCase();
  return REGIONS.find((region) =>
    region.code.toLowerCase() === normalized || region.name.toLowerCase() === normalized,
  )?.code || 'IN';
}

export function formatConvertedCurrency(
  amountInr: number,
  currency: SupportedCurrency,
  rate: number,
  locale: string,
) {
  const canConvert = currency === BASE_CURRENCY || (Number.isFinite(rate) && rate > 0);
  const displayCurrency = canConvert ? currency : BASE_CURRENCY;
  const amount = displayCurrency === BASE_CURRENCY ? amountInr : amountInr * rate;
  const displayLocale = displayCurrency === BASE_CURRENCY ? 'en-IN' : locale;
  return new Intl.NumberFormat(displayLocale, {
    style: 'currency',
    currency: displayCurrency,
  }).format(amount);
}
