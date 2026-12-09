import type { OrderStatus } from '@/types';

const ADMIN_EDITABLE_STATUSES = new Set<OrderStatus>([
  'pending',
  'confirmed',
  'processing',
  'shipped',
  'out_for_delivery',
]);

const TERMINAL_STATUSES = new Set<OrderStatus>(['cancelled', 'delivered']);

export type AdminStatusOverrideResult =
  | { allowed: true }
  | { allowed: false; reason: 'invalid_status' | 'workflow_controlled' | 'terminal_order' | 'invalid_fulfillment' };

/** Generic admin corrections are limited to nonterminal order states. */
export function validateAdminOrderStatusOverride(
  currentStatus: unknown,
  nextStatus: unknown,
  items: unknown,
): AdminStatusOverrideResult {
  if (typeof nextStatus !== 'string' || ![
    'pending', 'confirmed', 'processing', 'shipped', 'out_for_delivery', 'delivered', 'cancelled',
  ].includes(nextStatus)) return { allowed: false, reason: 'invalid_status' };
  if (TERMINAL_STATUSES.has(nextStatus as OrderStatus)) return { allowed: false, reason: 'workflow_controlled' };
  if (TERMINAL_STATUSES.has(currentStatus as OrderStatus)) return { allowed: false, reason: 'terminal_order' };
  if (!ADMIN_EDITABLE_STATUSES.has(nextStatus as OrderStatus)) return { allowed: false, reason: 'invalid_status' };
  if (currentStatus === nextStatus) return { allowed: true };

  const activeItems = Array.isArray(items)
    ? items.filter((item) => item && typeof item === 'object' && (item as { fulfillmentStatus?: unknown }).fulfillmentStatus !== 'cancelled')
    : [];
  if (activeItems.length === 0) return { allowed: false, reason: 'invalid_fulfillment' };
  if (nextStatus === 'pending' || nextStatus === 'confirmed') {
    const beforeWork = new Set(['pending', 'awaiting_assignment', 'assigned', 'rejected']);
    if (activeItems.some((item) => !beforeWork.has(String((item as { fulfillmentStatus?: unknown }).fulfillmentStatus)))) {
      return { allowed: false, reason: 'invalid_fulfillment' };
    }
  }
  if (nextStatus === 'processing') {
    const started = new Set(['accepted', 'processing', 'packed', 'dispatched', 'shipped', 'out_for_delivery', 'delivered']);
    if (activeItems.length === 0 || !activeItems.some((item) => started.has(String((item as { fulfillmentStatus?: unknown }).fulfillmentStatus)))) {
      return { allowed: false, reason: 'invalid_fulfillment' };
    }
  }

  if (nextStatus === 'shipped' || nextStatus === 'out_for_delivery') {
    const accepted = nextStatus === 'shipped'
      ? new Set(['dispatched', 'shipped', 'out_for_delivery', 'delivered'])
      : new Set(['out_for_delivery', 'delivered']);
    if (activeItems.length === 0 || activeItems.some((item) => !accepted.has(String((item as { fulfillmentStatus?: unknown }).fulfillmentStatus)))) {
      return { allowed: false, reason: 'invalid_fulfillment' };
    }
  }

  return { allowed: true };
}
