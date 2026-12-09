import { z } from 'zod';
import type { ShipmentStatus, ShiprocketTrackingEvent } from '@/types';

const optionalNumber = z.union([z.number().int(), z.string().regex(/^\d+$/).transform(Number)]).optional();
const scanSchema = z.object({
  date: z.string().optional(),
  status: z.string().optional(),
  activity: z.string().optional(),
  location: z.string().optional(),
  'sr-status': z.union([z.string(), z.number()]).optional(),
  'sr-status-label': z.string().optional(),
}).passthrough();

export const shiprocketWebhookSchema = z.object({
  awb: z.string().trim().min(6).max(40),
  courier_name: z.string().trim().min(1).max(120),
  current_status: z.string().trim().min(1).max(120),
  current_status_id: optionalNumber,
  shipment_status: z.string().trim().min(1).max(120),
  shipment_status_id: optionalNumber,
  current_timestamp: z.string().max(80).optional(),
  order_id: z.union([z.string(), z.number()]).optional(),
  sr_order_id: z.union([z.string(), z.number()]).optional(),
  scans: z.array(scanSchema).max(200).optional(),
  etd: z.string().max(80).optional(),
  is_return: z.union([z.number(), z.string()]).optional(),
}).passthrough();

export type NormalizedShiprocketEvent = {
  awbNumber: string;
  courierName: string;
  currentStatus: string;
  currentStatusId?: number;
  shipmentStatus: string;
  shipmentStatusId?: number;
  providerEventTime?: string;
  providerOrderId?: string;
  scans: ShiprocketTrackingEvent['scans'];
  rawPayload: Record<string, unknown>;
};

export function normalizeShiprocketWebhook(input: unknown): NormalizedShiprocketEvent | null {
  const parsed = shiprocketWebhookSchema.safeParse(input);
  if (!parsed.success) return null;
  const value = parsed.data;
  const idString = (id: string | number | undefined) => id === undefined ? undefined : String(id);
  const scans = (value.scans || []).map((scan) => ({
    ...(scan.date ? { date: scan.date } : {}),
    ...(scan.status ? { status: scan.status } : {}),
    ...(scan.activity ? { activity: scan.activity } : {}),
    ...(scan.location ? { location: scan.location } : {}),
    ...(scan['sr-status'] !== undefined ? { statusId: String(scan['sr-status']) } : {}),
    ...(scan['sr-status-label'] ? { statusLabel: scan['sr-status-label'] } : {}),
  }));
  return {
    awbNumber: value.awb,
    courierName: value.courier_name,
    currentStatus: value.current_status,
    ...(value.current_status_id === undefined ? {} : { currentStatusId: value.current_status_id }),
    shipmentStatus: value.shipment_status,
    ...(value.shipment_status_id === undefined ? {} : { shipmentStatusId: value.shipment_status_id }),
    ...(value.current_timestamp ? { providerEventTime: value.current_timestamp } : {}),
    ...(idString(value.sr_order_id ?? value.order_id) ? { providerOrderId: idString(value.sr_order_id ?? value.order_id) } : {}),
    scans,
    // Persist only the bounded, recognized fields. Provider payloads are not
    // trusted to be small or free of unrelated personal data.
    rawPayload: {
      awb: value.awb,
      courier_name: value.courier_name,
      current_status: value.current_status,
      shipment_status: value.shipment_status,
      ...(value.current_status_id === undefined ? {} : { current_status_id: value.current_status_id }),
      ...(value.shipment_status_id === undefined ? {} : { shipment_status_id: value.shipment_status_id }),
      ...(value.current_timestamp ? { current_timestamp: value.current_timestamp } : {}),
      ...(value.order_id === undefined ? {} : { order_id: value.order_id }),
      ...(value.sr_order_id === undefined ? {} : { sr_order_id: value.sr_order_id }),
      scans: scans.map((scan) => ({ ...scan })),
    },
  };
}

const statusById: Record<number, ShipmentStatus> = {
  1: 'awb_assigned', 2: 'awb_assigned', 6: 'in_transit', 7: 'delivered', 8: 'cancelled',
  9: 'return_to_origin', 10: 'return_to_origin', 12: 'exception', 13: 'exception',
  14: 'return_to_origin', 17: 'out_for_delivery', 18: 'in_transit', 20: 'exception',
  21: 'delivery_review_required', 22: 'in_transit', 23: 'delivery_review_required',
  24: 'exception', 25: 'exception', 27: 'pickup_scheduled', 38: 'in_transit', 39: 'exception',
  40: 'return_to_origin', 41: 'return_to_origin', 42: 'picked_up', 43: 'in_transit',
  44: 'exception', 45: 'cancelled', 46: 'return_to_origin', 47: 'exception',
  48: 'in_transit', 49: 'in_transit', 50: 'in_transit', 51: 'picked_up',
  52: 'awb_assigned', 54: 'in_transit', 55: 'in_transit', 56: 'in_transit',
  57: 'in_transit', 59: 'in_transit', 60: 'in_transit', 61: 'in_transit',
  62: 'in_transit', 63: 'in_transit', 67: 'in_transit', 68: 'in_transit',
  71: 'exception', 72: 'exception', 75: 'return_to_origin', 76: 'exception',
  77: 'delivery_review_required', 78: 'return_to_origin',
};

