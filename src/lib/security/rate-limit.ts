type Bucket = { count: number; resetAt: number };
export type RateLimitResult = { allowed: boolean; retryAfterSeconds: number; available: boolean };

export type DistributedFailureCategory =
  | 'missing_configuration'
  | 'http_error'
  | 'timeout'
  | 'network_error'
  | 'invalid_json'
  | 'provider_error_payload'
  | 'invalid_result_shape'
  | 'unexpected_error';

export type DistributedFailureDiagnostic = {
  operation: 'rate_limit' | 'concurrency_lease_acquire';
  errorCategory: DistributedFailureCategory;
  httpStatus: number | null;
  errorCode: string | null;
  requireDistributed: boolean;
  hasUrl: boolean;
  hasToken: boolean;
};

export type DistributedDiagnosticOptions = {
  onFailure?: (diagnostic: DistributedFailureDiagnostic) => void;
};

const buckets = new Map<string, Bucket>();
const localLeases = new Map<string, { token: string; expiresAt: number }>();
const MAX_BUCKETS = 10_000;
export type DistributedLeaseResult = { acquired: boolean; available: boolean };

class DistributedProviderError extends Error {
  constructor(
    readonly errorCategory: DistributedFailureCategory,
    readonly httpStatus: number | null,
    readonly errorCode: string | null,
  ) {
    super(errorCategory);
  }
}

function sanitizeUpstashErrorCode(rawError: unknown, httpStatus: number | null): string {
  if (typeof rawError === 'string') {
    if (/unauthorized/i.test(rawError)) return 'UPSTASH_UNAUTHORIZED';
    if (/wrongpass/i.test(rawError)) return 'REDIS_WRONGPASS';
    if (/noperm/i.test(rawError)) return 'REDIS_NOPERM';
    if (/daily request limit|max.*request|quota|rate limit/i.test(rawError)) return 'UPSTASH_QUOTA_EXCEEDED';
    if (/wrong number of arguments/i.test(rawError)) return 'REDIS_ERR_ARITY';
    if (/syntax error/i.test(rawError)) return 'REDIS_ERR_SYNTAX';
    if (/value is not an integer/i.test(rawError)) return 'REDIS_ERR_NOT_INTEGER';
    if (/error running script|user_script|noscript/i.test(rawError)) return 'REDIS_ERR_SCRIPT';
    const keyword = rawError.trim().match(/^([A-Z][A-Z0-9_]{1,24})\b/)?.[1];
    if (keyword) return `REDIS_${keyword}`;
  }
  return httpStatus !== null ? `HTTP_${httpStatus}` : 'PROVIDER_ERROR';
}

function extractSafeErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = (error as { code?: unknown; cause?: { code?: unknown } }).code
    ?? (error as { cause?: { code?: unknown } }).cause?.code;
  if (typeof candidate === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(candidate)) return candidate;
  if (error instanceof Error && /^[A-Za-z0-9_]{1,40}$/.test(error.name)) return error.name;
  return null;
}

function buildDistributedFailureDiagnostic(
  operation: DistributedFailureDiagnostic['operation'],
  error: unknown,
  requireDistributed: boolean,
  hasUrl: boolean,
  hasToken: boolean,
): DistributedFailureDiagnostic {
  if (error instanceof DistributedProviderError) {
    return {
      operation,
      errorCategory: error.errorCategory,
      httpStatus: error.httpStatus,
      errorCode: error.errorCode,
      requireDistributed,
      hasUrl,
      hasToken,
    };
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return {
      operation,
      errorCategory: 'timeout',
      httpStatus: null,
      errorCode: error.name,
      requireDistributed,
      hasUrl,
      hasToken,
    };
  }
  if (error instanceof SyntaxError) {
    return {
      operation,
      errorCategory: 'invalid_json',
      httpStatus: null,
      errorCode: 'SyntaxError',
      requireDistributed,
      hasUrl,
      hasToken,
    };
  }
  const safeCode = extractSafeErrorCode(error);
  const isNetwork = error instanceof TypeError || Boolean(
    safeCode && /^(ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ERR_INVALID_URL|UND_ERR_)/.test(safeCode),
  );
  return {
    operation,
    errorCategory: isNetwork ? 'network_error' : 'unexpected_error',
    httpStatus: null,
    errorCode: safeCode || 'UNKNOWN',
    requireDistributed,
    hasUrl,
    hasToken,
  };
}

