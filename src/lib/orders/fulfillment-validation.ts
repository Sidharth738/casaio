import type { FulfillmentStatus, OrderStatus } from '@/types';

export const VALID_FULFILLMENT_STATUSES: readonly FulfillmentStatus[] = [
  'awaiting_assignment',
  'assigned',
  'accepted',
  'rejected',
  'pending', // Historical orders
  'processing',
  'packed',
  'dispatched',
  'shipped', // Historical orders
  'out_for_delivery',
  'delivered',
  'cancelled',
] as const;

const transitions: Record<FulfillmentStatus, readonly FulfillmentStatus[]> = {
  awaiting_assignment: ['assigned', 'cancelled'],
  assigned: ['accepted', 'rejected', 'cancelled'],
  accepted: ['processing', 'cancelled'],
  rejected: ['assigned', 'cancelled'],
  pending: ['processing', 'shipped', 'cancelled'],
  processing: ['packed', 'shipped', 'cancelled'],
  packed: ['dispatched', 'cancelled'],
  dispatched: ['out_for_delivery', 'delivered'],
  shipped: ['out_for_delivery', 'delivered'],
  out_for_delivery: ['delivered'],
  delivered: [],
  cancelled: [],
};

export function isValidFulfillmentTransition(
  currentStatus: FulfillmentStatus,
  nextStatus: FulfillmentStatus
): { valid: boolean; reason?: string } {
  if (currentStatus === nextStatus) return { valid: true };
  if (transitions[currentStatus]?.includes(nextStatus)) return { valid: true };
  if (currentStatus === 'delivered' || currentStatus === 'cancelled') {
    return { valid: false, reason: `Cannot change fulfillment status of an already ${currentStatus} item` };
  }
  return {
    valid: false,
    reason: `Cannot transition from "${currentStatus}" to "${nextStatus}".`,
  };
}

/** Derive the customer-facing order status from all items, including other suppliers' items. */
export function computeOverallOrderStatus(
  items: Array<{ fulfillmentStatus: FulfillmentStatus }>,
  currentOrderStatus: OrderStatus
): OrderStatus {
  if (!items?.length || currentOrderStatus === 'cancelled') return currentOrderStatus;
  const activeItems = items.filter((item) => item.fulfillmentStatus !== 'cancelled');
  if (!activeItems.length) return 'cancelled';
  if (activeItems.every((item) => item.fulfillmentStatus === 'delivered')) return 'delivered';

  const dispatchedStatuses: FulfillmentStatus[] = ['dispatched', 'shipped', 'out_for_delivery', 'delivered'];
  if (activeItems.every((item) => dispatchedStatuses.includes(item.fulfillmentStatus))) return 'shipped';

  const startedStatuses: FulfillmentStatus[] = ['accepted', 'processing', 'packed', 'dispatched', 'shipped', 'out_for_delivery', 'delivered'];
  if (activeItems.some((item) => startedStatuses.includes(item.fulfillmentStatus)) &&
      (currentOrderStatus === 'pending' || currentOrderStatus === 'confirmed')) {
    return 'processing';
  }
  return currentOrderStatus;
}

export function isPaymentEligibleForSupplierFulfillment(
  payment: { method?: string; status?: string; reconciliationRequired?: boolean } | undefined,
): boolean {
  return payment?.method === 'razorpay' && payment.status === 'captured' && payment.reconciliationRequired !== true;
}

/** Assignment alone does not mean the supplier has begun physical fulfillment. */
export function isBeforeSupplierWorkForCancellation(status: FulfillmentStatus | undefined): boolean {
  return status === 'pending' || status === 'awaiting_assignment' || status === 'assigned' || status === 'rejected';
}

/** Suppliers can act only after persisted Razorpay capture. */
export function validatePaymentForFulfillment(
  payment: { method?: string; status?: string; reconciliationRequired?: boolean } | undefined,
  targetFulfillmentStatus: FulfillmentStatus
): { allowed: boolean; reason?: string } {
  const requiresVerifiedPayment = [
    'assigned', 'accepted', 'rejected', 'processing', 'packed', 'dispatched',
    'shipped', 'out_for_delivery', 'delivered',
  ].includes(targetFulfillmentStatus);
  if (!requiresVerifiedPayment) return { allowed: true };
  if (isPaymentEligibleForSupplierFulfillment(payment)) return { allowed: true };
  return {
    allowed: false,
    reason: 'Supplier fulfillment requires captured payment from Razorpay.',
  };
}
