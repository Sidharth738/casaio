import { z } from 'zod';
import type { ShipmentStatus } from '@/types/shipment';

export const ManualShipmentUpdateSchema = z.object({
  expectedUpdatedAt: z.string().min(1).max(80),
  courierName: z.string().trim().min(2).max(100),
  awbNumber: z.string().trim().min(2).max(100),
  trackingUrl: z.string().trim().max(2048).optional().or(z.literal('')),
  bookedAt: z.string().min(1).max(80),
  dispatchAt: z.string().max(80).optional().or(z.literal('')),
  status: z.enum(['awb_assigned', 'picked_up', 'in_transit', 'out_for_delivery', 'exception', 'return_to_origin']),
  internalNote: z.string().trim().max(2000).optional(),
}).strict();

export type ManualShipmentUpdate = z.infer<typeof ManualShipmentUpdateSchema>;

const ALLOWED_TRANSITIONS: Partial<Record<ShipmentStatus, readonly ShipmentStatus[]>> = {
  draft: ['awb_assigned'],
  awb_assigned: ['picked_up', 'in_transit', 'exception', 'return_to_origin'],
  picked_up: ['in_transit', 'out_for_delivery', 'exception', 'return_to_origin'],
  in_transit: ['out_for_delivery', 'exception', 'return_to_origin'],
  out_for_delivery: ['in_transit', 'exception', 'return_to_origin'],
  exception: ['picked_up', 'in_transit', 'out_for_delivery', 'return_to_origin'],
  return_to_origin: [],
};

export function isAllowedManualShipmentTransition(from: ShipmentStatus, to: ShipmentStatus): boolean {
  return from === to || Boolean(ALLOWED_TRANSITIONS[from]?.includes(to));
}

export function parseManualShipmentDate(value: string): string | null {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  return new Date(timestamp).toISOString();
}

export function validateManualShipmentUpdate(value: unknown, currentStatus: ShipmentStatus) {
  const parsed = ManualShipmentUpdateSchema.safeParse(value);
  if (!parsed.success) return { ok: false as const, reason: 'Enter a courier, tracking number, booking date, and valid shipment status.' };
  const input = parsed.data;
  const trackingUrl = input.trackingUrl?.trim();
  if (trackingUrl) {
    try {
      if (new URL(trackingUrl).protocol !== 'https:') throw new Error('HTTPS required');
    } catch {
      return { ok: false as const, reason: 'Tracking URL must be a valid HTTPS URL.' };
    }
  }
  const bookedAt = parseManualShipmentDate(input.bookedAt);
  const dispatchAt = input.dispatchAt?.trim() ? parseManualShipmentDate(input.dispatchAt) : undefined;
  if (!bookedAt || (input.dispatchAt?.trim() && !dispatchAt)) {
    return { ok: false as const, reason: 'Booking and dispatch dates must be valid date/time values.' };
  }
  if (['picked_up', 'in_transit', 'out_for_delivery'].includes(input.status) && !dispatchAt) {
    return { ok: false as const, reason: 'A recorded dispatch date is required for this shipment status.' };
  }
  if (!isAllowedManualShipmentTransition(currentStatus, input.status)) {
    return { ok: false as const, reason: `Shipment status cannot move from ${currentStatus} to ${input.status}.` };
  }
  return {
    ok: true as const,
    value: {
      ...input,
      courierName: input.courierName.trim(),
      awbNumber: input.awbNumber.trim(),
      trackingUrl: trackingUrl || undefined,
      bookedAt,
      dispatchAt,
      internalNote: input.internalNote?.trim() || undefined,
    },
  };
}
