import 'server-only';

import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { getRazorpayWebhookEventKey, getRazorpayWebhookInboxRef } from '@/lib/payment/razorpay-webhook-inbox';
import { isRefundAttempt } from '@/lib/payment/refund-attempts';

type ManualRefundDb = Pick<Firestore, 'collection' | 'runTransaction'>;
type ManualRefundOrder = {
  customerId?: unknown;
  payment?: {
    method?: unknown;
    status?: unknown;
    razorpayPaymentId?: unknown;
    activeRefundAttemptId?: unknown;
    reconciliationRequired?: unknown;
  };
  cancellationStatus?: unknown;
};
type ManualRefundCase = {
  orderId?: unknown;
  attemptId?: unknown;
  paymentId?: unknown;
  amountPaise?: unknown;
  currency?: unknown;
  state?: string;
  reconciliationRequired?: boolean;
  manuallyRecordedProviderRefundId?: string;
};
export type ManualRefundAction = 'approve' | 'submission_recorded' | 'verify_processed';

export type ManualRefundInput = {
  orderId: string;
  attemptId: string;
  action: ManualRefundAction;
  actionId: string;
  reason: string;
  evidenceReference: string;
  providerRefundId?: string;
  webhookEventId?: string;
};

const ID = /^[A-Za-z0-9_-]{1,150}$/;
const EVENT_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const PROVIDER_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ACTION_ID = /^[A-Za-z0-9_-]{16,100}$/;

function sha256(value: string) { return createHash('sha256').update(value).digest('hex'); }

export function manualRefundCaseId(orderId: string, attemptId: string) {
  return sha256(`manual-refund-case\0${orderId}\0${attemptId}`);
}

export function isManualRefundInput(value: unknown): value is ManualRefundInput {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  if (!ID.test(String(item.orderId || '')) || !ID.test(String(item.attemptId || '')) ||
      !ACTION_ID.test(String(item.actionId || '')) ||
      !['approve', 'submission_recorded', 'verify_processed'].includes(String(item.action)) ||
      typeof item.reason !== 'string' || item.reason.trim().length < 10 || item.reason.trim().length > 1000 ||
      typeof item.evidenceReference !== 'string' || item.evidenceReference.trim().length < 3 || item.evidenceReference.trim().length > 300) return false;
  if (item.action === 'submission_recorded' && item.providerRefundId !== undefined &&
      (typeof item.providerRefundId !== 'string' || !PROVIDER_ID.test(item.providerRefundId))) return false;
  if (item.action === 'verify_processed' &&
      (typeof item.webhookEventId !== 'string' || !EVENT_ID.test(item.webhookEventId))) return false;
  return true;
}

function asIso(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function') {
    const date = (value.toDate as () => Date)();
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return typeof value === 'string' ? value : null;
}

export function toCustomerManualRefundStatus(value: Record<string, unknown>) {
  const status = value.state;
  if (!['approval_recorded', 'manual_submission_recorded', 'provider_processed_verified', 'reconciliation_required'].includes(String(status))) return null;
  return {
    status,
    amountPaise: Number.isSafeInteger(value.amountPaise) && Number(value.amountPaise) > 0 ? value.amountPaise : null,
    currency: value.currency === 'INR' ? 'INR' : null,
    updatedAt: asIso(value.updatedAt),
    reconciliationRequired: value.reconciliationRequired === true,
  };
}

function eventRecordRef(db: ManualRefundDb, caseId: string, eventId: string) {
  return db.collection('manualRefundCases').doc(caseId).collection('events').doc(eventId);
}

function validSignedProcessedReceipt(
  event: Record<string, unknown> | undefined,
  evidence: Record<string, unknown> | undefined,
  mode: 'test' | 'live',
  eventId: string,
  eventKey: string,
) {
  if (!event || !evidence || event.schemaVersion !== 2 || evidence.schemaVersion !== 2 ||
      event.provider !== 'razorpay' || event.mode !== mode || evidence.mode !== mode ||
      event.eventId !== eventId || evidence.eventId !== eventId || event.eventType !== 'refund.processed' ||
      evidence.eventType !== 'refund.processed' || event.payloadHash !== evidence.payloadHash ||
      typeof event.payloadHash !== 'string' || !/^[a-f0-9]{64}$/.test(event.payloadHash) ||
      getRazorpayWebhookEventKey(mode, eventId) !== eventKey) return null;
  const entityIds = event.entityIds as Record<string, unknown> | undefined;
  const persistedEntityIds = evidence.entityIds as Record<string, unknown> | undefined;
  const parentPayload = event.normalizedPayload as Record<string, unknown> | undefined;
  const receiptPayload = evidence.normalizedPayload as Record<string, unknown> | undefined;
  const refund = parentPayload?.refund as Record<string, unknown> | undefined;
  const receiptRefund = receiptPayload?.refund as Record<string, unknown> | undefined;
  if (!entityIds || !persistedEntityIds || !refund || !receiptRefund ||
      entityIds.refundId !== refund.id || entityIds.paymentId !== refund.payment_id ||
      persistedEntityIds.refundId !== entityIds.refundId || persistedEntityIds.paymentId !== entityIds.paymentId ||
      JSON.stringify(refund) !== JSON.stringify(receiptRefund) || refund.status !== 'processed' ||
      typeof refund.id !== 'string' || !PROVIDER_ID.test(refund.id) ||
      typeof refund.payment_id !== 'string' || !PROVIDER_ID.test(refund.payment_id) ||
      !Number.isSafeInteger(refund.amount) || Number(refund.amount) <= 0 || refund.currency !== 'INR') return null;
  return {
    refundId: refund.id,
    paymentId: refund.payment_id,
    amountPaise: refund.amount as number,
    receiptHash: typeof refund.receiptHash === 'string' ? refund.receiptHash : null,
    orderNoteHash: typeof refund.orderNoteHash === 'string' ? refund.orderNoteHash : null,
  };
}

