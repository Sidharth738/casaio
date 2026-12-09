import { createHash } from 'node:crypto';

export const SUPPLIER_EARNINGS_POLICY_VERSION = 1;
export const SUPPLIER_RETURN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_SETTLEMENT_EARNING_UNITS = 30;

export type SupplierEarningReviewState =
  | 'historical_excluded'
  | 'financial_review_required'
  | 'delivery_pending'
  | 'return_window_open'
  | 'eligible_for_manual_amount'
  | 'eligible'
  | 'settled';

export function supplierFinanceSnapshotId(orderId: string, itemId: string): string {
  return createHash('sha256').update(`casaio-order-item-finance-v1\0${orderId}\0${itemId}`).digest('hex');
}

export function supplierEarningId(orderId: string, itemId: string, unitIndex: number): string {
  return createHash('sha256').update(`casaio-supplier-earning-v1\0${orderId}\0${itemId}\0${unitIndex}`).digest('hex');
}

export function supplierSettlementId(actionId: string): string {
  return createHash('sha256').update(`casaio-manual-supplier-settlement-v1\0${actionId}`).digest('hex');
}

export function isPositivePaise(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

export function validateBiweeklyPeriod(start: unknown, end: unknown): { start: string; end: string } | null {
  if (typeof start !== 'string' || typeof end !== 'string') return null;
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) ||
      new Date(startMs).toISOString() !== start || new Date(endMs).toISOString() !== end ||
      endMs - startMs !== 14 * 24 * 60 * 60 * 1000) return null;
  return { start, end };
}

export type UnitEligibilityInput = {
  policyVersion?: unknown;
  order: Record<string, unknown>;
  item: Record<string, unknown>;
  itemMatchCount: number;
  unitIndex: number;
  financeSnapshot?: Record<string, unknown>;
  shipmentMatches: Array<Record<string, unknown>>;
  returnClaim?: Record<string, unknown>;
  matchingReturnStates: string[];
  hasRefundHistory: boolean;
  existingEarning?: Record<string, unknown>;
  now: Date;
};