function missingConfigCode(hasUrl: boolean, hasToken: boolean): string {
  if (!hasUrl && !hasToken) return 'MISSING_URL_AND_TOKEN';
  return !hasUrl ? 'MISSING_URL' : 'MISSING_TOKEN';
}

async function postUpstashEval(
  url: string,
  token: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<{ httpStatus: number; payload: { result?: unknown; error?: unknown } }> {
  const response = await fetchImpl(`${url}/eval`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(1500),
  });
  if (!response.ok) {
    const errorBody = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new DistributedProviderError('http_error', response.status, sanitizeUpstashErrorCode(errorBody?.error, response.status));
  }
  let payload: { result?: unknown; error?: unknown };
  try {
    payload = await response.json() as { result?: unknown; error?: unknown };
  } catch {
    throw new DistributedProviderError('invalid_json', response.status, 'INVALID_JSON');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new DistributedProviderError('invalid_result_shape', response.status, 'NON_OBJECT_PAYLOAD');
  }
  if (payload.error) {
    throw new DistributedProviderError('provider_error_payload', response.status, sanitizeUpstashErrorCode(payload.error, response.status));
  }
  return { httpStatus: response.status, payload };
}

export function consumeRateLimit(key: string, limit: number, windowMs: number, now = Date.now()): RateLimitResult {
  const current = buckets.get(key);
  if (!current || current.resetAt <= now) {
    if (buckets.size >= MAX_BUCKETS) buckets.clear();
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSeconds: Math.ceil(windowMs / 1000), available: true };
  }
  if (current.count >= limit) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000)), available: true };
  }
  current.count += 1;
  return { allowed: true, retryAfterSeconds: Math.ceil((current.resetAt - now) / 1000), available: true };
}

export async function consumeProductionRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
  options?: DistributedDiagnosticOptions,
): Promise<RateLimitResult> {
  const url = process.env.UPSTASH_REDIS_REST_URL?.replace(/\/$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  const hasUrl = Boolean(url);
  const hasToken = Boolean(token);
  const requireDistributed = process.env.NODE_ENV === 'production' || process.env.REQUIRE_DISTRIBUTED_RATE_LIMIT === 'true';
  if (!url || !token) {
    if (requireDistributed) {
      options?.onFailure?.({
        operation: 'rate_limit',
        errorCategory: 'missing_configuration',
        httpStatus: null,
        errorCode: missingConfigCode(hasUrl, hasToken),
        requireDistributed,
        hasUrl,
        hasToken,
      });
      return { allowed: false, retryAfterSeconds: 60, available: false };
    }
    return consumeRateLimit(key, limit, windowSeconds * 1000);
  }

  try {
    const script = "local count = redis.call('INCR', KEYS[1]); if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; local ttl = redis.call('TTL', KEYS[1]); return {count, ttl}";
    const { httpStatus, payload } = await postUpstashEval(
      url,
      token,
      [script, [`casaio:ratelimit:${key}`], [String(windowSeconds)]],
      fetch,
    );
    if (!Array.isArray(payload.result) || payload.result.length !== 2) {
      throw new DistributedProviderError('invalid_result_shape', httpStatus, 'INVALID_RATE_LIMIT_RESULT');
    }
    const count = Number(payload.result[0]);
    const ttl = Number(payload.result[1]);
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(ttl) || ttl <= 0) {
      throw new DistributedProviderError('invalid_result_shape', httpStatus, 'INVALID_RATE_LIMIT_VALUES');
    }
    return { allowed: count <= limit, retryAfterSeconds: windowSeconds, available: true };
  } catch (error) {
    if (requireDistributed) {
      options?.onFailure?.(buildDistributedFailureDiagnostic('rate_limit', error, requireDistributed, hasUrl, hasToken));
      return { allowed: false, retryAfterSeconds: 60, available: false };
    }
    return consumeRateLimit(key, limit, windowSeconds * 1000);
  }
}

