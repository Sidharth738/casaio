import 'server-only';

import { z } from 'zod';
import { consumeShippingProviderCallLimit } from '@/lib/shipping/quote-request-control';

const BASE_URL = 'https://apiv2.shiprocket.in/v1/external';
const DEFAULT_TIMEOUT_MS = 10_000;
const TOKEN_SAFETY_MS = 60_000;

export type ShiprocketEnvironment = {
  email?: string;
  password?: string;
  timeoutMs?: number;
  operationsEnabled?: boolean;
  rateLookupsEnabled?: boolean;
};

export class ShiprocketError extends Error {
  constructor(
    message: string,
    readonly code: 'configuration' | 'timeout' | 'authentication' | 'provider' | 'invalid_response' | 'operation_disabled' | 'rate_lookup_disabled',
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ShiprocketError';
  }
}

export type ShiprocketOrderItem = {
  name: string;
  sku: string;
  units: number;
  selling_price: number;
  discount?: number;
  tax?: number;
  hsn?: string;
};

/** Payload for Shiprocket's custom/adhoc order endpoint. Values are supplied by trusted server code. */
export type ShiprocketCreateOrderRequest = {
  order_id: string;
  order_date: string;
  pickup_location: string;
  channel_id?: number;
  billing_customer_name: string;
  billing_last_name?: string;
  billing_address: string;
  billing_address_2?: string;
  billing_city: string;
  billing_state: string;
  billing_country: string;
  billing_pincode: string;
  billing_email: string;
  billing_phone: string;
  shipping_is_billing: boolean;
  shipping_customer_name?: string;
  shipping_last_name?: string;
  shipping_address?: string;
  shipping_address_2?: string;
  shipping_city?: string;
  shipping_state?: string;
  shipping_country?: string;
  shipping_pincode?: string;
  shipping_email?: string;
  shipping_phone?: string;
  order_items: ShiprocketOrderItem[];
  payment_method: 'Prepaid';
  sub_total: number;
  length: number;
  breadth: number;
  height: number;
  weight: number;
};

