import { NextRequest, NextResponse } from 'next/server';
import { FieldPath } from 'firebase-admin/firestore';
import type { QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { classifyRazorpayWebhookReceiptVersion, sanitizeWebhookErrorCode } from '@/lib/payment/razorpay-webhook-inbox';
import { recordWebhookInboxReview, type InboxReviewAction } from '@/lib/payment/webhook-inbox-operator';

function iso(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function') {
    const date = (value.toDate as () => Date)();
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function mask(value: unknown) {
  return typeof value === 'string' && value.length > 4 ? `••••${value.slice(-4)}` : null;
}

const LEGACY_SCAN_PAGE_SIZE = 100;
const LEGACY_SCAN_MAX_DOCUMENTS = 500;

function projectLegacyReceipt(doc: QueryDocumentSnapshot) {
  const row = doc.data();
  const versionClass = classifyRazorpayWebhookReceiptVersion(row.schemaVersion);
  return {
    eventKey: doc.id,
    eventId: typeof row.eventId === 'string' ? row.eventId : null,
    eventType: typeof row.eventType === 'string' ? row.eventType : null,
    schemaVersion: Number.isSafeInteger(row.schemaVersion) ? row.schemaVersion as number : null,
    versionClass,
    state: typeof row.state === 'string' ? row.state : 'unknown',
    receivedAt: iso(row.receivedAt),
    readOnly: true as const,
  };
}

async function listLegacyReceipts(cursor: string | null, limit: number) {
  const legacy: ReturnType<typeof projectLegacyReceipt>[] = [];
  let scanCursor = cursor;
  let scanned = 0;
  let exhausted = false;
  let hasMore = false;

  while (scanned < LEGACY_SCAN_MAX_DOCUMENTS && legacy.length <= limit) {
    const pageSize = Math.min(LEGACY_SCAN_PAGE_SIZE, LEGACY_SCAN_MAX_DOCUMENTS - scanned);
    let query = adminDb.collection('razorpayWebhookEvents').orderBy(FieldPath.documentId()).limit(pageSize);
    if (scanCursor) query = query.startAfter(scanCursor);
    const page = await query.get();
    if (page.docs.length === 0) { exhausted = true; break; }
    for (const doc of page.docs) {
      scanned++;
      scanCursor = doc.id;
      if (classifyRazorpayWebhookReceiptVersion(doc.data().schemaVersion) !== 'v2') {
        legacy.push(projectLegacyReceipt(doc));
        if (legacy.length > limit) { hasMore = true; break; }
      }
    }
    if (hasMore) break;
    if (page.docs.length < pageSize) { exhausted = true; break; }
  }
  if (!hasMore && !exhausted && scanned >= LEGACY_SCAN_MAX_DOCUMENTS) hasMore = true;
  const receipts = legacy.slice(0, limit);
  return {
    receipts,
    scanned,
    hasMore,
    // If an extra legacy row was found, resume after the last returned row so
    // that the extra row is included on the next page. Otherwise resume after
    // the last scanned document, including when the bounded scan was exhausted.
    nextCursor: hasMore ? (legacy.length > limit ? receipts.at(-1)?.eventKey || null : scanCursor) : null,
  };
}

async function projectInboxRow(doc: QueryDocumentSnapshot) {
  const row = doc.data();
  const paymentId = typeof row.entityIds?.paymentId === 'string' ? row.entityIds.paymentId : null;
  let orderReference: string | null = null;
  let verifiedPaymentReference: string | null = null;
  let verifiedRefundReference: string | null = null;
  if (paymentId) {
    const orders = await adminDb.collection('orders').where('payment.razorpayPaymentId', '==', paymentId).limit(2).get();
    if (orders.docs.length === 1) {
      const order = orders.docs[0];
      const data = order.data();
      orderReference = order.id;
      verifiedPaymentReference = paymentId;
      const refundId = typeof row.entityIds?.refundId === 'string' ? row.entityIds.refundId : null;
      if (refundId && data.payment?.razorpayRefundId === refundId) verifiedRefundReference = refundId;
      if (refundId && typeof data.payment?.activeRefundAttemptId === 'string') {
        const attempt = await order.ref.collection('refundAttempts').doc(data.payment.activeRefundAttemptId).get();
        if (attempt.exists && attempt.data()?.providerRefundId === refundId) verifiedRefundReference = refundId;
      }
    }
  }
  const key = doc.id;
  const reviewState = await adminDb.collection('webhookInboxReviewState').doc(key).get();
  const latestId = reviewState.data()?.latestActionId;
  const latest = typeof latestId === 'string'
    ? await adminDb.collection('webhookInboxReviewState').doc(key).collection('actions').doc(latestId).get()
    : null;
  const leaseUntil = iso(row.leaseUntil);
  const leaseExpired = row.state === 'processing' && leaseUntil !== null && Date.parse(leaseUntil) <= Date.now();
  const schemaVersion = Number.isSafeInteger(row.schemaVersion) ? row.schemaVersion as number : 1;
  return {
    eventKey: key,
    eventId: typeof row.eventId === 'string' ? row.eventId : null,
    eventType: typeof row.eventType === 'string' ? row.eventType : 'legacy_unknown',
    schemaVersion,
    receivedAt: iso(row.receivedAt),
    state: typeof row.state === 'string' ? row.state : 'legacy_unknown',
    attemptCount: Number.isSafeInteger(row.attempts) ? row.attempts as number : 0,
    generation: Number.isSafeInteger(row.generation) ? row.generation as number : 0,
    leaseUntil,
    leaseExpired,
    orderReference,
    paymentReference: mask(verifiedPaymentReference),
    refundReference: mask(verifiedRefundReference),
    safeErrorCode: typeof row.lastFailureCode === 'string' ? sanitizeWebhookErrorCode(row.lastFailureCode) : null,
    reconciliationStatus: typeof row.reconciliationEffect?.status === 'string' ? row.reconciliationEffect.status : null,
    reconciliationKind: typeof row.reconciliationEffect?.kind === 'string' ? row.reconciliationEffect.kind : null,
    outcomeClass: typeof row.reconciliationEffect?.outcomeClass === 'string' ? row.reconciliationEffect.outcomeClass : null,
    reconciledAt: iso(row.reconciliationEffect?.reconciledAt),
    integrityWarning: ['applied', 'duplicate'].includes(String(row.state)) && !row.reconciliationEffect
      ? 'Historical terminal outcome has no durable effect reconciliation marker; do not use it as financial posting evidence.' : null,
    legacyReason: schemaVersion === 1 ? 'Legacy receipt lacks the version 2 immutable evidence contract and is excluded from automatic processing.' : null,
    reviewVersion: Number.isSafeInteger(reviewState.data()?.version) ? reviewState.data()?.version as number : 0,
    latestReviewAction: typeof latest?.data()?.action === 'string' ? latest?.data()?.action as string : null,
    latestReviewReason: typeof latest?.data()?.reason === 'string' ? latest?.data()?.reason as string : null,
    latestReviewAt: iso(latest?.data()?.createdAt),
    latestReviewer: mask(latest?.data()?.adminUid),
  };
}

async function listInvocationHistory() {
  const rows = await adminDb.collection('webhookRecoveryInvocations').orderBy('startedAt', 'desc').limit(30).get();
  return Promise.all(rows.docs.map(async (doc) => {
    const [completion, receipts, results] = await Promise.all([
      doc.ref.collection('completions').doc('final').get(),
      doc.ref.collection('receipts').get(),
      doc.ref.collection('results').get(),
    ]);
    const start = doc.data();
    const end = completion.data();
    return {
      invocationId: doc.id,
      adminReference: mask(start.adminUid),
      startedAt: iso(start.startedAt),
      completedAt: iso(end?.completedAt),
      status: end?.status || 'incomplete',
      requestedLimit: Number.isSafeInteger(start.requestedLimit) ? start.requestedLimit : null,
      actualBatchCount: Number.isSafeInteger(end?.actualBatchCount) ? end?.actualBatchCount : receipts.size,
      resultCount: results.size,
      counts: end?.counts || null,
      safeErrorCode: typeof end?.safeErrorCode === 'string' ? end.safeErrorCode : null,
    };
  }));
}

export async function GET(request: NextRequest) {
  if (!await requireServerRole(request, ['admin'])) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  try {
    if (request.nextUrl.searchParams.get('view') === 'legacy') {
      const rawLimit = request.nextUrl.searchParams.get('limit') || '25';
      const limit = Number(rawLimit);
      const cursor = request.nextUrl.searchParams.get('cursor');
      if (!Number.isInteger(limit) || limit < 1 || limit > 50 ||
          (cursor !== null && (cursor.length < 1 || cursor.length > 1500 || cursor.includes('/')))) {
        return NextResponse.json({ error: 'Invalid legacy receipt page.' }, { status: 400 });
      }
      const page = await listLegacyReceipts(cursor, limit);
      return NextResponse.json(page, { headers: { 'Cache-Control': 'no-store' } });
    }
    const invocationId = request.nextUrl.searchParams.get('invocationId');
    if (invocationId !== null) {
      const rawLimit = request.nextUrl.searchParams.get('limit') || '25';
      const limit = Number(rawLimit);
      const cursor = request.nextUrl.searchParams.get('cursor');
      if (!/^[A-Za-z0-9_-]{16,80}$/.test(invocationId) || !Number.isInteger(limit) || limit < 1 || limit > 50 ||
          (cursor !== null && !/^[a-f0-9]{64}$/.test(cursor))) {
        return NextResponse.json({ error: 'Invalid recovery result page.' }, { status: 400 });
      }
      const invocation = await adminDb.collection('webhookRecoveryInvocations').doc(invocationId).get();
      if (!invocation.exists) return NextResponse.json({ error: 'Recovery invocation not found.' }, { status: 404 });
      let query = invocation.ref.collection('results').orderBy('eventKey').limit(limit + 1);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      const hasMore = page.docs.length > limit;
      const selected = page.docs.slice(0, limit);
      const results = selected.map((doc) => {
        const row = doc.data();
        return {
          eventKey: doc.id,
          eventId: typeof row.eventId === 'string' ? row.eventId : null,
          previousState: typeof row.previousState === 'string' ? row.previousState : null,
          resultingOutcome: typeof row.resultingOutcome === 'string' ? row.resultingOutcome : 'unknown',
          category: ['completed', 'skipped', 'busy', 'waiting', 'conflicting', 'failed'].includes(String(row.category)) ? row.category : 'unknown',
          outcomeClass: [
            'domain_effect_applied', 'duplicate_domain_effect_verified', 'non_financial', 'unresolved',
            'financial_effect_applied', 'duplicate_verified',
          ].includes(String(row.outcomeClass)) ? row.outcomeClass : 'unresolved',
          errorCode: typeof row.errorCode === 'string' ? sanitizeWebhookErrorCode(row.errorCode) : null,
          completedAt: iso(row.completedAt),
        };
      });
      return NextResponse.json({
        invocationId,
        results,
        nextCursor: hasMore ? selected.at(-1)?.id || null : null,
        hasMore,
      }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const snapshot = await adminDb.collection('razorpayWebhookEvents').limit(250).get();
    const filteredRows = snapshot.docs.map((doc) => ({ doc, data: doc.data() })).filter(({ data }) => {
      const version = Number.isSafeInteger(data.schemaVersion) ? data.schemaVersion : null;
      if (version !== 2) return false;
      const lease = iso(data.leaseUntil);
      return ['waiting_for_mapping', 'conflicting', 'retryable_failure', 'manual_review'].includes(String(data.state)) ||
        ['applied', 'duplicate'].includes(String(data.state)) && !data.reconciliationEffect ||
        data.state === 'processing' && lease !== null && Date.parse(lease) <= Date.now();
    });
    const eventsMayBeTruncated = snapshot.size === 250 || filteredRows.length > 100;
    const rows = filteredRows.slice(0, 100);
    const [events, invocations] = await Promise.all([
      Promise.all(rows.map(({ doc }) => projectInboxRow(doc))),
      listInvocationHistory(),
    ]);
    return NextResponse.json({
      events, invocations,
      eventsMayBeTruncated,
      invocationsMayBeTruncated: invocations.length === 30,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Webhook inbox review data could not be loaded.' }, { status: 503 });
  }
}

export async function POST(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin || request.headers.get('origin') !== request.nextUrl.origin) {
    return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  }
  const body = await request.json().catch(() => null) as {
    eventKey?: unknown; expectedState?: unknown; expectedSchemaVersion?: unknown; expectedVersion?: unknown;
    action?: unknown; reason?: unknown;
  } | null;
  if (typeof body?.eventKey !== 'string' || typeof body.expectedState !== 'string' ||
      (body.expectedSchemaVersion !== undefined && body.expectedSchemaVersion !== 1 && body.expectedSchemaVersion !== 2) ||
      !Number.isSafeInteger(body.expectedVersion) ||
      !['reviewed_unresolved', 'escalated', 'evidence_requested'].includes(String(body.action)) || typeof body.reason !== 'string') {
    return NextResponse.json({ error: 'A current event state, review version, action and reason are required.' }, { status: 400 });
  }
  try {
    const result = await recordWebhookInboxReview({
      eventKey: body.eventKey,
      expectedState: body.expectedState,
      expectedSchemaVersion: body.expectedSchemaVersion as number | undefined,
      expectedVersion: body.expectedVersion as number,
      adminUid: admin.uid,
      action: body.action as InboxReviewAction,
      reason: body.reason,
    });
    if (result.kind === 'not_found') return NextResponse.json({ error: 'Inbox item not found.' }, { status: 404 });
    if (result.kind === 'version_conflict' || result.kind === 'state_conflict') return NextResponse.json({ error: 'Inbox item changed. Refresh before recording a review.' }, { status: 409 });
    if (result.kind !== 'recorded') return NextResponse.json({ error: 'Review action is invalid.' }, { status: 400 });
    return NextResponse.json({ success: true, version: result.version }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Review action could not be recorded.' }, { status: 503 });
  }
}