/** Records owner-authorized manual actions. It never submits a provider request or posts financial totals. */
export async function recordManualRefundAction(
  input: ManualRefundInput,
  actorUid: string,
  configuredFinanceApproverUid: string | undefined,
  db: ManualRefundDb = adminDb,
) {
  if (!isManualRefundInput(input) || !actorUid || !configuredFinanceApproverUid || actorUid !== configuredFinanceApproverUid) {
    return { kind: 'unauthorized' as const };
  }
  const { orderId, attemptId, action, actionId } = input;
  const caseId = manualRefundCaseId(orderId, attemptId);
  const orderRef = db.collection('orders').doc(orderId);
  const attemptRef = orderRef.collection('refundAttempts').doc(attemptId);
  const caseRef = db.collection('manualRefundCases').doc(caseId);
  const auditId = sha256(`manual-refund-action\0${actionId}`);
  const auditRef = eventRecordRef(db, caseId, auditId);
  const normalizedReason = input.reason.trim();
  const evidenceReference = input.evidenceReference.trim();
  const fingerprint = sha256(JSON.stringify({
    orderId, attemptId, action, reason: normalizedReason, evidenceReference,
    providerRefundId: input.providerRefundId || null, webhookEventId: input.webhookEventId || null,
  }));

  return db.runTransaction(async (tx) => {
    const [orderSnap, attemptSnap, caseSnap, auditSnap] = await Promise.all([
      tx.get(orderRef), tx.get(attemptRef), tx.get(caseRef), tx.get(auditRef),
    ]);
    if (!orderSnap.exists || !attemptSnap.exists) return { kind: 'not_found' as const };
    const order = orderSnap.data() as ManualRefundOrder | undefined;
    const attempt = attemptSnap.data();
    if (!order || !isRefundAttempt(attempt) || attempt.id !== attemptId || attempt.orderId !== orderId ||
        attempt.customerId !== order.customerId || order.payment?.method !== 'razorpay' ||
        order.payment?.razorpayPaymentId !== attempt.paymentId || order.payment?.activeRefundAttemptId !== attemptId ||
        attempt.currency !== 'INR' || !Number.isSafeInteger(attempt.amount) || attempt.amount <= 0 ||
        attempt.requestBodyJson !== JSON.stringify(attempt.requestBody)) return { kind: 'scope_mismatch' as const };
    if (auditSnap.exists) {
      return auditSnap.data()?.fingerprint === fingerprint
        ? { kind: 'duplicate' as const, caseId, state: caseSnap.data()?.state }
        : { kind: 'idempotency_conflict' as const };
    }

    const current = caseSnap.data() as ManualRefundCase | undefined;
    if (current && (current.orderId !== orderId || current.attemptId !== attemptId ||
        current.paymentId !== attempt.paymentId || current.amountPaise !== attempt.amount || current.currency !== 'INR')) {
      return { kind: 'scope_mismatch' as const };
    }
    if (current?.reconciliationRequired === true && action !== 'verify_processed') return { kind: 'frozen' as const };
    if (action === 'approve') {
      if (current || !['not_submitted', 'failed'].includes(attempt.state) ||
          !['captured', 'refund_failed'].includes(String(order.payment?.status)) ||
          order.payment?.reconciliationRequired === true || order.cancellationStatus !== 'processing' && order.cancellationStatus !== 'failed') {
        return { kind: 'not_eligible' as const };
      }
      tx.create(caseRef, {
        schemaVersion: 1, orderId, attemptId, paymentId: attempt.paymentId,
        amountPaise: attempt.amount, currency: 'INR', state: 'approval_recorded',
        reconciliationRequired: false, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      });
    } else if (action === 'submission_recorded') {
      const attachingMissingId = current?.state === 'manual_submission_recorded' &&
        !current.manuallyRecordedProviderRefundId && Boolean(input.providerRefundId);
      const checkingRecordedId = current?.state === 'manual_submission_recorded' &&
        Boolean(current.manuallyRecordedProviderRefundId && input.providerRefundId);
      if (!current || (current.state !== 'approval_recorded' && !attachingMissingId && !checkingRecordedId) ||
          !['not_submitted', 'failed'].includes(attempt.state) ||
          order.payment?.reconciliationRequired === true ||
          !['captured', 'refund_failed'].includes(String(order.payment?.status))) return { kind: 'not_eligible' as const };
      if (current.manuallyRecordedProviderRefundId && input.providerRefundId &&
          current.manuallyRecordedProviderRefundId !== input.providerRefundId) {
        tx.create(auditRef, {
          schemaVersion: 1, action, actorUid, reason: normalizedReason, evidenceReference,
          outcome: 'manual_provider_refund_id_conflict', fingerprint,
          providerRefundId: input.providerRefundId, createdAt: FieldValue.serverTimestamp(),
        });
        tx.update(caseRef, { reconciliationRequired: true, updatedAt: FieldValue.serverTimestamp() });
        return { kind: 'evidence_conflict' as const, caseId };
      }
      tx.update(caseRef, {
        state: 'manual_submission_recorded',
        ...(input.providerRefundId ? { manuallyRecordedProviderRefundId: input.providerRefundId } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else {
      if (!current || typeof current.state !== 'string' ||
          !['manual_submission_recorded', 'provider_processed_verified', 'reconciliation_required'].includes(current.state) ||
          !current.manuallyRecordedProviderRefundId) {
        return { kind: 'not_eligible' as const };
      }
      const paymentOrders = await tx.get(db.collection('orders')
        .where('payment.razorpayPaymentId', '==', attempt.paymentId).limit(2));
      if (!Array.isArray(paymentOrders.docs) || paymentOrders.docs.length !== 1 || paymentOrders.docs[0].id !== orderId) {
        tx.create(auditRef, {
          schemaVersion: 1, action, actorUid, reason: normalizedReason, evidenceReference,
          outcome: 'ambiguous_payment_order_mapping', fingerprint,
          webhookEventId: input.webhookEventId, createdAt: FieldValue.serverTimestamp(),
        });
        tx.update(caseRef, {
          ...(current.state === 'provider_processed_verified' ? {} : { state: 'reconciliation_required' }),
          reconciliationRequired: true, updatedAt: FieldValue.serverTimestamp(),
        });
        return { kind: 'evidence_conflict' as const, caseId };
      }
      const candidates = (['test', 'live'] as const).map((mode) => ({
        mode,
        eventKey: getRazorpayWebhookEventKey(mode, input.webhookEventId!),
      }));
      const candidateRefs = candidates.map(({ eventKey }) => getRazorpayWebhookInboxRef(db as never, eventKey));
      const candidateSnaps = await Promise.all(candidateRefs.map((ref) => tx.get(ref)));
      const found = candidateSnaps.flatMap((snapshot, index) => snapshot.exists
        ? [{ ...candidates[index], event: snapshot.data() as Record<string, unknown> }]
        : []);
      const receiptRefs = found.map(({ eventKey }) => getRazorpayWebhookInboxRef(db as never, eventKey).collection('evidence').doc('receipt'));
      const receiptSnaps = await Promise.all(receiptRefs.map((ref) => tx.get(ref)));
      const verified = found.flatMap((item, index) => {
        const providerEvidence = validSignedProcessedReceipt(
          item.event, receiptSnaps[index].data(), item.mode, input.webhookEventId!, item.eventKey,
        );
        return providerEvidence ? [{ ...item, providerEvidence }] : [];
      });
      const exact = verified.filter((item) => item.providerEvidence.paymentId === attempt.paymentId &&
        item.providerEvidence.amountPaise === attempt.amount &&
        item.providerEvidence.refundId === current.manuallyRecordedProviderRefundId &&
        (!item.providerEvidence.receiptHash || item.providerEvidence.receiptHash === sha256(attempt.requestBody.receipt)) &&
        (!item.providerEvidence.orderNoteHash || item.providerEvidence.orderNoteHash === sha256(orderId)));
      if (found.length !== 1 || verified.length !== 1 || exact.length !== 1) {
        tx.create(auditRef, {
          schemaVersion: 1, action, actorUid, reason: normalizedReason, evidenceReference,
          outcome: 'conflicting_or_unverified_provider_evidence', fingerprint,
          webhookEventId: input.webhookEventId, createdAt: FieldValue.serverTimestamp(),
        });
        tx.update(caseRef, {
          ...(current.state === 'provider_processed_verified' ? {} : { state: 'reconciliation_required' }),
          reconciliationRequired: true, updatedAt: FieldValue.serverTimestamp(),
        });
        return { kind: 'evidence_conflict' as const, caseId };
      }
      const { mode, eventKey, providerEvidence } = exact[0];
      const factId = sha256(`manual-refund-provider-fact\0${mode}\0${attempt.paymentId}\0${providerEvidence.refundId}`);
      const observationId = sha256(`manual-refund-observation\0${eventKey}`);
      const factRef = db.collection('manualRefundProviderFacts').doc(factId);
      const observationRef = db.collection('manualRefundCases').doc(caseId).collection('observations').doc(observationId);
      const [factSnap, observationSnap] = await Promise.all([tx.get(factRef), tx.get(observationRef)]);
      if (observationSnap.exists) {
        tx.create(auditRef, {
          schemaVersion: 1, action, actorUid, reason: normalizedReason, evidenceReference,
          outcome: 'duplicate_provider_event', fingerprint, webhookEventId: input.webhookEventId,
          createdAt: FieldValue.serverTimestamp(),
        });
        return { kind: 'duplicate_provider_evidence' as const, caseId };
      }
      const fact = factSnap.data() as Record<string, unknown> | undefined;
      const factConflict = factSnap.exists && (fact?.provider !== 'razorpay' || fact?.mode !== mode ||
        fact?.paymentId !== attempt.paymentId || fact?.refundId !== providerEvidence.refundId ||
        fact?.orderId !== orderId || fact?.amountPaise !== attempt.amount || fact?.currency !== 'INR');
      tx.create(observationRef, {
        schemaVersion: 1, provider: 'razorpay', mode, eventKey, eventId: input.webhookEventId,
        eventType: 'refund.processed', paymentId: providerEvidence.paymentId,
        refundId: providerEvidence.refundId, amountPaise: providerEvidence.amountPaise, currency: 'INR',
        outcome: factConflict ? 'conflicting_evidence' : factSnap.exists ? 'duplicate_provider_fact' : 'verified_provider_fact',
        evidenceReference, createdAt: FieldValue.serverTimestamp(),
      });
      if (factConflict) {
        tx.create(auditRef, {
          schemaVersion: 1, action, actorUid, reason: normalizedReason, evidenceReference,
          outcome: 'conflicting_provider_refund_fact', fingerprint, webhookEventId: input.webhookEventId,
          createdAt: FieldValue.serverTimestamp(),
        });
        tx.update(caseRef, {
          ...(current.state === 'provider_processed_verified' ? {} : { state: 'reconciliation_required' }),
          reconciliationRequired: true, updatedAt: FieldValue.serverTimestamp(),
        });
        return { kind: 'evidence_conflict' as const, caseId };
      }
      if (!factSnap.exists) {
        tx.create(factRef, {
          schemaVersion: 1, provider: 'razorpay', mode,
          paymentId: attempt.paymentId, orderId, refundId: providerEvidence.refundId,
          amountPaise: attempt.amount, currency: 'INR', firstEventKey: eventKey,
          firstEventId: input.webhookEventId, evidenceReference,
          recordedAt: FieldValue.serverTimestamp(),
          recordPurpose: 'provider_evidence_only_no_financial_posting',
        });
      }
      tx.update(caseRef, {
        state: 'provider_processed_verified',
        providerRefundId: providerEvidence.refundId,
        verifiedProviderFactId: factId,
        financialPosting: 'not_posted_shared_ledger_not_integrated',
        reconciliationRequired: current.reconciliationRequired === true,
        updatedAt: FieldValue.serverTimestamp(),
      });
      tx.create(auditRef, {
        schemaVersion: 1, action, actorUid, reason: normalizedReason, evidenceReference,
        outcome: factSnap.exists ? 'duplicate_provider_fact_verified' : 'provider_processed_verified',
        fingerprint, webhookEventId: input.webhookEventId, providerFactId: factId,
        createdAt: FieldValue.serverTimestamp(),
      });
      return { kind: factSnap.exists ? 'duplicate_provider_evidence' as const : 'provider_processed_verified' as const, caseId };
    }

    tx.create(auditRef, {
      schemaVersion: 1, action, actorUid, reason: normalizedReason, evidenceReference,
      fingerprint,
      ...(input.providerRefundId ? { providerRefundId: input.providerRefundId } : {}),
      outcome: action === 'approve' ? 'approval_recorded' : 'manual_submission_recorded',
      createdAt: FieldValue.serverTimestamp(),
    });
    return { kind: action === 'approve' ? 'approval_recorded' as const : 'manual_submission_recorded' as const, caseId };
  });
}

export function financeApproverMatches(actorUid: string, configuredUid = process.env.CASAIO_FINANCE_APPROVER_UID) {
  return Boolean(actorUid && configuredUid && actorUid === configuredUid);
}
