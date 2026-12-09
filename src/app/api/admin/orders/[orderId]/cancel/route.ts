import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { processOnlineCancellation } from '@/lib/orders/cancellation-refund';
import { processCodCancellation } from '@/lib/orders/cancellation-cod';
import { checkAdminCancellationEligibility } from '@/lib/orders/admin-cancellation';
import { anyShipmentCarrierConfirmedDelivered } from '@/lib/shipments/carrier-delivery';

const reasonValid = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length >= 10 && value.trim().length <= 500;

export async function GET(request: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const { orderId } = await params;
  if (!orderId || orderId.includes('/')) return NextResponse.json({ error: 'Invalid order reference' }, { status: 400 });
  const [orderSnapshot, shipments] = await Promise.all([
    adminDb.collection('orders').doc(orderId).get(),
    adminDb.collection('shipments').where('orderId', '==', orderId).get(),
  ]);
  if (!orderSnapshot.exists) return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  const order = orderSnapshot.data()!;
  const items = Array.isArray(order.items) ? order.items.map((item: Record<string, unknown>) => ({
    itemId: typeof item.itemId === 'string' ? item.itemId : null,
    title: typeof item.title === 'string' ? item.title : 'Item',
    quantity: Number.isSafeInteger(item.quantity) ? item.quantity : null,
    supplier: typeof item.sellerStoreName === 'string' ? item.sellerStoreName : 'Supplier unavailable',
    fulfillmentStatus: typeof item.fulfillmentStatus === 'string' ? item.fulfillmentStatus : 'unknown',
  })) : [];
  return NextResponse.json({
    order: {
      id: orderSnapshot.id,
      orderNumber: typeof order.orderNumber === 'string' ? order.orderNumber : orderSnapshot.id,
      orderStatus: order.orderStatus,
      cancellationStatus: order.cancellationStatus || 'none',
      payment: { method: order.payment?.method, status: order.payment?.status,
        reconciliationRequired: order.payment?.reconciliationRequired === true },
      items,
      carrierConfirmedDelivered: anyShipmentCarrierConfirmedDelivered(shipments.docs.map((doc) => doc.data())),
    },
  }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const { orderId } = await params;
  if (!orderId || orderId.includes('/')) return NextResponse.json({ error: 'Invalid order reference' }, { status: 400 });
  const body = await request.json().catch(() => null) as { reason?: unknown } | null;
  if (!reasonValid(body?.reason)) return NextResponse.json({ error: 'Provide a cancellation reason of 10 to 500 characters.' }, { status: 400 });
  const reason = body.reason.trim();
  const actionId = request.headers.get('idempotency-key');
  if (!actionId || !/^[a-zA-Z0-9_-]{12,120}$/.test(actionId)) {
    return NextResponse.json({ error: 'A valid Idempotency-Key is required.' }, { status: 400 });
  }
  const orderRef = adminDb.collection('orders').doc(orderId);
  const auditId = createHash('sha256').update(`${admin.uid}\0${actionId}`).digest('hex');
  const auditRef = orderRef.collection('adminCancellationActions').doc(auditId);
  const preflight = await adminDb.runTransaction(async (tx) => {
    const [orderSnap, shipmentSnap, priorAction] = await Promise.all([
      tx.get(orderRef), tx.get(adminDb.collection('shipments').where('orderId', '==', orderId)), tx.get(auditRef),
    ]);
    if (!orderSnap.exists) return { kind: 'not_found' as const };
    const order = orderSnap.data()!;
    const prev = { orderStatus: order.orderStatus, cancellationStatus: order.cancellationStatus || 'none', paymentStatus: order.payment?.status };
    if (!checkAdminCancellationEligibility(order, shipmentSnap.docs.map((doc) => doc.data())).eligible) {
      return { kind: 'ineligible' as const };
    }
    if (priorAction.exists) {
      const previousAction = priorAction.data();
      if (previousAction?.actorUid !== admin.uid || previousAction?.reason !== reason) return { kind: 'idempotency_conflict' as const };
      return { kind: 'duplicate' as const, customerId: order.customerId };
    }
    tx.create(auditRef, {
      actorUid: admin.uid, reason, action: 'admin_cancellation_requested', previousState: prev,
      createdAt: FieldValue.serverTimestamp(),
    });
    return { kind: 'ready' as const, customerId: order.customerId };
  });
  if (preflight.kind === 'not_found') return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  if (preflight.kind === 'idempotency_conflict') return NextResponse.json({ error: 'Idempotency key was already used for a different cancellation request.' }, { status: 409 });
  if (preflight.kind === 'ineligible') return NextResponse.json({ error: 'Cancellation is blocked: payment must be captured with no open reconciliation, every item must be before supplier work, and no shipment may be carrier-confirmed delivered.' }, { status: 409 });
  if (typeof preflight.customerId !== 'string') return NextResponse.json({ error: 'Order owner data requires support review.' }, { status: 409 });
  const result = await processOnlineCancellation(orderId, preflight.customerId, { uid: admin.uid, role: 'admin', reason });
  if (result) return result;
  return processCodCancellation(orderId, preflight.customerId, { uid: admin.uid, role: 'admin', reason });
}
