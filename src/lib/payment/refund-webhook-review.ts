import 'server-only';
import { FieldValue } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';

type ReviewDatabase = Pick<Firestore, 'collection' | 'runTransaction'>;

export function refundWebhookReviewRefs(db: ReviewDatabase, eventId: string) {
  return {
    event: db.collection('refundWebhookReview').doc(eventId),
    state: db.collection('refundWebhookReviewState').doc(eventId),
    action: db.collection('refundWebhookReviewActions').doc(`${eventId}_v1`),
  };
}

/** Records a review note without modifying source webhook evidence or financial state. */
export async function recordLegacyRefundReview(
  eventId: string,
  expectedVersion: number,
  actorUid: string,
  note: string,
  db: ReviewDatabase = adminDb,
) {
  if (!/^[a-f0-9]{64}$/.test(eventId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
      !actorUid || note.trim().length < 10 || note.trim().length > 2000) return { kind: 'invalid' as const };
  const refs = refundWebhookReviewRefs(db, eventId);
  return db.runTransaction(async (tx) => {
    const [event, state] = await Promise.all([tx.get(refs.event), tx.get(refs.state)]);
    if (!event.exists) return { kind: 'not_found' as const };
    const version = Number.isSafeInteger(state.data()?.version) ? state.data()!.version as number : 0;
    if (version !== expectedVersion) return { kind: 'conflict' as const, version };
    const actionRef = db.collection('refundWebhookReviewActions').doc(`${eventId}_v${version + 1}`);
    const action = await tx.get(actionRef);
    if (action.exists) return { kind: 'duplicate' as const, version };
    tx.create(actionRef, {
      eventId,
      version: version + 1,
      actorUid,
      note: note.trim(),
      outcome: 'reviewed_unresolved',
      createdAt: FieldValue.serverTimestamp(),
    });
    tx.set(refs.state, {
      version: version + 1,
      latestActionId: actionRef.id,
      reviewed: true,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { kind: 'recorded' as const, version: version + 1 };
  });
}
