import { isBeforeSupplierWorkForCancellation } from '@/lib/orders/fulfillment-validation';
import { anyShipmentCarrierConfirmedDelivered } from '@/lib/shipments/carrier-delivery';
import type { FulfillmentStatus } from '@/types/order';

export type AdminCancellationEligibility = { eligible: true } | { eligible: false; reason: string };

export function checkAdminCancellationEligibility(
  order: Record<string, unknown>,
  shipments: unknown[],
): AdminCancellationEligibility {
  if (!['pending', 'confirmed'].includes(String(order.orderStatus)) ||
      !['none', undefined].includes(order.cancellationStatus as string | undefined)) {
    return { eligible: false, reason: 'order_state_not_cancellable' };
  }
  const payment = order.payment as Record<string, unknown> | undefined;
  const capturedRazorpay = payment?.method === 'razorpay' && payment.status === 'captured' &&
    typeof payment.razorpayPaymentId === 'string' && payment.razorpayPaymentId.length > 0;
  const historicalCod = payment?.method === 'cod' && payment.status === 'pending';
  if ((!capturedRazorpay && !historicalCod) || payment?.reconciliationRequired === true) {
    return { eligible: false, reason: 'payment_not_captured_or_reconciliation_open' };
  }
  if (!Array.isArray(order.items) || order.items.length === 0 ||
      order.items.some((item: Record<string, unknown>) => !isBeforeSupplierWorkForCancellation(item.fulfillmentStatus as FulfillmentStatus | undefined))) {
    return { eligible: false, reason: 'supplier_fulfillment_started_or_missing_items' };
  }
  if (anyShipmentCarrierConfirmedDelivered(shipments)) return { eligible: false, reason: 'carrier_confirmed_delivery' };
  return { eligible: true };
}
