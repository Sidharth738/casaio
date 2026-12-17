export interface EligiblePrepaidCourier {
  courierId: number;
  courierName: string;
  amountINR: number;
}

export type CourierSelectionResult =
  | { ok: true; courier: EligiblePrepaidCourier }
  | { ok: false; reason: 'no_serviceable_courier' | 'invalid_provider_response' };

/** The request itself is cod=0; each returned eligible row must still carry a usable prepaid quote. */
export function selectCheapestPrepaidCourier(response: unknown): CourierSelectionResult {
  if (!response || typeof response !== 'object') return { ok: false, reason: 'invalid_provider_response' };
  const root = response as Record<string, unknown>;
  const data = root.data && typeof root.data === 'object' ? root.data as Record<string, unknown> : null;
  const companies = data?.available_courier_companies;
  if (root.status !== 200 || !Array.isArray(companies)) return { ok: false, reason: 'invalid_provider_response' };
  const eligible: EligiblePrepaidCourier[] = [];
  for (const candidate of companies) {
    if (!candidate || typeof candidate !== 'object') continue;
    const row = candidate as Record<string, unknown>;
    const courierId = row.courier_company_id;
    const courierName = row.courier_name;
    const amountINR = row.freight_charge;
    if (!Number.isSafeInteger(courierId) || (courierId as number) <= 0 ||
        typeof courierName !== 'string' || !courierName.trim() || row.blocked !== 0 ||
        typeof amountINR !== 'number' || !Number.isFinite(amountINR) || amountINR <= 0 ||
        Math.abs(amountINR * 100 - Math.round(amountINR * 100)) > 0.000001) continue;
    eligible.push({ courierId: courierId as number, courierName: courierName.trim(), amountINR });
  }
  if (!eligible.length) return { ok: false, reason: companies.length === 0 ? 'no_serviceable_courier' : 'invalid_provider_response' };
  eligible.sort((a, b) => a.amountINR - b.amountINR || a.courierId - b.courierId);
  return { ok: true, courier: eligible[0] };
}
