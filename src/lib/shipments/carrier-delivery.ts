/** Only server-written shipment carrier state is authoritative for delivery. */
export function isCarrierConfirmedDelivered(shipment: unknown): boolean {
  if (!shipment || typeof shipment !== 'object') return false;
  const value = shipment as { status?: unknown; carrierConfirmedDeliveredAt?: unknown };
  return value.status === 'delivered' ||
    (typeof value.carrierConfirmedDeliveredAt === 'string' && value.carrierConfirmedDeliveredAt.trim().length > 0);
}

export function anyShipmentCarrierConfirmedDelivered(shipments: unknown): boolean {
  return Array.isArray(shipments) && shipments.some(isCarrierConfirmedDelivered);
}
