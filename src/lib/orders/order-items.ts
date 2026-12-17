import { randomUUID } from 'crypto';
import type { OrderItem } from '@/types';

/** Called only for server-validated items while creating a new order. */
export function prepareNewOrderItems(items: OrderItem[]): OrderItem[] {
  return items.map((item) => ({
    ...item,
    itemId: randomUUID(),
    ...(item.packageDimensions ? { packageDimensions: { ...item.packageDimensions } } : {}),
    ...(item.packagingProfileSnapshot ? { packagingProfileSnapshot: { ...item.packagingProfileSnapshot } } : {}),
    fulfillmentStatus: 'awaiting_assignment',
  }));
}
