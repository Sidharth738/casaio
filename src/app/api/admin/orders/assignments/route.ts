import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import type { Order } from '@/types';

export async function GET(req: NextRequest) {
  const actor = await requireServerRole(req, ['admin']);
  if (!actor) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });

  try {
    const [ordersSnap, sellersSnap] = await Promise.all([
      adminDb.collection('orders').get(),
      adminDb.collection('sellers').where('status', '==', 'approved').get(),
    ]);
    const activeSellers = await Promise.all(sellersSnap.docs.map(async (doc) => {
      const userSnap = await adminDb.collection('users').doc(doc.id).get();
      const seller = doc.data();
      if (!userSnap.exists || userSnap.data()?.status !== 'active' || userSnap.data()?.role !== 'seller') return null;
      return { id: doc.id, storeName: typeof seller.storeName === 'string' ? seller.storeName : 'Approved supplier' };
    }));
    const sellers = activeSellers.filter((seller): seller is { id: string; storeName: string } => seller !== null);

    const orders = (await Promise.all(ordersSnap.docs.map(async (doc) => {
      const order = { id: doc.id, ...doc.data() } as Order;
      if (order.payment?.method !== 'razorpay' || order.payment?.status !== 'captured' || order.payment.reconciliationRequired) return null;
      const [historySnap, fulfillmentHistorySnap] = await Promise.all([
        doc.ref.collection('assignmentHistory').get(),
        doc.ref.collection('fulfillmentHistory').get(),
      ]);
      const historyByItem = new Map<string, Array<Record<string, unknown>>>();
      const fulfillmentByItem = new Map<string, Array<Record<string, unknown>>>();
      for (const eventDoc of historySnap.docs) {
        const event = eventDoc.data();
        if (typeof event.itemId !== 'string') continue;
        historyByItem.set(event.itemId, [...(historyByItem.get(event.itemId) || []), event]);
      }
      for (const eventDoc of fulfillmentHistorySnap.docs) {
        const event = eventDoc.data();
        if (typeof event.itemId !== 'string') continue;
        fulfillmentByItem.set(event.itemId, [...(fulfillmentByItem.get(event.itemId) || []), event]);
      }
      const orderItems = (Array.isArray(order.items) ? order.items : []).map((item, legacyItemIndex) => ({
        ...item,
        fulfillmentStatus: item.fulfillmentStatus || 'pending',
        legacyItemIndex,
        ...(item.itemId && historyByItem.has(item.itemId) ? { assignmentHistory: historyByItem.get(item.itemId)!.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp))) } : {}),
        ...(item.itemId && fulfillmentByItem.has(item.itemId) ? { fulfillmentHistory: fulfillmentByItem.get(item.itemId)!.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp))) } : {}),
      }));
      const hasActionableItem = orderItems.some((item) => ['awaiting_assignment', 'assigned', 'rejected', 'pending'].includes(item.fulfillmentStatus));
      if (!hasActionableItem && historySnap.empty) return null;
      return { id: order.id, orderNumber: order.orderNumber, createdAt: order.createdAt, customerName: order.customerDetails?.name, items: orderItems };
    }))).filter((order) => order !== null);
    return NextResponse.json({ orders, sellers });
  } catch (error) {
    console.error('Admin assignment queue read failed:', error);
    return NextResponse.json({ error: 'Could not load eligible orders' }, { status: 500 });
  }
}
