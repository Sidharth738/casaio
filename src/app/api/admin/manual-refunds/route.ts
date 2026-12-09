import { NextRequest, NextResponse } from 'next/server';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { adminDb } from '@/lib/firebase/admin';
import { financeApproverMatches, isManualRefundInput, manualRefundCaseId, recordManualRefundAction } from '@/lib/refunds/manual-refunds';
import { isRefundAttempt } from '@/lib/payment/refund-attempts';
import { notifyVerifiedManualRefundCase } from '@/lib/notifications/customer-lifecycle';

export const runtime = 'nodejs';

function mask(value: unknown) {
  return typeof value === 'string' && value.length > 4 ? `••••${value.slice(-4)}` : null;
}

function timestamp(value: unknown) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function') {
    const date = (value.toDate as () => Date)();
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

export async function GET(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin authorization required' }, { status: 403 });
  try {
    const attempts = await adminDb.collectionGroup('refundAttempts')
      .orderBy('createdAt', 'desc').limit(100).get();
    const cases = await Promise.all(attempts.docs.map(async (document) => {
      const parent = document.ref.parent.parent;
      if (!parent) return null;
      const [orderSnapshot, manualSnapshot] = await Promise.all([
        parent.get(), adminDb.collection('manualRefundCases')
          .doc(manualRefundCaseId(parent.id, document.id)).get(),
      ]);
      if (!orderSnapshot.exists) return null;
      const order = orderSnapshot.data() || {};
      const attempt = document.data();
      const manual = manualSnapshot.data() || {};
      const activitySnapshot = await manualSnapshot.ref.collection('events').orderBy('createdAt', 'desc').limit(20).get();
      return {
        orderId: parent.id,
        orderReference: typeof order.orderNumber === 'string' ? order.orderNumber : parent.id,
        attemptId: document.id,
        requestedAmountPaise: isRefundAttempt(attempt) ? attempt.amount : null,
        currency: isRefundAttempt(attempt) ? attempt.currency : null,
        attemptState: isRefundAttempt(attempt) ? attempt.state : 'invalid_record',
        providerRefundReference: mask(manual.manuallyRecordedProviderRefundId || attempt.providerRefundId || order.payment?.razorpayRefundId),
        manualProviderRefundIdPresent: typeof manual.manuallyRecordedProviderRefundId === 'string' && manual.manuallyRecordedProviderRefundId.length > 0,
        providerStatus: isRefundAttempt(attempt) ? attempt.providerStatus || null : null,
        paymentReference: mask(order.payment?.razorpayPaymentId),
        reconciliationState: typeof manual.state === 'string' ? manual.state :
          order.payment?.reconciliationRequired === true ? 'reconciliation_required' : 'not_recorded',
        reconciliationRequired: manual.reconciliationRequired === true || order.payment?.reconciliationRequired === true,
        reason: typeof order.payment?.reconciliationReason === 'string' ? order.payment.reconciliationReason : null,
        financialPosting: typeof manual.financialPosting === 'string' ? manual.financialPosting : 'not_recorded',
        createdAt: typeof attempt.createdAt === 'string' ? attempt.createdAt : null,
        activity: activitySnapshot.docs.map((entry) => {
          const event = entry.data();
          return {
            action: typeof event.action === 'string' ? event.action : 'manual_refund_action',
            outcome: typeof event.outcome === 'string' ? event.outcome : 'recorded',
            actorReference: mask(event.actorUid),
            reason: typeof event.reason === 'string' ? event.reason : null,
            evidenceReference: typeof event.evidenceReference === 'string' ? event.evidenceReference : null,
            providerRefundReference: mask(event.providerRefundId),
            createdAt: timestamp(event.createdAt),
          };
        }),
      };
    }));
    return NextResponse.json({
      cases: cases.filter(Boolean),
      canRecordFinanceActions: financeApproverMatches(admin.uid),
      financeActionConfigured: Boolean(process.env.CASAIO_FINANCE_APPROVER_UID),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Manual refund cases could not be loaded' }, { status: 503 });
  }
}

export async function POST(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin authorization required' }, { status: 403 });
  if (!process.env.CASAIO_FINANCE_APPROVER_UID) {
    return NextResponse.json({ error: 'Finance approver is not configured' }, { status: 503 });
  }
  if (!financeApproverMatches(admin.uid)) {
    return NextResponse.json({ error: 'Finance approver authorization required' }, { status: 403 });
  }
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const actionId = request.headers.get('idempotency-key') || '';
  const input = body ? { ...body, actionId } : null;
  if (!input || !isManualRefundInput(input)) {
    return NextResponse.json({ error: 'A valid action, order, attempt, reason and evidence reference are required' }, { status: 400 });
  }
  try {
    const result = await recordManualRefundAction(input, admin.uid, process.env.CASAIO_FINANCE_APPROVER_UID);
    if (input.action === 'verify_processed' && 'caseId' in result && typeof result.caseId === 'string') {
      try { await notifyVerifiedManualRefundCase(result.caseId); } catch { /* Only persisted verified evidence is eligible for customer notification. */ }
    }
    if (result.kind === 'not_found') return NextResponse.json({ error: 'Refund case not found' }, { status: 404 });
    if (result.kind === 'scope_mismatch') return NextResponse.json({ error: 'Refund case association is inconsistent' }, { status: 409 });
    if (result.kind === 'not_eligible' || result.kind === 'frozen') return NextResponse.json({ error: 'Refund case requires reconciliation and cannot be advanced' }, { status: 409 });
    if (result.kind === 'evidence_conflict') return NextResponse.json({ state: 'reconciliation_required', caseId: result.caseId }, { status: 409 });
    if (result.kind === 'idempotency_conflict') return NextResponse.json({ error: 'Idempotency key was already used for a different action' }, { status: 409 });
    if (result.kind === 'unauthorized') return NextResponse.json({ error: 'Finance approver authorization required' }, { status: 403 });
    return NextResponse.json({ ...result }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Manual refund action could not be recorded' }, { status: 503 });
  }
}
