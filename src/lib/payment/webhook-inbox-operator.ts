import 'server-only';
import type { Firestore } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';

type OperatorDb = Pick<Firestore, 'collection' | 'runTransaction'>;
export type InboxReviewAction = 'reviewed_unresolved' | 'escalated' | 'evidence_requested';

const REVIEWABLE_STATES = new Set(['conflicting', 'manual_review', 'retryable_failure', 'waiting_for_mapping']);

export function webhookInboxOperatorRefs(db: OperatorDb, eventKey: string) {
  return {
    event: db.collection('razorpayWebhookEvents').doc(eventKey),
    state: db.collection('webhookInboxReviewState').doc(eventKey),
  };
}

/** Records an operator disposition separately; source receipt evidence and outcome are never changed. */
export async function recordWebhookInboxReview(
  input: { eventKey: string; expectedState: string; expectedSchemaVersion?: number; expectedVersion: number; adminUid: string; action: InboxReviewAction; reason: string },
  db: OperatorDb = adminDb,
) {
  const { eventKey, expectedState, expectedSchemaVersion, expectedVersion, adminUid, action, reason } = input;
  if (!/^[a-f0-9]{64}$/.test(eventKey) || (!REVIEWABLE_STATES.has(expectedState) && expectedSchemaVersion !== 1) ||
      !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || !adminUid ||
      !['reviewed_unresolved', 'escalated', 'evidence_requested'].includes(action) ||
      typeof reason !== 'string' || reason.trim().length < 10 || reason.trim().length > 2000) return { kind: 'invalid' as const };
  const refs = webhookInboxOperatorRefs(db, eventKey);
  return db.runTransaction(async (tx) => {
    const [event, state] = await Promise.all([tx.get(refs.event), tx.get(refs.state)]);
    if (!event.exists) return { kind: 'not_found' as const };
    const value = event.data() || {};
    if (value.state !== expectedState || (expectedSchemaVersion !== undefined && value.schemaVersion !== expectedSchemaVersion) ||
        (expectedSchemaVersion !== 1 && value.schemaVersion !== 2)) {
      return { kind: 'state_conflict' as const, state: String(value.state || 'unknown') };
    }
    const version = Number.isSafeInteger(state.data()?.version) ? Number(state.data()?.version) : 0;
    if (version !== expectedVersion) return { kind: 'version_conflict' as const, version };
    const nextVersion = version + 1;
    const actionRef = refs.state.collection('actions').doc(`v${nextVersion}`);
    const prior = await tx.get(actionRef);
    if (prior.exists) return { kind: 'version_conflict' as const, version };
    tx.create(actionRef, {
      eventKey,
      version: nextVersion,
      expectedState,
      action,
      adminUid,
      reason: reason.trim(),
      createdAt: new Date(),
      dispositionOnly: true,
    });
    tx.set(refs.state, {
      version: nextVersion,
      latestActionId: actionRef.id,
      updatedAt: new Date(),
    });
    return { kind: 'recorded' as const, version: nextVersion };
  });
}