/**
 * A short distributed per-user lease prevents simultaneous provider fan-out.
 * Production fails closed if Upstash is unavailable; local memory is for dev/tests only.
 */
export async function acquireProductionConcurrencyLease(
  key: string,
  leaseToken: string,
  ttlSeconds: number,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  options?: DistributedDiagnosticOptions,
): Promise<DistributedLeaseResult> {
  const url = env.UPSTASH_REDIS_REST_URL?.replace(/\/$/, '');
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  const hasUrl = Boolean(url);
  const hasToken = Boolean(token);
  const requireDistributed = env.NODE_ENV === 'production' || env.REQUIRE_DISTRIBUTED_RATE_LIMIT === 'true';
  const localAcquire = (): DistributedLeaseResult => {
    const now = Date.now();
    const current = localLeases.get(key);
    if (current && current.expiresAt > now) return { acquired: false, available: true };
    localLeases.set(key, { token: leaseToken, expiresAt: now + ttlSeconds * 1000 });
    return { acquired: true, available: true };
  };
  if (!url || !token) {
    if (requireDistributed) {
      options?.onFailure?.({
        operation: 'concurrency_lease_acquire',
        errorCategory: 'missing_configuration',
        httpStatus: null,
        errorCode: missingConfigCode(hasUrl, hasToken),
        requireDistributed,
        hasUrl,
        hasToken,
      });
      return { acquired: false, available: false };
    }
    return localAcquire();
  }

  try {
    const script = "return redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2])";
    const { httpStatus, payload } = await postUpstashEval(
      url,
      token,
      [script, [`casaio:lease:${key}`], [leaseToken, String(ttlSeconds)]],
      fetchImpl,
    );
    if (payload.result !== 'OK' && payload.result !== null) {
      throw new DistributedProviderError('invalid_result_shape', httpStatus, 'INVALID_LEASE_RESULT');
    }
    return { acquired: payload.result === 'OK', available: true };
  } catch (error) {
    if (requireDistributed) {
      options?.onFailure?.(buildDistributedFailureDiagnostic('concurrency_lease_acquire', error, requireDistributed, hasUrl, hasToken));
      return { acquired: false, available: false };
    }
    return localAcquire();
  }
}

/** Compare-and-delete prevents one request from releasing another request's lease. */
export async function releaseProductionConcurrencyLease(
  key: string,
  leaseToken: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const url = env.UPSTASH_REDIS_REST_URL?.replace(/\/$/, '');
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  const requireDistributed = env.NODE_ENV === 'production' || env.REQUIRE_DISTRIBUTED_RATE_LIMIT === 'true';
  if (!url || !token) {
    if (requireDistributed) return false;
    const current = localLeases.get(key);
    if (current?.token !== leaseToken) return false;
    return localLeases.delete(key);
  }
  try {
    const script = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";
    const response = await fetchImpl(`${url}/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([script, [`casaio:lease:${key}`], [leaseToken]]),
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return false;
    const payload = await response.json() as { result?: unknown; error?: unknown };
    return !payload.error && Number(payload.result) === 1;
  } catch {
    return false;
  }
}

export function getClientAddress(request: Request): string {
  // Only trust the first forwarded address when the deployment's proxy strips
  // and rewrites this header. Otherwise fall back to a shared bucket.
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded && forwarded.length <= 64 ? forwarded : 'unknown-proxy';
}
