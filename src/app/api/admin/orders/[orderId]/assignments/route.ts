import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { deriveSellerIdsFromItems } from '@/lib/orders/legacy-compatibility';
import type { FulfillmentStatus, Order, OrderItem } from '@/types';

interface RouteError extends Error { statusCode?: number }

export async function POST(req: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const actor = await requireServerRole(req, ['admin']);
  if (!actor) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });

  try {
    const { orderId } = await params;
    const body = await req.json() as {
      itemId?: string;
      legacyItemIndex?: number;
      expectedProductId?: string;
      expectedVariantSku?: string;
      supplierId?: string;
      reason?: string;
    };
    const supplierId = typeof body.supplierId === 'string' ? body.supplierId.trim() : '';
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!supplierId || (!body.itemId && !Number.isSafeInteger(body.legacyItemIndex))) {
      return NextResponse.json({ error: 'A supplier and order item are required' }, { status: 400 });
    }

    const orderRef = adminDb.collection('orders').doc(orderId);
    const assignmentEventId = randomUUID();
    const legacyItemId = randomUUID();
    const assignmentEventRef = orderRef.collection('assignmentHistory').doc(assignmentEventId);
    const sellerRef = adminDb.collection('sellers').doc(supplierId);
    const userRef = adminDb.collection('users').doc(supplierId);
    const now = new Date().toISOString();

    const item = await adminDb.runTransaction(async (transaction) => {
      const orderSnap = await transaction.get(orderRef);
      if (!orderSnap.exists) throw Object.assign(new Error('Order not found'), { statusCode: 404 });
      const order = { id: orderSnap.id, ...orderSnap.data() } as Order;
      if (order.payment?.method !== 'razorpay' || order.payment?.status !== 'captured') {
        throw Object.assign(new Error('Only orders with persisted captured Razorpay payment can be assigned'), { statusCode: 409 });
      }
      if (order.payment.reconciliationRequired === true) {
        throw Object.assign(new Error('Payment requires reconciliation before supplier assignment'), { statusCode: 409 });
      }
      if (order.orderStatus === 'cancelled' || order.cancellationStatus === 'processing' || order.cancellationStatus === 'completed') {
        throw Object.assign(new Error('Cancelled or cancelling orders cannot be assigned'), { statusCode: 409 });
      }

      const items = [...(order.items || [])];
      let itemIndex = -1;
      if (body.itemId) itemIndex = items.findIndex((candidate) => candidate.itemId === body.itemId);
      else if (Number.isSafeInteger(body.legacyItemIndex) && body.legacyItemIndex! >= 0 && body.legacyItemIndex! < items.length) {
        const candidate = items[body.legacyItemIndex!];
        if (!candidate.itemId && candidate.productId === body.expectedProductId &&
            (candidate.variantSku || '') === (body.expectedVariantSku || '')) itemIndex = body.legacyItemIndex!;
      }
      if (itemIndex < 0) throw Object.assign(new Error('Order item changed or could not be identified; refresh and try again'), { statusCode: 409 });

      const current = items[itemIndex];
      const status = current.fulfillmentStatus || 'pending';
      if (!['awaiting_assignment', 'pending', 'assigned', 'rejected'].includes(status)) {
        throw Object.assign(new Error('This item can no longer be assigned or reassigned after supplier work begins'), { statusCode: 409 });
      }
      const previousSupplierId = status === 'awaiting_assignment' ? null : (current.sellerId || null);
      if (previousSupplierId && previousSupplierId !== supplierId && !reason) {
        throw Object.assign(new Error('A reason is required when reassigning an item'), { statusCode: 400 });
      }
      if (previousSupplierId === supplierId && status === 'assigned') {
        throw Object.assign(new Error('This item is already assigned to that supplier'), { statusCode: 409 });
      }

      const [sellerSnap, userSnap] = await Promise.all([transaction.get(sellerRef), transaction.get(userRef)]);
      if (!sellerSnap.exists || sellerSnap.data()?.status !== 'approved' ||
          !userSnap.exists || userSnap.data()?.status !== 'active' || userSnap.data()?.role !== 'seller') {
        throw Object.assign(new Error('Supplier must be approved and active'), { statusCode: 400 });
      }
      const sellerData = sellerSnap.data() || {};
      items[itemIndex] = {
        ...current,
        itemId: current.itemId || legacyItemId,
        sellerId: supplierId,
        sellerStoreName: typeof sellerData.storeName === 'string' ? sellerData.storeName : current.sellerStoreName,
        fulfillmentStatus: 'assigned' as FulfillmentStatus,
      };
      const timeline = [...(order.statusTimeline || []), {
        status: 'assigned', timestamp: now,
        note: 'An order item assignment was updated.',
        updatedBy: 'admin-assignment',
      }];
      transaction.update(orderRef, {
        items,
        sellerIds: deriveSellerIdsFromItems(items),
        statusTimeline: timeline,
        updatedAt: now,
      });
      transaction.set(assignmentEventRef, {
        orderId,
        itemId: items[itemIndex].itemId,
        productId: current.productId,
        previousSupplierId,
        newSupplierId: supplierId,
        actorId: actor.uid,
        timestamp: now,
        ...(reason ? { reason } : {}),
      });
      return items[itemIndex] as OrderItem;
    });

    return NextResponse.json({ success: true, item, assignmentEventId });
  } catch (error) {
    const status = (error as RouteError).statusCode || 500;
    if (status === 500) console.error('Order item assignment failed:', error);
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not assign order item' }, { status });
  }
}
