import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import type { Transaction } from 'firebase-admin/firestore';
import type { FulfillmentStatus, OrderItem } from '@/types';
import { requireServerRole } from '@/lib/firebase/server-auth';
import {
  isValidFulfillmentTransition,
  computeOverallOrderStatus,
  validatePaymentForFulfillment,
  VALID_FULFILLMENT_STATUSES,
} from '@/lib/orders/fulfillment-validation';
import { deriveSellerIdsFromItems } from '@/lib/orders/legacy-compatibility';

interface TransactionError extends Error { statusCode?: number }
const SELLER_TRANSITIONS = new Set<FulfillmentStatus>([
  'accepted', 'rejected', 'processing', 'packed', 'dispatched', 'shipped', 'out_for_delivery', 'delivered',
]);

export async function POST(req: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  try {
    const user = await requireServerRole(req, ['seller', 'admin']);
    if (!user) return NextResponse.json({ error: 'Seller access required' }, { status: 403 });
    if (user.role !== 'admin') {
      const [sellerSnap, userSnap] = await Promise.all([
        adminDb.collection('sellers').doc(user.uid).get(),
        adminDb.collection('users').doc(user.uid).get(),
      ]);
      if (!sellerSnap.exists || sellerSnap.data()?.status !== 'approved' ||
          !userSnap.exists || userSnap.data()?.status !== 'active') {
        return NextResponse.json({ error: 'An approved, active supplier profile is required' }, { status: 403 });
      }
    }

    const { orderId } = await params;
    const body = await req.json() as {
      itemId?: string;
      legacyItemIndex?: number;
      expectedProductId?: string;
      expectedVariantSku?: string;
      fulfillmentStatus?: FulfillmentStatus;
      reason?: string;
      carrier?: string;
      trackingNumber?: string;
      trackingUrl?: string;
      estimatedDelivery?: string;
    };
    const nextStatus = body.fulfillmentStatus;
    if (!nextStatus || !VALID_FULFILLMENT_STATUSES.includes(nextStatus)) {
      return NextResponse.json({ error: 'Invalid fulfillment status' }, { status: 400 });
    }
    if (nextStatus === 'awaiting_assignment' || nextStatus === 'assigned' || nextStatus === 'pending') {
      return NextResponse.json({ error: 'Assignment states can only be changed through the admin assignment workflow' }, { status: 403 });
    }
    if (user.role !== 'admin' && !SELLER_TRANSITIONS.has(nextStatus)) {
      return NextResponse.json({ error: 'Suppliers cannot change assignment state' }, { status: 403 });
    }
    if (nextStatus === 'rejected' && !body.reason?.trim()) {
      return NextResponse.json({ error: 'A reason is required to reject an assignment' }, { status: 400 });
    }
    if ((nextStatus === 'dispatched' || nextStatus === 'shipped') &&
        (!body.carrier?.trim() || !body.trackingNumber?.trim())) {
      return NextResponse.json({ error: 'Courier name and tracking number are required for dispatch' }, { status: 400 });
    }
    if (body.trackingUrl) {
      try {
        const url = new URL(body.trackingUrl);
        if (url.protocol !== 'https:') throw new Error('invalid protocol');
      } catch {
        return NextResponse.json({ error: 'Tracking URL must be a valid HTTPS URL' }, { status: 400 });
      }
    }
    if (!body.itemId && (!Number.isSafeInteger(body.legacyItemIndex) || !body.expectedProductId)) {
      return NextResponse.json({ error: 'A stable item ID is required' }, { status: 400 });
    }

    const orderRef = adminDb.collection('orders').doc(orderId);
    const fulfillmentEventRef = orderRef.collection('fulfillmentHistory').doc(randomUUID());
    const now = new Date().toISOString();
    // Use a Firestore transaction to prevent lost updates when multiple vendors
    // update line items on the same order concurrently.
    const result = await adminDb.runTransaction(async (transaction: Transaction) => {
      const snap = await transaction.get(orderRef);
      if (!snap.exists) throw Object.assign(new Error('Order not found'), { statusCode: 404 });
      const orderData = snap.data();
      if (orderData?.orderStatus === 'cancelled' || orderData?.cancellationStatus === 'processing' || orderData?.cancellationStatus === 'completed') {
        throw Object.assign(new Error('This order is cancelled or being cancelled'), { statusCode: 409 });
      }
      if (orderData?.payment?.method !== 'razorpay' || orderData?.payment?.status !== 'captured') {
        throw Object.assign(new Error('Supplier fulfillment requires persisted captured Razorpay payment'), { statusCode: 409 });
      }
      if (orderData.payment.reconciliationRequired === true) {
        throw Object.assign(new Error('Payment requires reconciliation before supplier fulfillment can continue'), { statusCode: 409 });
      }

      const items = (orderData.items || []) as OrderItem[];
      const itemIndex = body.itemId
        ? items.findIndex((item) => item.itemId === body.itemId)
        : (body.legacyItemIndex as number);
      if (itemIndex < 0 || itemIndex >= items.length) {
        throw Object.assign(new Error('Order item not found; refresh the order'), { statusCode: 404 });
      }
      const item = items[itemIndex];
      if (!body.itemId && (item.itemId || item.productId !== body.expectedProductId ||
          (item.variantSku || '') !== (body.expectedVariantSku || ''))) {
        throw Object.assign(new Error('Legacy order item changed; refresh the order'), { statusCode: 409 });
      }
      if (user.role !== 'admin' && item.sellerId !== user.uid) {
        throw Object.assign(new Error('Unauthorized: this item is assigned to another supplier'), { statusCode: 403 });
      }
      if (user.role !== 'admin' && item.itemId && item.fulfillmentStatus === 'awaiting_assignment') {
        throw Object.assign(new Error('This item has not been assigned by an administrator'), { statusCode: 403 });
      }
      if (body.itemId && !item.itemId) {
        throw Object.assign(new Error('Order item identifier is invalid'), { statusCode: 409 });
      }

      const currentStatus = (item.fulfillmentStatus || 'pending') as FulfillmentStatus;
      const paymentCheck = validatePaymentForFulfillment(orderData.payment, nextStatus);
      if (!paymentCheck.allowed) throw Object.assign(new Error(paymentCheck.reason), { statusCode: 409 });
      const transition = isValidFulfillmentTransition(currentStatus, nextStatus);
      if (!transition.valid) throw Object.assign(new Error(transition.reason || 'Invalid status transition'), { statusCode: 400 });

      const updatedItems = items.map((candidate, index) => {
        if (index !== itemIndex) return candidate;
        const tracking = { ...(candidate.trackingDetails || {}) };
        const carrier = body.carrier?.trim() || tracking.carrier;
        const trackingNumber = body.trackingNumber?.trim() || tracking.trackingNumber;
        const trackingUrl = body.trackingUrl?.trim() || tracking.trackingUrl;
        const isDispatch = nextStatus === 'dispatched' || nextStatus === 'shipped';
        const changedTracking = Boolean(body.carrier || body.trackingNumber || body.trackingUrl);
        const trackingIdentityChanged = Boolean(isDispatch && trackingNumber && tracking.trackingNumber && trackingNumber !== tracking.trackingNumber);
        const updatedTracking = {
          ...tracking,
          ...(carrier ? { carrier } : {}),
          ...(trackingNumber ? { trackingNumber } : {}),
          ...(trackingUrl ? { trackingUrl } : {}),
          ...(body.estimatedDelivery?.trim() ? { estimatedDelivery: body.estimatedDelivery.trim() } : {}),
          ...(isDispatch ? { shipmentId: trackingIdentityChanged ? randomUUID() : tracking.shipmentId || randomUUID(), shippedAt: trackingIdentityChanged ? now : tracking.shippedAt || now } : {}),
          ...(nextStatus === 'delivered' ? { deliveredAt: now } : {}),
          ...(changedTracking ? {
            updates: [...(tracking.updates || []), {
              timestamp: now, ...(carrier ? { carrier } : {}),
              ...(trackingNumber ? { trackingNumber } : {}), ...(trackingUrl ? { trackingUrl } : {}),
            }],
          } : {}),
        };
        return {
          ...candidate,
          fulfillmentStatus: nextStatus,
          ...(Object.keys(updatedTracking).length ? { trackingDetails: updatedTracking } : {}),
        };
      });
      const orderStatus = computeOverallOrderStatus(updatedItems, orderData.orderStatus || 'pending');
      const timeline = [...(orderData.statusTimeline || []), {
        status: nextStatus,
        timestamp: now,
        note: `Order item status updated to "${nextStatus}"${body.trackingNumber ? ` (Tracking ${body.trackingNumber})` : ''}.`,
        updatedBy: 'supplier-fulfillment',
      }];
      transaction.update(orderRef, {
        items: updatedItems,
        sellerIds: deriveSellerIdsFromItems(updatedItems),
        orderStatus,
        statusTimeline: timeline,
        updatedAt: now,
      });
      transaction.set(fulfillmentEventRef, {
        orderId,
        itemId: item.itemId || null,
        productId: item.productId,
        supplierId: item.sellerId,
        from: currentStatus,
        to: nextStatus,
        actorId: user.uid,
        timestamp: now,
        ...(body.reason?.trim() ? { reason: body.reason.trim() } : {}),
      });
      return { orderStatus, customerId: orderData.customerId };
    });

    if (result.customerId) {
      try {
        await adminDb.collection('notifications').add({
          userId: result.customerId,
          title: `Shipment Update: #${orderId.slice(0, 8)}`,
          message: `An order item is now ${nextStatus}${body.trackingNumber ? ` (tracking ${body.trackingNumber})` : ''}.`,
          type: 'order', link: `/account/orders/${orderId}`, read: false, createdAt: now,
        });
      } catch (error) { console.warn('Fulfillment notification could not be created:', error); }
    }
    return NextResponse.json({ success: true, orderStatus: result.orderStatus });
  } catch (error) {
    const status = (error as TransactionError).statusCode || 500;
    if (status === 500) console.error('Order fulfillment update error:', error);
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Failed to update order fulfillment' }, { status });
  }
}
