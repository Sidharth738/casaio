import { createHash } from 'node:crypto';
import type { ReturnCaseState, ReturnEligibilityOutcome, ReturnReasonCode, ReturnUnitSelection } from '@/types/returns';

export const RETURN_POLICY_REVISION = 'phase-5.3.2-initial';
export const RETURN_WINDOW_HOURS = 168;
export const MAX_RETURN_UNITS_PER_REQUEST = 20;
export const RETURN_REASONS = ['damaged', 'defective', 'wrong_item', 'other'] as const satisfies readonly ReturnReasonCode[];

export interface ParsedReturnRequest {
  reasonCode: ReturnReasonCode;
  description?: string;
  selections: ReturnUnitSelection[];
  fingerprint: string;
}

export function parseReturnRequest(value: unknown): ParsedReturnRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (!RETURN_REASONS.includes(body.reasonCode as ReturnReasonCode)) return null;
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  if (description.length > 1000 || (body.reasonCode === 'other' && description.length < 10)) return null;
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > MAX_RETURN_UNITS_PER_REQUEST) return null;
  const seen = new Set<string>();
  const selections: ReturnUnitSelection[] = [];
  let totalUnits = 0;
  for (const candidate of body.items) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    const entry = candidate as Record<string, unknown>;
    if (typeof entry.itemId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(entry.itemId) ||
        !Array.isArray(entry.unitIndexes) || entry.unitIndexes.length < 1) return null;
    const indexes: number[] = [];
    for (const index of entry.unitIndexes) {
      if (!Number.isSafeInteger(index) || (index as number) < 0 || seen.has(`${entry.itemId}:${index}`)) return null;
      seen.add(`${entry.itemId}:${index}`);
      indexes.push(index as number);
      totalUnits += 1;
      if (totalUnits > MAX_RETURN_UNITS_PER_REQUEST) return null;
    }
    selections.push({ itemId: entry.itemId, unitIndexes: indexes.sort((a, b) => a - b) });
  }
  selections.sort((a, b) => a.itemId.localeCompare(b.itemId));
  const normalized = { reasonCode: body.reasonCode, description: description || undefined, selections };
  const fingerprint = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  return {
    reasonCode: body.reasonCode as ReturnReasonCode,
    ...(description ? { description } : {}),
    selections,
    fingerprint,
  };
}

export function deterministicReturnId(customerId: string, orderId: string, idempotencyKey: string): string {
  return createHash('sha256').update(`${customerId}\0${orderId}\0${idempotencyKey}`).digest('hex');
}

export function deterministicReturnUnitClaimId(orderId: string, itemId: string, unitIndex: number): string {
  return createHash('sha256').update(`${orderId}\0${itemId}\0${unitIndex}`).digest('hex');
}

export type DeliveryTimestampSource = 'verified_provider_delivery_time' | 'unverified_webhook_receipt' | 'missing';

export function evaluateReturnEligibility(input: {
  itemHasStableId: boolean;
  shipmentMatchCount: number;
  shipmentStatus?: unknown;
  reconciliationRequired?: unknown;
  deliveryTimestamp?: unknown;
  timestampSource: DeliveryTimestampSource;
  requestAcceptedAt: string;
  manualReviewReason?: string;
}): { outcome: ReturnEligibilityOutcome; reason: string; deliveryTimestamp?: string } {
  if (!input.itemHasStableId) return { outcome: 'manual_review', reason: 'legacy_item_identity_missing' };
  if (input.shipmentMatchCount !== 1) return { outcome: 'manual_review', reason: 'shipment_association_ambiguous' };
  if (input.reconciliationRequired === true) return { outcome: 'manual_review', reason: 'shipment_reconciliation_required' };
  if (input.shipmentStatus !== 'delivered') return { outcome: 'ineligible', reason: 'shipment_not_carrier_confirmed_delivered' };
  if (input.manualReviewReason) return { outcome: 'manual_review', reason: input.manualReviewReason };
  if (typeof input.deliveryTimestamp !== 'string' || !input.deliveryTimestamp.trim()) {
    return { outcome: 'manual_review', reason: 'delivery_timestamp_missing' };
  }
  const deliveredAtMs = Date.parse(input.deliveryTimestamp);
  if (!Number.isFinite(deliveredAtMs)) return { outcome: 'manual_review', reason: 'delivery_timestamp_malformed' };
  if (input.timestampSource !== 'verified_provider_delivery_time') {
    return {
      outcome: 'manual_review', reason: 'provider_delivery_time_semantics_unverified',
      deliveryTimestamp: new Date(deliveredAtMs).toISOString(),
    };
  }
  const requestAtMs = Date.parse(input.requestAcceptedAt);
  if (!Number.isFinite(requestAtMs)) return { outcome: 'manual_review', reason: 'request_time_invalid' };
  const expiry = deliveredAtMs + RETURN_WINDOW_HOURS * 60 * 60 * 1000;
  return {
    outcome: requestAtMs < expiry ? 'eligible' : 'ineligible',
    reason: requestAtMs < expiry ? 'within_168_hour_window' : '168_hour_window_expired',
    deliveryTimestamp: new Date(deliveredAtMs).toISOString(),
  };
}