export function evaluateSupplierEarningUnit(input: UnitEligibilityInput): {
  state: SupplierEarningReviewState;
  reason: string;
  supplierId?: string;
  readyAfter?: string;
  carrierDeliveredAt?: string;
  wholesaleUnitAmountPaise?: number;
  eligibleAmountPaise?: number;
  earningId?: string;
} {
  if (input.policyVersion !== SUPPLIER_EARNINGS_POLICY_VERSION) {
    return { state: 'historical_excluded', reason: 'order_not_created_under_supplier_earnings_policy' };
  }
  const itemId = input.item.itemId;
  const supplierId = input.item.sellerId;
  const quantity = input.item.quantity;
  if (input.itemMatchCount !== 1 || typeof itemId !== 'string' || !itemId ||
      typeof supplierId !== 'string' || !supplierId || !Number.isSafeInteger(quantity) || Number(quantity) < 1 ||
      !Number.isSafeInteger(input.unitIndex) || input.unitIndex < 0 || input.unitIndex >= Number(quantity)) {
    return { state: 'financial_review_required', reason: 'stable_order_item_or_supplier_snapshot_missing' };
  }
  const payment = input.order.payment && typeof input.order.payment === 'object'
    ? input.order.payment as Record<string, unknown> : {};
  const refundedAmount = payment.refundedAmountPaise;
  if (input.order.orderStatus === 'cancelled' ||
      (input.order.cancellationStatus !== undefined && input.order.cancellationStatus !== 'none') ||
      payment.method !== 'razorpay' || payment.status !== 'captured' ||
      payment.reconciliationRequired === true ||
      (refundedAmount !== undefined && refundedAmount !== null &&
        (!Number.isSafeInteger(refundedAmount) || Number(refundedAmount) !== 0)) ||
      (typeof payment.activeRefundAttemptId === 'string' && payment.activeRefundAttemptId.length > 0) ||
      input.hasRefundHistory) {
    return { state: 'financial_review_required', reason: 'payment_cancellation_or_refund_review_required', supplierId };
  }
  const claimState = input.returnClaim?.state;
  if (claimState === 'active' || claimState === 'consumed' || input.matchingReturnStates.some((state) => state !== 'rejected')) {
    return { state: 'financial_review_required', reason: 'return_or_unit_claim_requires_review', supplierId };
  }
  if (input.returnClaim && claimState !== 'released') {
    return { state: 'financial_review_required', reason: 'return_unit_claim_state_unknown', supplierId };
  }
  const snapshot = input.financeSnapshot;
  if (!snapshot || snapshot.schemaVersion !== 1 || snapshot.currency !== 'INR' ||
      snapshot.orderId !== input.order.id || snapshot.itemId !== itemId || snapshot.productId !== input.item.productId ||
      snapshot.supplierId !== supplierId || snapshot.quantity !== quantity ||
      !isPositivePaise(snapshot.wholesaleUnitAmountPaise)) {
    return { state: 'financial_review_required', reason: 'trusted_order_time_wholesale_snapshot_missing_or_invalid', supplierId };
  }
  const matchingParcels = input.shipmentMatches.flatMap((shipment) => {
    if (shipment.orderId !== input.order.id || shipment.supplierId !== supplierId ||
        shipment.status !== 'delivered' || shipment.statusSource !== 'shiprocket' || shipment.manualOperations === true ||
        shipment.reconciliationRequired === true || typeof shipment.carrierConfirmedDeliveredAt !== 'string' ||
        !Number.isFinite(Date.parse(shipment.carrierConfirmedDeliveredAt)) ||
        new Date(Date.parse(shipment.carrierConfirmedDeliveredAt)).toISOString() !== shipment.carrierConfirmedDeliveredAt) return [];
    if (!Array.isArray(shipment.parcels)) return [];
    return shipment.parcels.filter((parcel) => parcel && typeof parcel === 'object' &&
      (parcel as Record<string, unknown>).orderItemId === itemId &&
      (parcel as Record<string, unknown>).unitIndex === input.unitIndex &&
      (parcel as Record<string, unknown>).supplierId === supplierId)
      .map((parcel) => ({ shipment, parcel: parcel as Record<string, unknown> }));
  });
  if (matchingParcels.length !== 1) {
    return { state: matchingParcels.length ? 'financial_review_required' : 'delivery_pending',
      reason: matchingParcels.length ? 'carrier_delivery_association_ambiguous' : 'carrier_confirmed_unit_delivery_missing', supplierId };
  }
  const deliveredAt = matchingParcels[0].shipment.carrierConfirmedDeliveredAt as string;
  // This is the server receipt time of an authenticated carrier event. It is used
  // conservatively; provider-reported clock/timezone strings are not trusted.
  const readyAfterMs = Date.parse(deliveredAt) + SUPPLIER_RETURN_WINDOW_MS;
  const readyAfter = new Date(readyAfterMs).toISOString();
  if (input.now.getTime() < readyAfterMs) {
    return { state: 'return_window_open', reason: 'seven_day_return_window_not_elapsed', supplierId, carrierDeliveredAt: deliveredAt, readyAfter };
  }
  if (input.existingEarning?.state === 'settled') {
    return { state: 'settled', reason: 'earning_unit_already_settled', supplierId, carrierDeliveredAt: deliveredAt, readyAfter,
      wholesaleUnitAmountPaise: snapshot.wholesaleUnitAmountPaise as number,
      eligibleAmountPaise: isPositivePaise(input.existingEarning.amountPaise) ? input.existingEarning.amountPaise as number : undefined,
      earningId: supplierEarningId(input.order.id as string, itemId, input.unitIndex) };
  }
  if (input.existingEarning?.state === 'eligible' && isPositivePaise(input.existingEarning.amountPaise)) {
    return { state: 'eligible', reason: 'owner_verified_earning_available', supplierId, carrierDeliveredAt: deliveredAt, readyAfter,
      wholesaleUnitAmountPaise: snapshot.wholesaleUnitAmountPaise as number,
      eligibleAmountPaise: input.existingEarning.amountPaise,
      earningId: supplierEarningId(input.order.id as string, itemId, input.unitIndex) };
  }
  if (input.existingEarning) {
    return { state: 'financial_review_required', reason: 'existing_earning_record_requires_review', supplierId };
  }
  return { state: 'eligible_for_manual_amount', reason: 'delivery_and_return_window_verified_amount_requires_owner_accountant_evidence',
    supplierId, carrierDeliveredAt: deliveredAt, readyAfter, wholesaleUnitAmountPaise: snapshot.wholesaleUnitAmountPaise as number,
    earningId: supplierEarningId(input.order.id as string, itemId, input.unitIndex) };
}
