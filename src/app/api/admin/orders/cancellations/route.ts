import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { checkAdminCancellationEligibility } from '@/lib/orders/admin-cancellation';
import { anyShipmentCarrierConfirmedDelivered } from '@/lib/shipments/carrier-delivery';

export async function GET(request: NextRequest) {
  if (!await requireServerRole(request, ['admin'])) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  try {
    const snapshot = await adminDb.collection('orders').where('orderStatus', 'in', ['pending', 'confirmed']).limit(100).get();
    const orders = await Promise.all(snapshot.docs.map(async (doc) => {
      const order = doc.data();
      const items = Array.isArray(order.items) ? order.items : [];
      const shipments = await adminDb.collection('shipments').where('orderId', '==', doc.id).get();
      const delivered = anyShipmentCarrierConfirmedDelivered(shipments.docs.map((shipment) => shipment.data()));
      const eligible = checkAdminCancellationEligibility(order, shipments.docs.map((shipment) => shipment.data())).eligible;
      return {
        id: doc.id,
        orderNumber: typeof order.orderNumber === 'string' ? order.orderNumber : doc.id,
        orderStatus: order.orderStatus,
        cancellationStatus: order.cancellationStatus || 'none',
        paymentStatus: order.payment?.status || 'unknown',
        paymentMethod: order.payment?.method || 'unknown',
        reconciliationRequired: order.payment?.reconciliationRequired === true,
        items: items.map((item: Record<string, unknown>) => ({
          title: typeof item.title === 'string' ? item.title : 'Item',
          quantity: Number.isSafeInteger(item.quantity) ? item.quantity : null,
          supplier: typeof item.sellerStoreName === 'string' ? item.sellerStoreName : 'Supplier unavailable',
          fulfillmentStatus: typeof item.fulfillmentStatus === 'string' ? item.fulfillmentStatus : 'unknown',
        })),
        carrierConfirmedDelivered: delivered,
        eligible,
      };
    }));
    return NextResponse.json({ orders }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Cancellation candidates could not be loaded.' }, { status: 503 });
  }
}
