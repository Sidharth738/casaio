type Bucket = { count: number; resetAt: number };
export type RateLimitResult = { allowed: boolean; retryAfterSeconds: number; available: boolean };

const buckets = new Map<string, Bucket>();
const localLeases = new Map<string, { token: string; expiresAt: number }>();
const MAX_BUCKETS = 10_000;
export type DistributedLeaseResult = { acquired: boolean; available: boolean };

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

export async function consumeProductionRateLimit(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
  const url = process.env.UPSTASH_REDIS_REST_URL?.replace(/\/$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  const requireDistributed = process.env.NODE_ENV === 'production' || process.env.REQUIRE_DISTRIBUTED_RATE_LIMIT === 'true';
  if (!url || !token) {
    if (requireDistributed) return { allowed: false, retryAfterSeconds: 60, available: false };
    return consumeRateLimit(key, limit, windowSeconds * 1000);
  }

  try {
    const script = "local count = redis.call('INCR', KEYS[1]); if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; local ttl = redis.call('TTL', KEYS[1]); return {count, ttl}";
    const response = await fetch(`${url}/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([script, [`casaio:ratelimit:${key}`], [String(windowSeconds)]]),
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) throw new Error('Rate-limit provider rejected request');
    const payload = await response.json() as { result?: unknown; error?: unknown };
    if (payload.error || !Array.isArray(payload.result) || payload.result.length !== 2) throw new Error('Invalid rate-limit provider response');
    const count = Number(payload.result[0]);
    const ttl = Number(payload.result[1]);
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(ttl) || ttl <= 0) throw new Error('Invalid rate-limit provider response');
    return { allowed: count <= limit, retryAfterSeconds: windowSeconds, available: true };
  } catch {
    if (requireDistributed) return { allowed: false, retryAfterSeconds: 60, available: false };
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
): Promise<DistributedLeaseResult> {
  const url = env.UPSTASH_REDIS_REST_URL?.replace(/\/$/, '');
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  const requireDistributed = env.NODE_ENV === 'production' || env.REQUIRE_DISTRIBUTED_RATE_LIMIT === 'true';
  const localAcquire = (): DistributedLeaseResult => {
    const now = Date.now();
    const current = localLeases.get(key);
    if (current && current.expiresAt > now) return { acquired: false, available: true };
    localLeases.set(key, { token: leaseToken, expiresAt: now + ttlSeconds * 1000 });
    return { acquired: true, available: true };
  };
  if (!url || !token) return requireDistributed ? { acquired: false, available: false } : localAcquire();

  try {
    const script = "return redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2])";
    const response = await fetchImpl(`${url}/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([script, [`casaio:lease:${key}`], [leaseToken, String(ttlSeconds)]]),
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) throw new Error('Lease provider rejected request');
    const payload = await response.json() as { result?: unknown; error?: unknown };
    if (payload.error || (payload.result !== 'OK' && payload.result !== null)) throw new Error('Invalid lease response');
    return { acquired: payload.result === 'OK', available: true };
  } catch {
    return requireDistributed ? { acquired: false, available: false } : localAcquire();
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