const TRANSITIONS: Record<ReturnCaseState, readonly ReturnCaseState[]> = {
  requested: ['under_review', 'evidence_review', 'rejected'],
  under_review: ['approved', 'evidence_review', 'rejected'],
  evidence_review: ['under_review', 'rejected'],
  approved: [],
  rejected: ['closed'],
  closed: [],
};

export function canTransitionReturnState(from: ReturnCaseState, to: ReturnCaseState): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function projectCustomerReturn(record: Record<string, unknown>) {
  const allowedStates: ReturnCaseState[] = ['requested', 'under_review', 'approved', 'rejected', 'evidence_review', 'closed'];
  const asIso = (value: unknown): string | undefined => {
    if (typeof value === 'string') return Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
    if (value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function') {
      const date = (value.toDate as () => Date)();
      return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
    }
    return undefined;
  };
  const decision = record.decision && typeof record.decision === 'object' ? record.decision as Record<string, unknown> : undefined;
  return {
    id: typeof record.id === 'string' ? record.id : undefined,
    orderId: typeof record.orderId === 'string' ? record.orderId : undefined,
    orderNumber: typeof record.orderNumber === 'string' ? record.orderNumber : undefined,
    state: allowedStates.includes(record.state as ReturnCaseState) ? record.state : 'evidence_review',
    stateVersion: Number.isSafeInteger(record.stateVersion) ? record.stateVersion : 0,
    reasonCode: RETURN_REASONS.includes(record.reasonCode as ReturnReasonCode) ? record.reasonCode : 'other',
    description: typeof record.description === 'string' ? record.description : undefined,
    createdAt: asIso(record.createdAt),
    updatedAt: asIso(record.updatedAt),
    ...(decision && (decision.state === 'approved' || decision.state === 'rejected')
      ? { decision: { state: decision.state, decidedAt: asIso(decision.decidedAt) } }
      : {}),
  };
}

export function projectCustomerReturnItems(records: Record<string, unknown>[]) {
  const grouped = new Map<string, { title: string; variantSku?: string; quantity: number }>();
  for (const item of records) {
    const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Order item';
    const variantSku = typeof item.variantSku === 'string' ? item.variantSku : undefined;
    const key = `${title}\0${variantSku || ''}`;
    const existing = grouped.get(key);
    if (existing) existing.quantity += 1;
    else grouped.set(key, { title, ...(variantSku ? { variantSku } : {}), quantity: 1 });
  }
  return [...grouped.values()];
}

export function projectCustomerReturnHistoryEvent(record: Record<string, unknown>) {
  const validStates: ReturnCaseState[] = ['requested', 'under_review', 'approved', 'rejected', 'evidence_review', 'closed'];
  const state = validStates.includes(record.nextState as ReturnCaseState) ? record.nextState as ReturnCaseState : null;
  if (!state) return null;
  const createdAt = typeof record.createdAt === 'string'
    ? record.createdAt
    : record.createdAt && typeof record.createdAt === 'object' && 'toDate' in record.createdAt && typeof record.createdAt.toDate === 'function'
      ? (record.createdAt.toDate as () => Date)().toISOString()
      : undefined;
  return { state, ...(createdAt ? { createdAt } : {}) };
}
