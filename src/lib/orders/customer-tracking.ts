import type { FulfillmentStatus, OrderItem } from '@/types';

export interface CustomerShipmentDetails {
  shipmentId: string | null;
  status: FulfillmentStatus;
  carrier?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  dispatchedAt?: string;
  deliveredAt?: string;
}

/** Customer-safe shipment view: excludes supplier IDs, actor IDs, and internal update history. */
export function getCustomerShipmentDetails(item: Pick<OrderItem, 'itemId' | 'fulfillmentStatus' | 'trackingDetails'>): CustomerShipmentDetails | null {
  const tracking = item.trackingDetails;
  if (!tracking) return null;
  let trackingUrl: string | undefined;
  if (tracking.trackingUrl) {
    try {
      const parsed = new URL(tracking.trackingUrl);
      if (parsed.protocol === 'https:') trackingUrl = parsed.toString();
    } catch { /* Invalid historical URL is omitted from customer output. */ }
  }
  return {
    shipmentId: tracking.shipmentId || item.itemId || null,
    status: item.fulfillmentStatus,
    ...(tracking.carrier ? { carrier: tracking.carrier } : {}),
    ...(tracking.trackingNumber ? { trackingNumber: tracking.trackingNumber } : {}),
    ...(trackingUrl ? { trackingUrl } : {}),
    ...(tracking.shippedAt ? { dispatchedAt: tracking.shippedAt } : {}),
    ...(tracking.deliveredAt ? { deliveredAt: tracking.deliveredAt } : {}),
  };
}