const statusRank: Record<ShipmentStatus, number> = {
  draft: 0, order_created: 1, awb_assigned: 2, pickup_scheduled: 3, picked_up: 4,
  in_transit: 5, out_for_delivery: 6, delivered: 7, delivery_review_required: 8,
  return_to_origin: 9, cancelled: 9, exception: 5,
};

export function mapShiprocketStatus(event: Pick<NormalizedShiprocketEvent, 'shipmentStatusId' | 'shipmentStatus'>): ShipmentStatus {
  if (event.shipmentStatusId !== undefined && statusById[event.shipmentStatusId]) return statusById[event.shipmentStatusId];
  const status = event.shipmentStatus.toLowerCase();
  if (status.includes('return') || status.startsWith('rto')) return 'return_to_origin';
  if (status.includes('cancel')) return 'cancelled';
  if (status.includes('deliver')) return 'delivered';
  if (status.includes('out for delivery')) return 'out_for_delivery';
  if (status.includes('pickup')) return 'picked_up';
  if (status.includes('transit') || status.includes('shipped')) return 'in_transit';
  return 'exception';
}

export type ShipmentProjectionState = Pick<
  import('@/types').CasaioShipment,
  'status' | 'carrierConfirmedDeliveredAt' | 'providerDeliveryTimestamp' | 'reconciliationRequired'
>;

/** Apply a verified event conservatively. No timezone assumption is made for provider date strings. */
export function applyShiprocketEvent(
  current: ShipmentProjectionState,
  event: NormalizedShiprocketEvent,
  receivedAt: string,
): { state: ShipmentProjectionState; applied: boolean; ignoredReason?: string } {
  const nextStatus = mapShiprocketStatus(event);
  const correction = nextStatus === 'return_to_origin' || nextStatus === 'cancelled' || nextStatus === 'delivery_review_required';
  if (correction) {
    return {
      state: {
        status: nextStatus,
        reconciliationRequired: true,
      },
      applied: true,
      ...(current.status === 'delivered' || current.reconciliationRequired
        ? { ignoredReason: 'Delivery was corrected or reversed; manual reconciliation is required.' }
        : {}),
    };
  }
  // Lower-ranked late scans are retained in history, but cannot regress the live status.
  if (statusRank[nextStatus] < statusRank[current.status]) {
    return { state: current, applied: false, ignoredReason: 'Out-of-order status did not advance the shipment.' };
  }
  if (current.status === 'return_to_origin' || current.status === 'cancelled' || current.status === 'delivery_review_required') {
    return { state: current, applied: false, ignoredReason: 'Shipment is in a terminal or review state; manual reconciliation is required.' };
  }
  if (nextStatus === 'delivered') {
    return {
      state: {
        status: 'delivered',
        carrierConfirmedDeliveredAt: current.carrierConfirmedDeliveredAt || receivedAt,
        ...(event.providerEventTime ? { providerDeliveryTimestamp: event.providerEventTime } : {}),
        reconciliationRequired: current.reconciliationRequired === true,
      },
      applied: true,
    };
  }
  return { state: { ...current, status: nextStatus }, applied: true };
}

export function stableShiprocketEventId(event: NormalizedShiprocketEvent): string {
  const normalize = (value: string | undefined) => value?.trim().replace(/\s+/g, ' ').toLowerCase() || '';
  const scans = event.scans.map((scan) => ({
    date: scan.date?.trim() || '',
    statusId: normalize(scan.statusId),
    status: normalize(scan.status),
    statusLabel: normalize(scan.statusLabel),
    activity: normalize(scan.activity),
    location: normalize(scan.location),
  })).sort((left, right) => {
    const leftKey = JSON.stringify(left);
    const rightKey = JSON.stringify(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  const identity = {
    awbNumber: event.awbNumber.trim().toUpperCase(),
    shipmentStatus: event.shipmentStatusId === undefined
      ? normalize(event.shipmentStatus)
      : String(event.shipmentStatusId),
    currentStatus: event.currentStatusId === undefined
      ? normalize(event.currentStatus)
      : String(event.currentStatusId),
    scans,
    // With no scan identity, retain provider time rather than merging distinct same-status events.
    ...(!scans.length && event.providerEventTime ? { providerEventTime: event.providerEventTime.trim() } : {}),
  };
  return JSON.stringify(identity);
}
