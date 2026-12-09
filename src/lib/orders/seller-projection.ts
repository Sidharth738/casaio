import type {
  FulfillmentStatus,
  Order,
  OrderStatus,
  OrderTimelineEvent,
  PaymentMethod,
  PaymentStatus,
} from '@/types';
import { isPaymentEligibleForSupplierFulfillment } from './fulfillment-validation';

export interface SellerOrderItem {
  itemId?: string;
  /** Ephemeral selector for explicit legacy-item updates; never persisted as identity. */
  legacyItemIndex?: number;
  productId: string;
  variantSku?: string;
  title: string;
  slug: string;
  imageUrl: string;
  unitPrice: number;
  quantity: number;
  totalPrice: number;
  sellerId: string;
  sellerStoreName: string;
  fulfillmentStatus: FulfillmentStatus;
  trackingDetails?: {
    shipmentId?: string;
    carrier: string;
    trackingNumber: string;
    trackingUrl?: string;
    shippedAt?: string;
    deliveredAt?: string;
    estimatedDelivery?: string;
  };
}

export interface SellerOrderShippingAddress {
  fullName: string;
  phoneNumber: string;
  alternatePhone?: string;
  addressLine1: string;
  addressLine2?: string;
  landmark?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

export interface SellerOrderCustomerDetails {
  name: string;
}

export interface SellerOrder {
  id: string;
  orderNumber: string;
  createdAt: string;
  orderStatus: OrderStatus;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  items: SellerOrderItem[];
  sellerSubtotal: number;
  customerDetails: SellerOrderCustomerDetails;
  shippingAddress: SellerOrderShippingAddress;
  statusTimeline?: OrderTimelineEvent[];
}

/**
 * Projects a raw Order document into a seller-scoped representation.
 *
 * Guarantees:
 * - Contains ONLY items belonging to the requesting seller.
 * - Omits other vendors' items, pricing, SKUs, and tracking information.
 * - Omits entire order-level pricing (cart subtotal, discount, coupon codes, tax, shipping fee, grand total).
 * - Omits gateway payment identifiers and transaction secrets (Razorpay order/payment IDs, signatures, timestamps).
 * - Excludes customer account metadata (customerId, customer account email, personal account phone).
 * - Provides only essential customer delivery fulfillment information (recipient name and shipping address for courier label generation).
 *
 * If the seller has no line items in the order, returns null.
 */
export function projectSellerOrder(order: Order, sellerId: string): SellerOrder | null {
  if (!order || !sellerId || !Array.isArray(order.items) ||
      !isPaymentEligibleForSupplierFulfillment(order.payment)) {
    return null;
  }

  const sellerItems = order.items.map((item, legacyItemIndex) => ({ item, legacyItemIndex })).filter(({ item }) =>
    item.sellerId === sellerId &&
    // New items are visible only after an explicit admin assignment. Legacy items
    // without IDs retain their existing supplier visibility for compatibility.
    (!item.itemId || item.fulfillmentStatus !== 'awaiting_assignment')
  );
  if (sellerItems.length === 0) {
    return null;
  }

  const projectedItems: SellerOrderItem[] = sellerItems.map(({ item, legacyItemIndex }) => ({
    ...(item.itemId ? { itemId: item.itemId } : {}),
    ...(!item.itemId ? { legacyItemIndex } : {}),
    productId: item.productId,
    ...(item.variantSku ? { variantSku: item.variantSku } : {}),
    title: item.title,
    slug: item.slug,
    imageUrl: item.imageUrl,
    unitPrice: item.unitPrice,
    quantity: item.quantity,
    totalPrice: item.totalPrice,
    sellerId: item.sellerId,
    sellerStoreName: item.sellerStoreName,
    fulfillmentStatus: item.fulfillmentStatus,
    ...(item.trackingDetails ? { trackingDetails: {
      ...(item.trackingDetails.shipmentId ? { shipmentId: item.trackingDetails.shipmentId } : {}),
      carrier: item.trackingDetails.carrier,
      trackingNumber: item.trackingDetails.trackingNumber,
      ...(item.trackingDetails.trackingUrl ? { trackingUrl: item.trackingDetails.trackingUrl } : {}),
      ...(item.trackingDetails.shippedAt ? { shippedAt: item.trackingDetails.shippedAt } : {}),
      ...(item.trackingDetails.deliveredAt ? { deliveredAt: item.trackingDetails.deliveredAt } : {}),
      ...(item.trackingDetails.estimatedDelivery ? { estimatedDelivery: item.trackingDetails.estimatedDelivery } : {}),
    } } : {}),
  }));

  const sellerSubtotal = projectedItems.reduce((sum, item) => sum + item.totalPrice, 0);

  const shippingAddress: SellerOrderShippingAddress = {
    fullName: order.shippingAddress?.fullName || 'Recipient',
    phoneNumber: order.shippingAddress?.phoneNumber || '',
    ...(order.shippingAddress?.alternatePhone ? { alternatePhone: order.shippingAddress.alternatePhone } : {}),
    addressLine1: order.shippingAddress?.addressLine1 || '',
    ...(order.shippingAddress?.addressLine2 ? { addressLine2: order.shippingAddress.addressLine2 } : {}),
    ...(order.shippingAddress?.landmark ? { landmark: order.shippingAddress.landmark } : {}),
    city: order.shippingAddress?.city || '',
    state: order.shippingAddress?.state || '',
    postalCode: order.shippingAddress?.postalCode || '',
    country: order.shippingAddress?.country || 'India',
  };

  const customerDetails: SellerOrderCustomerDetails = {
    name: order.customerDetails?.name || order.shippingAddress?.fullName || 'Customer',
  };

  // Keep only timeline events relevant to this seller or global lifecycle
  const statusTimeline = Array.isArray(order.statusTimeline)
    ? order.statusTimeline.filter(
        (event) =>
          event.updatedBy === 'system' ||
          event.updatedBy === sellerId ||
          event.updatedBy === order.customerId
      )
    : [];

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    createdAt: order.createdAt,
    orderStatus: order.orderStatus,
    paymentMethod: order.payment?.method || 'razorpay',
    paymentStatus: order.payment?.status || 'pending',
    items: projectedItems,
    sellerSubtotal,
    customerDetails,
    shippingAddress,
    statusTimeline,
  };
}

/**
 * Maps an array of orders to seller-scoped projections, excluding orders where
 * the seller has no line items.
 */
export function projectSellerOrders(orders: Order[], sellerId: string): SellerOrder[] {
  if (!Array.isArray(orders) || !sellerId) {
    return [];
  }

  const results: SellerOrder[] = [];
  for (const order of orders) {
    const projected = projectSellerOrder(order, sellerId);
    if (projected) {
      results.push(projected);
    }
  }

  return results.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}
