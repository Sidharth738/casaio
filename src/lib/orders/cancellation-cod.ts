import type { DocumentReference } from 'firebase-admin/firestore';
import { NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import type { OrderItem } from '@/types';
import { getActivePaymentAttemptRef, getCheckoutCoordinationRef } from '@/lib/payment/attempts';
import { buildCancellationInventoryUpdates } from '@/lib/orders/cancellation-inventory';
import { isBeforeSupplierWorkForCancellation } from '@/lib/orders/fulfillment-validation';
import { anyShipmentCarrierConfirmedDelivered } from '@/lib/shipments/carrier-delivery';
import { getCouponUserUsageRefs } from '@/lib/coupons/user-usage';
import type { CancellationActor } from '@/lib/payment/refund-attempts';

const CANCELLABLE_STATUSES = ['pending', 'confirmed'];

export async function processCodCancellation(orderId: string, customerId: string, actor?: CancellationActor) {
  try {
    const orderRef = adminDb.collection('orders').doc(orderId);
    const reservation = await adminDb.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(orderRef);
      if (!snapshot.exists) return { error: 'Order not found', status: 404 } as const;

      const order = snapshot.data()!;
      if (order.customerId !== customerId) return { error: 'Order not found', status: 404 } as const;
      if (order.orderStatus === 'cancelled') return { alreadyCancelled: true } as const;
      if (order.cancellationStatus === 'processing') {
        return { error: 'Cancellation is already being processed', status: 409 } as const;
      }
      if (!CANCELLABLE_STATUSES.includes(order.orderStatus)) {
        return { error: 'This order can no longer be cancelled because fulfillment has progressed', status: 409 } as const;
      }
      if (!Array.isArray(order.items) || order.items.length === 0 || order.items.some((item: OrderItem) => !isBeforeSupplierWorkForCancellation(item.fulfillmentStatus))) {
        return { error: 'This order can no longer be cancelled because fulfillment has started', status: 409 } as const;
      }
      const shipmentSnapshot = await transaction.get(
        adminDb.collection('shipments').where('orderId', '==', orderId),
      );
      if (anyShipmentCarrierConfirmedDelivered(shipmentSnapshot.docs.map((doc) => doc.data()))) {
        return { error: 'This order cannot be cancelled because a shipment is confirmed delivered. Contact support for return assistance.', status: 409 } as const;
      }

      const payment = order.payment || {};
      const isCod = payment.method === 'cod' && payment.status === 'pending';
      const isPaidOnline = payment.method === 'razorpay' && payment.status === 'captured' && payment.razorpayPaymentId;
      if (!isCod && !isPaidOnline) {
        return { error: 'Online payment is still pending or unavailable. Please wait for payment to finish before cancelling.', status: 409 } as const;
      }

      transaction.update(orderRef, {
        cancellationStatus: 'processing',
        cancellationReason: actor?.reason || 'Cancelled by customer',
        cancellationActor: { uid: actor?.uid || customerId, role: actor?.role || 'customer', recordedAt: new Date().toISOString() },
        updatedAt: new Date().toISOString(),
      });
      return { order, isCod } as const;
    });

    if ('error' in reservation) {
      return NextResponse.json({ error: reservation.error }, { status: reservation.status });
    }
    if ('alreadyCancelled' in reservation) {
      return NextResponse.json({ success: true, message: 'Order is already cancelled' });
    }

    const now = new Date().toISOString();
    try {
      const completion = await adminDb.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(orderRef);
        if (!snapshot.exists) throw new Error('Order not found while completing cancellation');
        const current = snapshot.data()!;
        if (current.cancellationStatus !== 'processing') {
          throw new Error('Order cancellation state changed');
        }
        const shipmentSnapshot = await transaction.get(
          adminDb.collection('shipments').where('orderId', '==', orderId),
        );
        if (anyShipmentCarrierConfirmedDelivered(shipmentSnapshot.docs.map((doc) => doc.data()))) {
          throw new Error('A shipment was confirmed delivered while cancellation was being processed');
        }

        let releaseCouponReservation: DocumentReference | null = null;
        let nextCouponUsageCount: number | null = null;
        const couponId = current.couponApplied?.couponId;
        if (current.payment?.method === 'cod' && typeof couponId === 'string' &&
            typeof current.customerId === 'string') {
          const refs = getCouponUserUsageRefs(adminDb, couponId, current.customerId, orderId);
          const [usageSnap, reservationSnap] = await Promise.all([
            transaction.get(refs.usageRef),
            transaction.get(refs.reservationRef),
          ]);
          if (usageSnap.exists || reservationSnap.exists) {
            const usage = usageSnap.data();
            const couponReservation = reservationSnap.data();
            if (!usageSnap.exists || usage?.state !== 'ready' || !reservationSnap.exists ||
                couponReservation?.couponId !== couponId || couponReservation?.customerId !== current.customerId ||
                couponReservation?.orderId !== orderId || !Number.isSafeInteger(usage?.occupiedCount) ||
                (usage.occupiedCount as number) < 0) {
              throw new Error('Coupon cancellation reservation requires reconciliation');
            }
            if (couponReservation.state === 'awaiting_delivery') {
              if ((usage.occupiedCount as number) < 1) throw new Error('Coupon usage counter is inconsistent');
              releaseCouponReservation = refs.reservationRef;
              nextCouponUsageCount = (usage.occupiedCount as number) - 1;
            } else if (couponReservation.state !== 'released') {
              throw new Error('Coupon reservation cannot be released after consumption');
            }
          }
        }

        const items = current.items as OrderItem[];
        const productRefs = Array.from(new Set(items.map((item) => item.productId)))
          .map((productId) => adminDb.collection('products').doc(productId));
        const [productSnapshots, activeAttemptSnap, checkoutCoordinationSnap] = await Promise.all([
          Promise.all(productRefs.map((ref) => transaction.get(ref))),
          transaction.get(getActivePaymentAttemptRef(customerId)),
          transaction.get(getCheckoutCoordinationRef(customerId)),
        ]);
        const productData = new Map<string, Record<string, unknown>>();
        for (let index = 0; index < productRefs.length; index++) {
          const snapshot = productSnapshots[index];
          if (snapshot.exists) productData.set(productRefs[index].id, snapshot.data() || {});
        }
        const inventoryRestoration = buildCancellationInventoryUpdates(items, productData, now);
        if (!inventoryRestoration.ok) {
          throw new Error(inventoryRestoration.error);
        }
        for (const [productId, updates] of inventoryRestoration.updates) {
          transaction.update(adminDb.collection('products').doc(productId), updates);
        }

        transaction.update(orderRef, {
          orderStatus: 'cancelled',
          items: items.map((item) => ({ ...item, fulfillmentStatus: 'cancelled' })),
          cancellationStatus: 'completed',
          statusTimeline: [
            ...(current.statusTimeline || []),
            {
              status: 'cancelled',
              timestamp: now,
              note: actor?.role === 'admin' ? actor.reason : 'Order cancelled by the customer.',
              updatedBy: actor?.uid || customerId,
            },
          ],
          updatedAt: now,
        });
        if (releaseCouponReservation && nextCouponUsageCount !== null) {
          transaction.update(releaseCouponReservation, { state: 'released', updatedAt: now });
          const usageRef = releaseCouponReservation.parent.parent;
          if (!usageRef) throw new Error('Coupon usage ledger path is invalid');
          transaction.update(usageRef, { occupiedCount: nextCouponUsageCount, updatedAt: now });
        }
        const activeAttemptRef = getActivePaymentAttemptRef(customerId);
        if (activeAttemptSnap.data()?.orderId === orderId) transaction.delete(activeAttemptRef);
        const checkoutCoordinationRef = getCheckoutCoordinationRef(customerId);
        if (checkoutCoordinationSnap.data()?.orderId === orderId) transaction.delete(checkoutCoordinationRef);
        return { failed: false as const, pending: false as const };
      });
      if (completion.failed) {
        return NextResponse.json({ error: 'Order cancellation could not be completed.' }, { status: 409 });
      }
      return NextResponse.json({
        success: true,
        message: 'Order cancelled successfully.',
        paymentStatus: 'pending',
      });
    } catch (error) {
      // If Razorpay accepted a refund but Firestore completion failed, allow a retry.
      // The retry checks for the existing refund receipt before creating another one.
      await adminDb.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(orderRef);
        if (snapshot.exists && snapshot.data()?.cancellationStatus === 'processing') {
          transaction.update(orderRef, { cancellationStatus: 'failed', updatedAt: new Date().toISOString() });
        }
      });
      throw error;
    }  } catch {
    return NextResponse.json({ error: 'Failed to cancel order' }, { status: 500 });
  }
}
