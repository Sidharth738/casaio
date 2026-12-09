import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerUser } from '@/lib/firebase/server-auth';
import { projectCustomerShipment } from '@/lib/shipments/customer-projection';
import type { Order } from '@/types';
import type { CasaioShipment, ShiprocketTrackingEvent } from '@/types/shipment';

export async function GET(request: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const user = await requireServerUser(request);
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const { orderId } = await params;
  const orderSnap = await adminDb.collection('orders').doc(orderId).get();
  if (!orderSnap.exists || (orderSnap.data()?.customerId !== user.uid && user.role !== 'admin')) {
    return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  }
  const order = { id: orderSnap.id, ...orderSnap.data() } as Order;
  const snapshot = await adminDb.collection('shipments').where('orderId', '==', orderId).get();
  const shipments = await Promise.all(snapshot.docs.map(async (doc) => {
    const data = { id: doc.id, ...doc.data() } as CasaioShipment;
    const eventSnap = await doc.ref.collection('events').orderBy('receivedAt', 'desc').limit(50).get();
    const events = eventSnap.docs.map((eventDoc) => ({ id: eventDoc.id, ...eventDoc.data() }) as ShiprocketTrackingEvent);
    return projectCustomerShipment(order, data, events);
  }));
  return NextResponse.json({ shipments }, { headers: { 'Cache-Control': 'no-store' } });
}
