import { createHash } from 'node:crypto';
import {
  consumeProductionRateLimit,
  type DistributedDiagnosticOptions,
  type DistributedFailureDiagnostic,
  type RateLimitResult,
} from '@/lib/security/rate-limit';
import {
  SHIPPING_PROVIDER_CALL_LIMIT,
  SHIPPING_PROVIDER_CALL_WINDOW_SECONDS,
  SHIPPING_QUOTE_REQUEST_LIMIT,
  SHIPPING_QUOTE_REQUEST_WINDOW_SECONDS,
} from '@/lib/shipping/quote-config';

export class ShippingQuoteLimitError extends Error {
  constructor(
    readonly status: 429 | 503,
    readonly retryAfterSeconds: number,
    message: string,
    readonly diagnostic?: DistributedFailureDiagnostic,
  ) {
    super(message);
  }
}

type RateLimiter = (
  key: string,
  limit: number,
  windowSeconds: number,
  options?: DistributedDiagnosticOptions,
) => Promise<RateLimitResult>;

function userKey(userId: string) {
  return createHash('sha256').update(userId).digest('hex');
}

async function requireLimit(
  key: string,
  limit: number,
  windowSeconds: number,
  limiter: RateLimiter = consumeProductionRateLimit,
) {
  let diagnostic: DistributedFailureDiagnostic | undefined;
  const result = limiter === consumeProductionRateLimit
    ? await limiter(key, limit, windowSeconds, { onFailure: (value) => { diagnostic = value; } })
    : await limiter(key, limit, windowSeconds);
  if (!result.available) {
    throw new ShippingQuoteLimitError(
      503,
      Math.max(1, result.retryAfterSeconds),
      'Shipping estimates are temporarily unavailable. Please retry later.',
      diagnostic,
    );
  }
  if (!result.allowed) {
    throw new ShippingQuoteLimitError(429, Math.max(1, result.retryAfterSeconds), 'Too many shipping estimate requests. Please wait before retrying.');
  }
}

export function consumeShippingQuoteRequestLimit(userId: string, limiter: RateLimiter = consumeProductionRateLimit) {
  return requireLimit(`shipping-quote-user:${userKey(userId)}`, SHIPPING_QUOTE_REQUEST_LIMIT, SHIPPING_QUOTE_REQUEST_WINDOW_SECONDS, limiter);
}

/** Called immediately before each provider lookup so aggregate quota measures provider calls, not HTTP requests. */
export function consumeShippingProviderCallLimit(limiter: RateLimiter = consumeProductionRateLimit) {
  return requireLimit('shiprocket-serviceability-global', SHIPPING_PROVIDER_CALL_LIMIT, SHIPPING_PROVIDER_CALL_WINDOW_SECONDS, limiter);
}
