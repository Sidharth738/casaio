import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerUser } from '@/lib/firebase/server-auth';
import { parseReturnRequest } from '@/lib/returns/domain';
import { submitReturnRequest } from '@/lib/returns/repository';
import { notifyReturnRequest } from '@/lib/notifications/customer-lifecycle';

export async function POST(request: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const user = await requireServerUser(request);
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const { orderId } = await params;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) return NextResponse.json({ error: 'Invalid order reference' }, { status: 400 });
  const bodyText = await request.text().catch(() => '');
  if (bodyText.length > 12_000) return NextResponse.json({ error: 'Return request is too large.' }, { status: 413 });
  const requestBody = (() => { try { return JSON.parse(bodyText); } catch { return null; } })();
  const parsed = parseReturnRequest(requestBody);
  if (!parsed) return NextResponse.json({ error: 'Return request details are invalid.' }, { status: 400 });
  const idempotencyKey = request.headers.get('idempotency-key') || '';
  if (!/^[A-Za-z0-9_-]{12,120}$/.test(idempotencyKey)) {
    return NextResponse.json({ error: 'A valid Idempotency-Key is required.' }, { status: 400 });
  }
  try {
    const result = await submitReturnRequest(adminDb, { orderId, customerId: user.uid, idempotencyKey, request: parsed });
    if (result.kind === 'not_found') return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    if (result.kind === 'invalid_order' || result.kind === 'invalid_selection') return NextResponse.json({ error: 'Selected order items require support review.' }, { status: 409 });
    if (result.kind === 'ineligible') return NextResponse.json({ error: 'The selected items are not currently eligible for a return request.' }, { status: 409 });
    if (result.kind === 'manual_review_required') return NextResponse.json({ error: 'The order item identity needs manual support review before a return request can be recorded.' }, { status: 409 });
    if (result.kind === 'conflict') return NextResponse.json({ error: 'This idempotency key or item has already been used by another return request.' }, { status: 409 });
    if (result.kind !== 'created' && result.kind !== 'duplicate') return NextResponse.json({ error: 'Return request could not be recorded.' }, { status: 503 });
    try { await notifyReturnRequest(result.returnId); } catch { /* Return request persistence is independent of notification delivery. */ }
    return NextResponse.json({
      returnId: result.returnId,
      state: result.state,
      manualReview: result.state === 'evidence_review',
      message: result.state === 'evidence_review'
        ? 'Your request is recorded for manual delivery-evidence review. It has not been approved and no refund has been initiated.'
        : 'Your request has been recorded for review.',
      duplicate: result.kind === 'duplicate',
    }, { status: result.kind === 'duplicate' ? 200 : result.state === 'evidence_review' ? 202 : 201, headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Return request could not be recorded. Check your requests before retrying.' }, { status: 503 });
  }
}