export type ShiprocketCreateOrderResponse = {
  order_id?: number | string;
  shipment_id?: number | string;
  status?: string;
  [key: string]: unknown;
};
export type ShiprocketAwbResponse = {
  awb_assign_status?: number;
  response?: { data?: { awb_code?: string; courier_name?: string; courier_company_id?: number; shipment_id?: number } };
  [key: string]: unknown;
};
export type ShiprocketPickupResponse = {
  pickup_status?: number;
  response?: { pickup_scheduled_date?: string[]; [key: string]: unknown };
  [key: string]: unknown;
};
export type ShiprocketTrackingResponse = {
  tracking_data?: {
    track_status?: number;
    shipment_status?: number;
    shipment_track?: Array<{ current_status?: string; current_status_id?: number; awb_code?: string; courier_name?: string }>;
    shipment_track_activities?: Array<{ date?: string; status?: string; activity?: string; location?: string }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};
export type ShiprocketPickupLocationsResponse = {
  data?: Array<Record<string, unknown>>;
  [key: string]: unknown;
};

export type ShiprocketServiceabilityRequest = {
  pickup_postcode: string;
  delivery_postcode: string;
  cod: 0;
  weight: string;
  length: number;
  breadth: number;
  height: number;
};

export type ShiprocketRequestControl = {
  signal?: AbortSignal;
  deadlineAt?: number;
  /** Called once immediately before each serviceability HTTP request, including a safe 401 retry. */
  beforeRequest?: () => Promise<void>;
  /** Diagnostic hook fired immediately before an outbound provider HTTP call is attempted. */
  onProviderHttpRequest?: () => void;
};
export type ShiprocketTimerApi = {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
};

export type ShiprocketServiceabilityResponse = {
  status?: number;
  data?: {
    available_courier_companies?: Array<Record<string, unknown>>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

const authSchema = z.object({ token: z.string().min(1) }).passthrough();

function parseTokenExpiry(token: string): number | null {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof decoded.exp === 'number' ? decoded.exp * 1000 : null;
  } catch {
    return null;
  }
}

function positiveTimeout(value: number | undefined) {
  return Number.isSafeInteger(value) && Number(value) >= 1000 && Number(value) <= 60_000
    ? Number(value)
    : DEFAULT_TIMEOUT_MS;
}

export class ShiprocketClient {
  private token: string | null = null;
  private tokenExpiresAt = 0;

  constructor(
    private readonly config: ShiprocketEnvironment,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly beforeServiceabilityRequest: () => Promise<void> = consumeShippingProviderCallLimit,
    private readonly timers: ShiprocketTimerApi = { setTimeout, clearTimeout },
  ) {}

  private credentials() {
    if (!this.config.email?.trim() || !this.config.password) {
      throw new ShiprocketError('Shiprocket server credentials are not configured.', 'configuration');
    }
    return { email: this.config.email.trim(), password: this.config.password };
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, mutation = false, control: ShiprocketRequestControl = {}): Promise<T> {
    const token = await this.getToken(control);
    const execute = async (bearer: string) => {
      const remaining = control.deadlineAt === undefined ? Number.POSITIVE_INFINITY : control.deadlineAt - this.now();
      if (remaining <= 0 || control.signal?.aborted) throw new ShiprocketError('Shipping quote deadline exceeded.', 'timeout');
      await control.beforeRequest?.();
      // Rate-limit checks can themselves wait on the distributed limiter. Check again
      // after that wait so no provider request begins after the overall deadline.
      const requestRemaining = control.deadlineAt === undefined ? Number.POSITIVE_INFINITY : control.deadlineAt - this.now();
      if (requestRemaining <= 0 || control.signal?.aborted) throw new ShiprocketError('Shipping quote deadline exceeded.', 'timeout');
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      control.signal?.addEventListener('abort', onAbort, { once: true });
      const timeout = this.timers.setTimeout(() => controller.abort(), Math.max(1, Math.min(positiveTimeout(this.config.timeoutMs), remaining)));
      try {
        control.onProviderHttpRequest?.();
        const response = await this.fetchImpl(`${BASE_URL}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${bearer}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: controller.signal,
          cache: 'no-store',
        });
        let payload: unknown;
        try { payload = await response.json(); } catch { payload = null; }
        return { response, payload };
      } catch {
        if (controller.signal.aborted) throw new ShiprocketError('Shiprocket request timed out.', 'timeout');
        throw new ShiprocketError('Shiprocket could not be reached.', 'provider');
      } finally {
        this.timers.clearTimeout(timeout);
        control.signal?.removeEventListener('abort', onAbort);
      }
    };

    let result = await execute(token);
    if (result.response.status === 401) {
      this.token = null;
      this.tokenExpiresAt = 0;
      // GET is safe to retry after token refresh. Never repeat a mutation after an
      // ambiguous authentication response because provider execution is unknown.
      if (method === 'GET' && !mutation) result = await execute(await this.getToken(control));
      else throw new ShiprocketError('Shiprocket rejected the request credentials; reconcile before retrying.', 'authentication', 401);
    }
    if (!result.response.ok) {
      throw new ShiprocketError(`Shiprocket request failed (${result.response.status}).`, 'provider', result.response.status);
    }
    if (!result.payload || typeof result.payload !== 'object') {
      throw new ShiprocketError('Shiprocket returned an invalid response.', 'invalid_response');
    }
    return result.payload as T;
  }

  private async getToken(control: ShiprocketRequestControl = {}): Promise<string> {
    if (this.token && this.tokenExpiresAt > this.now() + TOKEN_SAFETY_MS) return this.token;
    const remaining = control.deadlineAt === undefined ? Number.POSITIVE_INFINITY : control.deadlineAt - this.now();
    if (remaining <= 0 || control.signal?.aborted) throw new ShiprocketError('Shipping quote deadline exceeded.', 'timeout');
    const credentials = this.credentials();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    control.signal?.addEventListener('abort', onAbort, { once: true });
    const timeout = this.timers.setTimeout(() => controller.abort(), Math.max(1, Math.min(positiveTimeout(this.config.timeoutMs), remaining)));
    try {
      const response = await this.fetchImpl(`${BASE_URL}/auth/login`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(credentials),
        signal: controller.signal,
        cache: 'no-store',
      });
      let payload: unknown;
      try { payload = await response.json(); } catch { payload = null; }
      const parsed = authSchema.safeParse(payload);
      if (!response.ok || !parsed.success) {
        throw new ShiprocketError('Shiprocket authentication failed.', 'authentication', response.status);
      }
      this.token = parsed.data.token;
      // Prefer JWT expiry. Shiprocket documents a 10-day token lifetime; use a
      // conservative nine-day cache if an exp claim is absent.
      this.tokenExpiresAt = parseTokenExpiry(this.token) || this.now() + 9 * 24 * 60 * 60 * 1000;
      return this.token;
    } catch (error) {
      if (error instanceof ShiprocketError) throw error;
      if (controller.signal.aborted) throw new ShiprocketError('Shiprocket authentication timed out.', 'timeout');
      throw new ShiprocketError('Shiprocket authentication failed.', 'authentication');
    } finally {
      this.timers.clearTimeout(timeout);
      control.signal?.removeEventListener('abort', onAbort);
    }
  }

  private assertOperationsEnabled() {
    if (this.config.operationsEnabled !== true) {
      throw new ShiprocketError('Shiprocket shipment operations are disabled.', 'operation_disabled');
    }
  }

  private assertRateLookupsEnabled() {
    if (this.config.rateLookupsEnabled !== true) {
      throw new ShiprocketError('Shiprocket rate lookups are not configured.', 'rate_lookup_disabled');
    }
  }

  /** Read-only Courier Serviceability/Rate endpoint; kept separate from shipment mutation enablement. */
  async getCourierServiceability(input: ShiprocketServiceabilityRequest, control: ShiprocketRequestControl = {}): Promise<ShiprocketServiceabilityResponse> {
    this.assertRateLookupsEnabled();
    const query = new URLSearchParams({
      pickup_postcode: input.pickup_postcode,
      delivery_postcode: input.delivery_postcode,
      cod: '0',
      weight: input.weight,
      length: String(input.length),
      breadth: String(input.breadth),
      height: String(input.height),
    });
    return this.request<ShiprocketServiceabilityResponse>(
      'GET', `/courier/serviceability/?${query.toString()}`, undefined, false,
      { ...control, beforeRequest: this.beforeServiceabilityRequest },
    );
  }

  async createOrder(payload: ShiprocketCreateOrderRequest): Promise<ShiprocketCreateOrderResponse> {
    this.assertOperationsEnabled();
    return this.request<Record<string, unknown>>('POST', '/orders/create/adhoc', payload, true);
  }

  async assignAwb(shipmentId: number, courierId?: number): Promise<ShiprocketAwbResponse> {
    this.assertOperationsEnabled();
    return this.request<Record<string, unknown>>('POST', '/courier/assign/awb', {
      shipment_id: shipmentId,
      ...(courierId === undefined ? {} : { courier_id: courierId }),
    }, true);
  }

  async requestPickup(shipmentId: number, pickupDate?: string[]): Promise<ShiprocketPickupResponse> {
    this.assertOperationsEnabled();
    return this.request<Record<string, unknown>>('POST', '/courier/generate/pickup', {
      shipment_id: [shipmentId],
      ...(pickupDate?.length ? { pickup_date: pickupDate } : {}),
    }, true);
  }

  async getTrackingByAwb(awb: string): Promise<ShiprocketTrackingResponse> {
    if (!/^\w{6,30}$/.test(awb)) throw new ShiprocketError('Tracking reference is invalid.', 'invalid_response');
    return this.request<ShiprocketTrackingResponse>('GET', `/courier/track/awb/${encodeURIComponent(awb)}`);
  }

  async getPickupLocations(): Promise<ShiprocketPickupLocationsResponse> {
    return this.request<ShiprocketPickupLocationsResponse>('GET', '/settings/company/pickup');
  }
}

export function createShiprocketClient(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  now?: () => number,
) {
  const timeoutValue = Number(env.SHIPROCKET_API_TIMEOUT_MS);
  return new ShiprocketClient({
    email: env.SHIPROCKET_EMAIL,
    password: env.SHIPROCKET_PASSWORD,
    timeoutMs: Number.isFinite(timeoutValue) ? timeoutValue : undefined,
    operationsEnabled: env.SHIPROCKET_OPERATIONS_ENABLED === 'true',
    rateLookupsEnabled: env.SHIPROCKET_RATE_LOOKUPS_ENABLED === 'true',
  }, fetchImpl, now);
}

/** Reused within a warm server process so the provider's short-lived auth token is cached. */
export const shiprocketClient = createShiprocketClient();
