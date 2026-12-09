import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { getRazorpayWebhookConfiguration } from '@/lib/payment/razorpay-config';
import { recoverWebhookBatch, WebhookRecoveryBatchInterrupted } from '@/lib/payment/razorpay-webhook-processing';
import { beginWebhookRecoveryInvocation, completeWebhookRecoveryInvocation, summarizeWebhookRecoveryResults } from '@/lib/payment/webhook-recovery-audit';

export async function POST(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (request.headers.get('origin') !== request.nextUrl.origin || !admin) {
    return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  }
  const body = typeof request.json === 'function'
    ? await request.json().catch(() => null) as { limit?: unknown } | null
    : null;
  const limit = body?.limit === undefined ? 20 : body.limit;
  if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 20) {
    return NextResponse.json({ error: 'Batch limit must be between 1 and 20.' }, { status: 400 });
  }
  const invocationId = randomUUID();
  let mode: 'test' | 'live' | 'unknown' = 'unknown';
  try {
    mode = getRazorpayWebhookConfiguration().mode;
  } catch { /* Record an interrupted invocation even when configuration cannot be resolved. */ }
  try {
    await beginWebhookRecoveryInvocation(invocationId, admin.uid, Number(limit), mode);
  } catch { return NextResponse.json({ error: 'Recovery audit could not be started.' }, { status: 503 }); }
  if (mode === 'unknown') {
    try {
      await completeWebhookRecoveryInvocation(invocationId, {
        status: 'interrupted', mode, actualBatchCount: 0,
        counts: { completed: 0, skipped: 0, busy: 0, waiting: 0, conflicting: 0, failed: 0 },
        safeErrorCode: 'recovery_configuration_unavailable',
      });
    } catch { /* The immutable start record remains explicitly incomplete. */ }
    return NextResponse.json({ error: 'Recovery configuration is unavailable.', invocationId }, { status: 503 });
  }
  let summary: Awaited<ReturnType<typeof recoverWebhookBatch>> | null = null;
  try {
    const result = await recoverWebhookBatch(mode, Number(limit), invocationId);
    summary = result;
    const persisted = await summarizeWebhookRecoveryResults(invocationId);
    const completedResult = { ...result, counts: persisted.counts, persistedResults: persisted.persistedResults };
    await completeWebhookRecoveryInvocation(invocationId, {
      status: 'completed', mode, actualBatchCount: persisted.persistedResults, counts: persisted.counts,
    });
    return NextResponse.json({ invocationId, ...completedResult }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const partial = error instanceof WebhookRecoveryBatchInterrupted ? error : null;
    let persisted = null;
    try { persisted = await summarizeWebhookRecoveryResults(invocationId); } catch { /* Keep the last locally confirmed summary. */ }
    const counts = persisted?.counts ?? partial?.counts ?? summary?.counts ?? { completed: 0, skipped: 0, busy: 0, waiting: 0, conflicting: 0, failed: 0 };
    const persistedResults = persisted?.persistedResults ?? partial?.persistedResults ?? summary?.persistedResults ?? 0;
    try {
      await completeWebhookRecoveryInvocation(invocationId, {
        status: 'interrupted', mode, actualBatchCount: persistedResults,
        counts,
        safeErrorCode: 'recovery_interrupted',
      });
    } catch { /* The immutable start record remains an explicit incomplete invocation. */ }
    return NextResponse.json({
      error: 'Recovery interrupted; inspect the recorded per-receipt results before retrying.',
      invocationId,
      selected: partial?.selected ?? summary?.selected ?? null,
      persistedResults,
      counts: partial || summary ? counts : null,
    }, { status: 503 });
  }
}
