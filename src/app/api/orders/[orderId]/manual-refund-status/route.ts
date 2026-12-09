import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerUser } from '@/lib/firebase/server-auth';
import { toCustomerManualRefundStatus } from '@/lib/refunds/manual-refunds';

export const runtime = 'nodejs';

export async function GET(request: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const user = await requireServerUser(request);
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const { orderId } = await params;
  if (!orderId || orderId.length > 150 || orderId.includes('/')) {
    return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  }
  try {
    const orderRef = adminDb.collection('orders').doc(orderId);
    const order = await orderRef.get();
    if (!order.exists || order.data()?.customerId !== user.uid) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }
    const snapshot = await adminDb.collection('manualRefundCases').where('orderId', '==', orderId).limit(20).get();
    return NextResponse.json({
      refunds: snapshot.docs.flatMap((doc) => {
        const status = toCustomerManualRefundStatus(doc.data());
        return status ? [status] : [];
      }),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Refund status could not be loaded' }, { status: 503 });
  }
}
