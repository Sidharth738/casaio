import type { Order, OrderItem } from '@/types';
import { getParcelPackageSnapshot, MAX_PARCELS_PER_SHIPMENT, MAX_SHIPMENT_GROSS_WEIGHT_KG } from '@/lib/shipments/parcel-model';

export type ShipmentDraftValidation =
  | { ok: true; supplierId: string; items: OrderItem[] }
  | { ok: false; reason: string };

/** Validate one shipment draft. A shipment may group packed items, but only for one supplier. */
export function validateShipmentDraft(order: Order, itemIds: string[]): ShipmentDraftValidation {
  if (!Array.isArray(order.items)) return { ok: false, reason: 'Order items are unavailable' };
  if (new Set(itemIds).size !== itemIds.length) return { ok: false, reason: 'Duplicate order items cannot be added to a shipment' };
  if (order.payment?.method !== 'razorpay' || order.payment.status !== 'captured' || order.payment.reconciliationRequired ||
      order.orderStatus === 'cancelled' || order.cancellationStatus === 'completed') {
    return { ok: false, reason: 'Only active orders with captured Razorpay payment are eligible' };
  }
  const items = itemIds.map((id) => order.items.find((item) => item.itemId === id)).filter((item): item is OrderItem => Boolean(item));
  if (!itemIds.length || items.length !== itemIds.length || items.some((item) => item.fulfillmentStatus !== 'packed')) {
    return { ok: false, reason: 'Every item must exist and be packed before shipment drafting' };
  }
  const suppliers = [...new Set(items.map((item) => item.sellerId))];
  if (suppliers.length !== 1) return { ok: false, reason: 'A shipment may contain items from one supplier only' };
  if (typeof suppliers[0] !== 'string' || !suppliers[0].trim() || suppliers[0] !== suppliers[0].trim()) {
    return { ok: false, reason: 'A valid supplier identity is required' };
  }
  let parcelCount = 0;
  let estimatedWeightKg = 0;
  for (const item of items) {
    const snapshot = getParcelPackageSnapshot(item);
    if (!snapshot) return { ok: false, reason: `Item ${item.itemId} is missing valid immutable package details` };
    parcelCount += item.quantity;
    estimatedWeightKg += (snapshot.source === 'product_package_details'
      ? snapshot.packageDimensions.weightKg
      : snapshot.estimatedGrossWeightKg) * item.quantity;
  }
  if (parcelCount > MAX_PARCELS_PER_SHIPMENT) return { ok: false, reason: `A shipment cannot exceed ${MAX_PARCELS_PER_SHIPMENT} separate parcels` };
  if (!Number.isFinite(estimatedWeightKg) || estimatedWeightKg > MAX_SHIPMENT_GROSS_WEIGHT_KG) {
    return { ok: false, reason: 'Shipment estimated gross weight exceeds Casaio’s internal safety limit' };
  }
  return { ok: true, supplierId: suppliers[0], items };
}
