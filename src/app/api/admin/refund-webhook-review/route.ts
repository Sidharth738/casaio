import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { rupeesToPaise } from '@/lib/orders/money';
import { recordLegacyRefundReview } from '@/lib/payment/refund-webhook-review';

const masked = (value: unknown) => typeof value === 'string' && value ? `••••${value.slice(-4)}` : null;
const timestamp = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function') {
    const date = (value.toDate as () => Date)();
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
};

export async function GET(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  try {
    const snapshot = await adminDb.collection('refundWebhookReview').orderBy('receivedAt', 'desc').limit(100).get();
    const rows = await Promise.all(snapshot.docs.map(async (doc) => {
      const event = doc.data();
      const [stateSnap, orderSnap] = await Promise.all([
        adminDb.collection('refundWebhookReviewState').doc(doc.id).get(),
        typeof event.orderId === 'string' ? adminDb.collection('orders').doc(event.orderId).get() : Promise.resolve(null),
      ]);
      const latestId = typeof stateSnap.data()?.latestActionId === 'string' ? stateSnap.data()!.latestActionId as string : null;
      const latestAction = latestId
        ? await adminDb.collection('refundWebhookReviewActions').doc(latestId).get()
        : null;
      const latest = latestAction?.data();
      const order = orderSnap?.data();
      const validPaymentLink = orderSnap?.exists && order?.payment?.razorpayPaymentId === event.paymentId;
      let remainingPaise: number | null = null;
      if (validPaymentLink && Number.isSafeInteger(order?.payment?.refundedAmountPaise) &&
          typeof order?.pricing?.totalAmount === 'number') {
        try {
          const total = rupeesToPaise(order.pricing.totalAmount);
          const refunded = order.payment.refundedAmountPaise as number;
          if (Number.isSafeInteger(total) && total >= 0 && refunded >= 0 && refunded <= total) remainingPaise = total - refunded;
        } catch { /* Historical pricing may not be safely convertible. */ }
      }
      return {
        id: doc.id,
        orderReference: typeof event.orderId === 'string' ? event.orderId : null,
        paymentReference: masked(event.paymentId),
        refundReference: masked(event.refundId),
        amountPaise: Number.isSafeInteger(event.amountPaise) ? event.amountPaise : null,
        currency: typeof event.currency === 'string' ? event.currency : null,
        providerStatus: typeof event.providerStatus === 'string' ? event.providerStatus : null,
        event: typeof event.event === 'string' ? event.event : 'unknown',
        reason: typeof event.reason === 'string' ? event.reason : 'manual_review_required',
        receivedAt: typeof event.receivedAt === 'string' ? event.receivedAt : null,
        reviewed: stateSnap.data()?.reviewed === true,
        reviewVersion: Number.isSafeInteger(stateSnap.data()?.version) ? stateSnap.data()!.version as number : 0,
        reviewNote: typeof latest?.note === 'string' ? latest.note : null,
        reviewedAt: timestamp(latest?.createdAt),
        reviewedBy: masked(latest?.actorUid),
        remainingBalanceAvailable: remainingPaise !== null,
        remainingPaise,
      };
    }));
    return NextResponse.json({ events: rows }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Refund review events could not be loaded.' }, { status: 503 });
  }
}

export async function POST(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const body = await request.json().catch(() => null) as { eventId?: unknown; expectedVersion?: unknown; note?: unknown } | null;
  if (typeof body?.eventId !== 'string' || !/^[a-f0-9]{64}$/.test(body.eventId) ||
      !Number.isSafeInteger(body.expectedVersion) || typeof body.note !== 'string' ||
      body.note.trim().length < 10 || body.note.trim().length > 2000) {
    return NextResponse.json({ error: 'A valid event, current review version, and 10–2000 character note are required.' }, { status: 400 });
  }
  try {
    const result = await recordLegacyRefundReview(body.eventId, body.expectedVersion as number, admin.uid, body.note);
    if (result.kind === 'not_found') return NextResponse.json({ error: 'Review event not found' }, { status: 404 });
    if (result.kind === 'conflict') return NextResponse.json({ error: 'This event was reviewed by another administrator. Refresh before continuing.', version: result.version }, { status: 409 });
    if (result.kind !== 'recorded') return NextResponse.json({ error: 'Review note was not recorded.' }, { status: 400 });
    return NextResponse.json({ success: true, version: result.version, outcome: 'reviewed_unresolved' }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Review note could not be recorded.' }, { status: 503 });
  }
}
