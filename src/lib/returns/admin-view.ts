import type { ReturnCaseState, ReturnReasonCode } from '@/types/returns';

export const RETURN_CASE_STATES: ReturnCaseState[] = ['requested', 'under_review', 'evidence_review', 'approved', 'rejected', 'closed'];
export const RETURN_REASON_CODES: ReturnReasonCode[] = ['damaged', 'defective', 'wrong_item', 'other'];
export const APPROVED_RETURN_WARNING = 'Return approved. This does not mean a refund has been issued.';

const REASON_LABELS: Record<ReturnReasonCode, string> = {
  damaged: 'Damaged', defective: 'Defective', wrong_item: 'Wrong item', other: 'Other',
};

export function returnReasonLabel(value: unknown) {
  return RETURN_REASON_CODES.includes(value as ReturnReasonCode) ? REASON_LABELS[value as ReturnReasonCode] : 'Other';
}

export function returnStateLabel(value: unknown) {
  const labels: Record<ReturnCaseState, string> = {
    requested: 'Requested', under_review: 'Under review', evidence_review: 'Evidence review',
    approved: 'Approved', rejected: 'Rejected', closed: 'Closed',
  };
  return RETURN_CASE_STATES.includes(value as ReturnCaseState) ? labels[value as ReturnCaseState] : 'Unknown';
}

export function eligibilityReasonLabel(value: unknown) {
  const labels: Record<string, string> = {
    legacy_item_identity_missing: 'Legacy order item has no stable item identity.',
    shipment_association_ambiguous: 'The item could not be matched to exactly one shipment.',
    shipment_reconciliation_required: 'The shipment has an unresolved carrier reconciliation warning.',
    shipment_not_carrier_confirmed_delivered: 'No carrier-confirmed delivered state was available when requested.',
    provider_delivery_time_semantics_unverified: 'The carrier timestamp is recorded, but its meaning or timezone has not been verified.',
    delivery_timestamp_missing: 'No delivery timestamp was available.',
    delivery_timestamp_malformed: 'The stored delivery timestamp could not be interpreted.',
    request_time_invalid: 'The request time could not be interpreted.',
    within_168_hour_window: 'The server recorded the request within the configured return window.',
    '168_hour_window_expired': 'The server found the configured return window had expired.',
  };
  if (typeof value !== 'string') return 'Eligibility evidence is missing or malformed and needs manual review.';
  return labels[value] || 'The recorded eligibility reason is not recognized and needs manual review.';
}

export function adminDateTime(value: unknown): string | null {
  try {
    const date = value instanceof Date ? value
      : typeof value === 'string' ? new Date(value)
        : value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function'
          ? (value.toDate as () => Date)()
          : null;
    return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
  } catch { return null; }
}

export function projectAdminEligibility(value: unknown) {
  if (!Array.isArray(value) || value.length === 0) return [{
    outcome: 'manual_review', reason: 'Eligibility evidence is missing or malformed and needs manual review.',
  }];
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return {
      outcome: 'manual_review', reason: 'An eligibility evidence entry is malformed and needs manual review.',
    };
    const item = entry as Record<string, unknown>;
    const source = item.timestampSource === 'verified_provider_delivery_time' ? 'Verified provider event timestamp'
      : item.timestampSource === 'unverified_webhook_receipt' ? 'Webhook receipt time; provider timestamp semantics are unverified'
        : 'No trusted delivery timestamp available';
    const outcome = ['eligible', 'ineligible', 'manual_review'].includes(String(item.outcome)) ? item.outcome : 'manual_review';
    return {
      ...(typeof item.shipmentId === 'string' ? { shipmentId: item.shipmentId } : {}),
      ...(typeof item.parcelId === 'string' ? { parcelId: item.parcelId } : {}),
      outcome,
      reason: eligibilityReasonLabel(item.reason),
      timestampSource: source,
      ...(adminDateTime(item.deliveryTimestamp) ? { deliveryTimestamp: adminDateTime(item.deliveryTimestamp) } : {}),
      ...(adminDateTime(item.evaluatedAt) ? { evaluatedAt: adminDateTime(item.evaluatedAt) } : {}),
    };
  });
}

export const RETURN_TRANSITIONS: Record<ReturnCaseState, ReturnCaseState[]> = {
  requested: ['under_review', 'rejected'],
  under_review: ['approved', 'evidence_review', 'rejected'],
  evidence_review: ['under_review', 'rejected'],
  approved: [], rejected: ['closed'], closed: [],
};

export function projectAdminReturnListItem(record: Record<string, unknown>, id: string, items: Record<string, unknown>[]) {
  return {
    id,
    orderId: typeof record.orderId === 'string' ? record.orderId : '',
    orderNumber: typeof record.orderNumber === 'string' ? record.orderNumber : (typeof record.orderId === 'string' ? record.orderId : ''),
    state: RETURN_CASE_STATES.includes(record.state as ReturnCaseState) ? record.state as ReturnCaseState : 'evidence_review',
    stateVersion: Number.isSafeInteger(record.stateVersion) ? record.stateVersion as number : 0,
    reasonCode: RETURN_REASON_CODES.includes(record.reasonCode as ReturnReasonCode) ? record.reasonCode as ReturnReasonCode : 'other',
    description: typeof record.description === 'string' ? record.description : undefined,
    createdAt: adminDateTime(record.createdAt),
    updatedAt: adminDateTime(record.updatedAt),
    items: items.map((item) => ({
      title: typeof item.title === 'string' ? item.title : 'Order item',
      variantSku: typeof item.variantSku === 'string' ? item.variantSku : undefined,
    })),
  };
}
