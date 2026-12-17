export const DEFAULT_SHIPPING_QUOTE_TTL_SECONDS = 15 * 60;

export function getShippingQuoteTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SHIPROCKET_QUOTE_TTL_SECONDS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_SHIPPING_QUOTE_TTL_SECONDS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 60 && parsed <= 60 * 60
    ? parsed
    : DEFAULT_SHIPPING_QUOTE_TTL_SECONDS;
}

/** Bounds synchronous provider fan-out for one authenticated quote request. */
export const MAX_PARCELS_PER_SHIPPING_QUOTE = 30;
export const SHIPPING_RATE_LOOKUP_CONCURRENCY = 5;
export const SHIPPING_QUOTE_DEADLINE_MS = 90_000;
export const SHIPPING_QUOTE_LEASE_SECONDS = 125;
export const SHIPPING_QUOTE_REQUEST_LIMIT = 5;
export const SHIPPING_QUOTE_REQUEST_WINDOW_SECONDS = 5 * 60;
export const SHIPPING_PROVIDER_CALL_LIMIT = 120;
export const SHIPPING_PROVIDER_CALL_WINDOW_SECONDS = 60;
