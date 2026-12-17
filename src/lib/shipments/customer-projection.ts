import type { Order } from '@/types';
import type { CasaioShipment, ShiprocketTrackingEvent } from '@/types/shipment';
import { getShipmentParcelView } from '@/lib/shipments/parcel-model';

export function projectCustomerShipment(order: Order, shipment: CasaioShipment, events: ShiprocketTrackingEvent[]) {
  const orderItems = Array.isArray(order?.items) ? order.items : [];
  const itemIds = Array.isArray(shipment?.itemIds)
    ? [...new Set(shipment.itemIds.filter((itemId): itemId is string => typeof itemId === 'string' && Boolean(itemId.trim())))]
    : [];
  const parcels = getShipmentParcelView(shipment, order);
  const trackingTimeline = (Array.isArray(events) ? events : []).flatMap((event) => {
    if (!event || typeof event !== 'object' || typeof event.receivedAt !== 'string' ||
        typeof event.currentStatus !== 'string' || typeof event.shipmentStatus !== 'string') return [];
    const scans = (Array.isArray(event.scans) ? event.scans : []).flatMap((scan) => {
      if (!scan || typeof scan !== 'object') return [];
      const safeScan = {
        ...(typeof scan.date === 'string' ? { date: scan.date } : {}),
        ...(typeof scan.status === 'string' ? { status: scan.status } : {}),
        ...(typeof scan.activity === 'string' ? { activity: scan.activity } : {}),
        ...(typeof scan.location === 'string' ? { location: scan.location } : {}),
      };
      return Object.keys(safeScan).length ? [safeScan] : [];
    });
    return [{
      receivedAt: event.receivedAt,
      ...(typeof event.providerEventTime === 'string' ? { providerEventTime: event.providerEventTime } : {}),
      currentStatus: event.currentStatus,
      shipmentStatus: event.shipmentStatus,
      scans,
    }];
  });
  const getOrderItem = (itemId: string) => orderItems.find((entry) =>
    entry && typeof entry === 'object' && entry.itemId === itemId);
  return {
    id: typeof shipment?.id === 'string' ? shipment.id : undefined,
    status: typeof shipment?.status === 'string' ? shipment.status : undefined,
    statusSource: shipment?.statusSource === 'manual_admin' || shipment?.statusSource === 'shiprocket'
      ? shipment.statusSource : undefined,
    courierName: typeof shipment?.courierName === 'string' ? shipment.courierName : undefined,
    awbNumber: typeof shipment?.awbNumber === 'string' ? shipment.awbNumber : undefined,
    masterAwb: typeof shipment?.awbNumber === 'string' ? shipment.awbNumber : undefined,
    trackingUrl: typeof shipment?.trackingUrl === 'string' && shipment.trackingUrl.startsWith('https://') ? shipment.trackingUrl : undefined,
    bookedAt: typeof shipment?.bookedAt === 'string' ? shipment.bookedAt : undefined,
    dispatchAt: typeof shipment?.dispatchAt === 'string' ? shipment.dispatchAt : undefined,
    carrierConfirmedDeliveredAt: typeof shipment?.carrierConfirmedDeliveredAt === 'string' ? shipment.carrierConfirmedDeliveredAt : undefined,
    parcelCount: parcels.length,
    itemCount: itemIds.length,
    parcels: parcels.map((parcel) => {
      const item = getOrderItem(parcel.orderItemId);
      return {
        id: parcel.id,
        title: typeof item?.title === 'string' && item.title ? item.title : 'Order item',
        ...(typeof item?.imageUrl === 'string' ? { imageUrl: item.imageUrl } : {}),
        unitNumber: parcel.unitIndex + 1,
        status: parcel.status,
      };
    }),
    // When a legacy shipment cannot be unambiguously represented as per-unit
    // parcels, show only its item lines; do not fabricate physical parcels.
    contents: parcels.length ? undefined : itemIds.flatMap((itemId) => {
      const item = getOrderItem(itemId);
      if (!item || !Number.isSafeInteger(item.quantity) || item.quantity < 1) return [];
      return [{
        title: typeof item.title === 'string' && item.title ? item.title : 'Order item',
        ...(typeof item.imageUrl === 'string' ? { imageUrl: item.imageUrl } : {}),
        quantity: item.quantity,
      }];
    }),
    trackingTimeline,
  };
}
