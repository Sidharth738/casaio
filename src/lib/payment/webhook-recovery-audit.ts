import 'server-only';
import type { Firestore } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { sanitizeWebhookErrorCode } from '@/lib/payment/razorpay-webhook-inbox';

type AuditDb = Pick<Firestore, 'collection' | 'runTransaction'>;
export type WebhookRecoveryCategory = 'completed' | 'skipped' | 'busy' | 'waiting' | 'conflicting' | 'failed';

function invocationRef(db: AuditDb, id: string) {
  return db.collection('webhookRecoveryInvocations').doc(id);
}

export async function beginWebhookRecoveryInvocation(
  id: string,
  adminUid: string,
  requestedLimit: number,
  mode: 'test' | 'live' | 'unknown',
  db: AuditDb = adminDb,
) {
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(id) || !adminUid || !Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 20) {
    return { kind: 'invalid' as const };
  }
  const ref = invocationRef(db, id);
  await db.runTransaction(async (tx) => {
    const existing = await tx.get(ref);
    if (existing.exists) throw new Error('invocation_id_collision');
    tx.create(ref, {
      schemaVersion: 1,
      invocationId: id,
      adminUid,
      startedAt: new Date(),
      requestedLimit,
      mode,
      status: 'started',
    });
  });
  return { kind: 'started' as const };
}

export async function recordWebhookRecoveryConsidered(
  id: string,
  eventKey: string,
  eventId: string,
  previousState: string,
  db: AuditDb = adminDb,
) {
  const ref = invocationRef(db, id).collection('receipts').doc(eventKey);
  await db.runTransaction(async (tx) => {
    const [invocation, receipt] = await Promise.all([tx.get(invocationRef(db, id)), tx.get(ref)]);
    if (!invocation.exists || invocation.data()?.status !== 'started') throw new Error('invocation_not_open');
    if (receipt.exists) return;
    tx.create(ref, { eventKey, eventId, previousState, consideredAt: new Date(), status: 'considered' });
  });
}

export async function recordWebhookRecoveryResult(
  id: string,
  eventKey: string,
  result: { eventId?: string; previousState?: string; resultingOutcome: string; category: WebhookRecoveryCategory; outcomeClass?: string; errorCode?: string },
  db: AuditDb = adminDb,
) {
  const ref = invocationRef(db, id).collection('results').doc(eventKey);
  await db.runTransaction(async (tx) => {
    const [invocation, prior] = await Promise.all([tx.get(invocationRef(db, id)), tx.get(ref)]);
    if (!invocation.exists || invocation.data()?.status !== 'started') throw new Error('invocation_not_open');
    if (prior.exists) return;
    tx.create(ref, {
      eventKey,
      ...(result.eventId ? { eventId: result.eventId } : {}),
      ...(result.previousState ? { previousState: result.previousState } : {}),
      resultingOutcome: result.resultingOutcome,
      category: result.category,
      outcomeClass: [
        'domain_effect_applied', 'duplicate_domain_effect_verified', 'non_financial', 'unresolved',
        // Read old invocation results without rewriting their audit history.
        'financial_effect_applied', 'duplicate_verified',
      ].includes(String(result.outcomeClass))
        ? result.outcomeClass : 'unresolved',
      errorCode: result.errorCode ? sanitizeWebhookErrorCode(result.errorCode) : null,
      completedAt: new Date(),
    });
  });
}

export async function completeWebhookRecoveryInvocation(
  id: string,
  data: { status: 'completed' | 'interrupted'; mode?: 'test' | 'live' | 'unknown'; actualBatchCount: number | null; counts: Record<string, number>; safeErrorCode?: string },
  db: AuditDb = adminDb,
) {
  const ref = invocationRef(db, id).collection('completions').doc('final');
  await db.runTransaction(async (tx) => {
    const [invocation, prior] = await Promise.all([tx.get(invocationRef(db, id)), tx.get(ref)]);
    if (!invocation.exists) throw new Error('invocation_not_found');
    if (prior.exists) return;
    tx.create(ref, {
      invocationId: id,
      status: data.status,
      ...(data.mode ? { mode: data.mode } : {}),
      actualBatchCount: data.actualBatchCount,
      counts: data.counts,
      safeErrorCode: data.safeErrorCode ? sanitizeWebhookErrorCode(data.safeErrorCode) : null,
      completedAt: new Date(),
    });
  });
}

export async function summarizeWebhookRecoveryResults(id: string, db: AuditDb = adminDb) {
  const rows = await invocationRef(db, id).collection('results').limit(20).get();
  const counts: Record<WebhookRecoveryCategory, number> = {
    completed: 0, skipped: 0, busy: 0, waiting: 0, conflicting: 0, failed: 0,
  };
  const categories = new Set<WebhookRecoveryCategory>(['completed', 'skipped', 'busy', 'waiting', 'conflicting', 'failed']);
  for (const row of rows.docs) {
    const category: unknown = row.data()?.category;
    if (typeof category === 'string' && categories.has(category as WebhookRecoveryCategory)) counts[category as WebhookRecoveryCategory]++;
  }
  return { persistedResults: rows.size, counts };
}

export function recoveryInvocationCollection(db: AuditDb = adminDb) {
  return db.collection('webhookRecoveryInvocations');
}
