import 'server-only';

import { createHash } from 'node:crypto';
import type { Firestore, Transaction } from 'firebase-admin/firestore';

export const RAZORPAY_WEBHOOK_INBOX_LEASE_MS = 10 * 60 * 1000;
export const RAZORPAY_WEBHOOK_EFFECT_RECORD_PURPOSE = 'webhook_processing_coordination_only' as const;
export const RAZORPAY_WEBHOOK_EFFECT_LEDGER_AUTHORITY = 'none' as const;

export const MAX_WEBHOOK_ATTEMPTS = 12;
export function dueField(mode: 'test' | 'live') {
  return mode === 'live' ? 'liveRecoveryAt' : 'testRecoveryAt';
}

export type RazorpayWebhookInboxState =
  | 'pending'
  | 'processing'
  | 'applied'
  | 'duplicate'
  | 'conflicting'
  | 'waiting_for_mapping'
  | 'processed' // legacy receipt
  | 'ignored'
  | 'retryable_failure'
  | 'manual_review';

export type RazorpayWebhookInboxClaim = {
  eventKey: string;
  workerId: string;
  generation: number;
  leaseUntilMs: number;
};

export type RazorpayWebhookFinancialEvidence = {
  kind: 'payment_capture' | 'refund_processed';
  domainOrderId: string;
  providerPaymentId: string;
  providerOrderId: string | null;
  providerRefundId: string | null;
  amountPaise: number;
  currency: 'INR';
  verification: 'handler_transaction_applied' | 'handler_verified_duplicate';
};

export type RazorpayWebhookOutcomeClass =
  | 'domain_effect_applied'
  | 'duplicate_domain_effect_verified'
  | 'non_financial'
  | 'unresolved';

export type RazorpayWebhookReceiptVersionClass = 'v2' | 'v1' | 'missing' | 'malformed' | 'unsupported';

/** Exact numeric schema version 2 is the only version eligible for automatic processing. */
export function classifyRazorpayWebhookReceiptVersion(value: unknown): RazorpayWebhookReceiptVersionClass {
  if (value === 2) return 'v2';
  if (value === 1) return 'v1';
  if (value === undefined) return 'missing';
  if (value === null) return 'malformed';
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return 'malformed';
  return 'unsupported';
}

export function isV2RazorpayWebhookReceipt(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' &&
    classifyRazorpayWebhookReceiptVersion((value as Record<string, unknown>).schemaVersion) === 'v2');
}

export type RazorpayWebhookInboxDatabase = Pick<Firestore, 'collection' | 'runTransaction'>;

export type RazorpayWebhookEnvelope = {
  mode: 'test' | 'live';
  eventId: string;
  eventType: string;
  payloadHash: string;
  entityIds: {
    paymentId?: string;
    razorpayOrderId?: string;
    refundId?: string;
    disputeId?: string;
  };
  normalizedPayload: Record<string, unknown>;
  validationError?: string;
};

const SAFE_ERROR_CODES = new Set([
  'invalid_payload',
  'invalid_association',
  'opposite_terminal_refund_status',
  'invalid_event_type',
  'invalid_refund_payload',
  'invalid_payment_payload',
  'unsupported_payload_shape',
  'webhook_processing_failed',
  'recovery_interrupted',
  'recovery_configuration_unavailable',
  'effect_identity_conflict',
  'effect_generation_invalid',
  'embedded_effect_identity_conflict',
  'receipt_identity_mismatch',
  'financial_evidence_invalid',
  'retry_budget_exhausted',
]);

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function isValidRazorpayWebhookEventId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    /^[A-Za-z0-9._:-]+$/.test(value);
}

export function isValidRazorpayWebhookEventType(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100 &&
    /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(value);
}

export function getRazorpayWebhookEventKey(mode: 'test' | 'live', eventId: string) {
  return sha256(`${mode}\0razorpay\0${eventId}`);
}

export function getRazorpayWebhookInboxRef(db: RazorpayWebhookInboxDatabase, eventKey: string) {
  return db.collection('razorpayWebhookEvents').doc(eventKey);
}

export function getRazorpayWebhookEffectRef(db: RazorpayWebhookInboxDatabase, effectKey: string) {
  return db.collection('razorpayWebhookEffects').doc(effectKey);
}

function normalizedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(normalizedJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${normalizedJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function getExpectedEffect(event: Record<string, unknown>, eventKey: string) {
  const ids = (event.entityIds && typeof event.entityIds === 'object' ? event.entityIds : {}) as Record<string, unknown>;
  const eventType = typeof event.eventType === 'string' ? event.eventType : 'unknown';
  const effectKey = sha256(`razorpay-effect\0${eventKey}`);
  const kind = eventType === 'payment.captured' ? 'payment_capture'
    : eventType === 'payment.authorized' ? 'payment_authorization'
    : eventType === 'payment.failed' ? 'payment_failure'
    : eventType === 'refund.processed' ? 'refund_processed'
    : eventType === 'refund.failed' ? 'refund_failed'
    : 'informational';
  return {
    effectKey,
    provider: 'razorpay',
    eventKey,
    eventId: typeof event.eventId === 'string' ? event.eventId : '',
    mode: event.mode === 'live' ? 'live' : event.mode === 'test' ? 'test' : '',
    kind,
    eventType,
    providerPaymentId: typeof ids.paymentId === 'string' ? ids.paymentId : null,
    providerOrderId: typeof ids.razorpayOrderId === 'string' ? ids.razorpayOrderId : null,
    providerRefundId: typeof ids.refundId === 'string' ? ids.refundId : null,
  };
}

function markerMatchesExpected(marker: Record<string, unknown> | undefined, expected: ReturnType<typeof getExpectedEffect>, generation: number) {
  const ids = marker?.expected && typeof marker.expected === 'object'
    ? marker.expected as Record<string, unknown>
    : undefined;
  return Boolean(marker && ids &&
    marker.schemaVersion === 1 &&
    marker.provider === expected.provider &&
    marker.eventKey === expected.eventKey &&
    marker.eventId === expected.eventId &&
    marker.mode === expected.mode &&
    marker.eventType === expected.eventType &&
    marker.kind === expected.kind &&
    marker.idempotencyKey === expected.effectKey &&
    marker.generation === generation &&
    (marker.recordPurpose === undefined || marker.recordPurpose === RAZORPAY_WEBHOOK_EFFECT_RECORD_PURPOSE) &&
    (marker.ledgerPostingAuthority === undefined || marker.ledgerPostingAuthority === RAZORPAY_WEBHOOK_EFFECT_LEDGER_AUTHORITY) &&
    ids.paymentId === expected.providerPaymentId &&
    ids.razorpayOrderId === expected.providerOrderId &&
    ids.refundId === expected.providerRefundId);
}

function embeddedMatchesExpected(
  embedded: Record<string, unknown> | undefined,
  expected: ReturnType<typeof getExpectedEffect>,
  generation: number,
  statuses: readonly string[],
) {
  const ids = embedded?.expected && typeof embedded.expected === 'object'
    ? embedded.expected as Record<string, unknown>
    : undefined;
  return Boolean(embedded && ids && embedded.key === expected.effectKey &&
    embedded.eventKey === expected.eventKey && embedded.eventId === expected.eventId &&
    embedded.mode === expected.mode && embedded.eventType === expected.eventType &&
    embedded.kind === expected.kind && embedded.generation === generation &&
    (embedded.recordPurpose === undefined || embedded.recordPurpose === RAZORPAY_WEBHOOK_EFFECT_RECORD_PURPOSE) &&
    (embedded.ledgerPostingAuthority === undefined || embedded.ledgerPostingAuthority === RAZORPAY_WEBHOOK_EFFECT_LEDGER_AUTHORITY) &&
    statuses.includes(String(embedded.status)) && ids.paymentId === expected.providerPaymentId &&
    ids.razorpayOrderId === expected.providerOrderId && ids.refundId === expected.providerRefundId);
}

function receiptMatchesParent(event: Record<string, unknown>, receipt: Record<string, unknown>, eventKey: string) {
  const ids = event.entityIds && typeof event.entityIds === 'object' ? event.entityIds : {};
  const evidenceIds = receipt.entityIds && typeof receipt.entityIds === 'object' ? receipt.entityIds : {};
  return (event.mode === 'test' || event.mode === 'live') &&
    isValidRazorpayWebhookEventId(event.eventId) && isValidRazorpayWebhookEventType(event.eventType) &&
    receipt.schemaVersion === 2 && event.schemaVersion === 2 && event.provider === 'razorpay' &&
    (receipt.provider === undefined || receipt.provider === 'razorpay') &&
    typeof event.payloadHash === 'string' && /^[a-f0-9]{64}$/.test(event.payloadHash) &&
    receipt.payloadHash === event.payloadHash && receipt.eventId === event.eventId &&
    receipt.eventType === event.eventType &&
    (receipt.mode === undefined || receipt.mode === event.mode) &&
    getRazorpayWebhookEventKey(event.mode as 'test' | 'live', String(event.eventId || '')) === eventKey &&
    normalizedJson(ids) === normalizedJson(evidenceIds) &&
    normalizedJson(receipt.normalizedPayload) === normalizedJson(event.normalizedPayload);
}

function effectConflict(transaction: Pick<Transaction, 'update' | 'create'>, eventRef: ReturnType<typeof getRazorpayWebhookInboxRef>, event: Record<string, unknown>, eventKey: string, reasonCode: string, nowMs: number) {
  const generation = Number.isSafeInteger(event.generation) ? Number(event.generation) : 0;
  transaction.update(eventRef, {
    state: 'conflicting', reviewRequired: true, leaseOwner: null, leaseUntil: null,
    [dueField(event.mode as 'test' | 'live')]: null,
    lastFailureCode: sanitizeWebhookErrorCode(reasonCode), updatedAt: new Date(nowMs),
    reconciliationEffect: {
      ...(event.reconciliationEffect || {}),
      recordPurpose: RAZORPAY_WEBHOOK_EFFECT_RECORD_PURPOSE,
      ledgerPostingAuthority: RAZORPAY_WEBHOOK_EFFECT_LEDGER_AUTHORITY,
      status: 'unresolved', outcomeClass: 'unresolved', financialEvidence: null,
    },
  });
  transaction.create(eventRef.collection('history').doc(`effect_identity_conflict_${generation + 1}`), {
    action: 'conflicting', reasonCode, generation, at: new Date(nowMs),
  });
}

function validFinancialEvidence(
  evidence: RazorpayWebhookFinancialEvidence | undefined,
  expected: ReturnType<typeof getExpectedEffect>,
  state: 'applied' | 'duplicate',
  receipt: Record<string, unknown>,
) {
  const expectedKind = expected.eventType === 'payment.captured' ? 'payment_capture'
    : expected.eventType === 'refund.processed' ? 'refund_processed' : null;
  const normalized = receipt.normalizedPayload && typeof receipt.normalizedPayload === 'object'
    ? receipt.normalizedPayload as Record<string, unknown> : {};
  const entity = (expectedKind === 'payment_capture' ? normalized.payment : normalized.refund) as Record<string, unknown> | undefined;
  const expectedStatus = expectedKind === 'payment_capture' ? 'captured' : 'processed';
  return Boolean(evidence && expectedKind && evidence.kind === expectedKind &&
    evidence.domainOrderId.length > 0 && evidence.providerPaymentId === expected.providerPaymentId &&
    evidence.providerOrderId === expected.providerOrderId && evidence.providerRefundId === expected.providerRefundId &&
    Number.isSafeInteger(evidence.amountPaise) && evidence.amountPaise > 0 &&
    evidence.amountPaise === entity?.amount && evidence.currency === entity?.currency && evidence.currency === 'INR' &&
    entity?.status === expectedStatus &&
    (expectedKind === 'payment_capture' ? entity?.id === expected.providerPaymentId && entity?.order_id === expected.providerOrderId
      : entity?.id === expected.providerRefundId && entity?.payment_id === expected.providerPaymentId) &&
    evidence.verification === (state === 'applied' ? 'handler_transaction_applied' : 'handler_verified_duplicate'));
}

export function sanitizeWebhookErrorCode(value: unknown) {
  return typeof value === 'string' && SAFE_ERROR_CODES.has(value) ? value : 'webhook_processing_failed';
}

function timestampMillis(value: unknown): number | undefined {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (value && typeof value === 'object' && 'toMillis' in value && typeof value.toMillis === 'function') {
    const millis = (value.toMillis as () => number)();
    return Number.isFinite(millis) ? millis : undefined;
  }
  return undefined;
}

export function isCurrentRazorpayWebhookClaim(
  record: Record<string, unknown> | undefined,
  claim: RazorpayWebhookInboxClaim,
  nowMs = Date.now(),
) {
  return Boolean(record && record.state === 'processing' &&
    record.leaseOwner === claim.workerId && record.generation === claim.generation &&
    timestampMillis(record.leaseUntil) !== undefined && timestampMillis(record.leaseUntil)! > nowMs &&
    claim.leaseUntilMs > nowMs);
}

export async function isRazorpayWebhookClaimCurrentInTransaction(
  transaction: Pick<Transaction, 'get'>,
  db: RazorpayWebhookInboxDatabase,
  claim: RazorpayWebhookInboxClaim,
  nowMs = Date.now(),
) {
  const snapshot = await transaction.get(getRazorpayWebhookInboxRef(db, claim.eventKey));
  return snapshot.exists && isCurrentRazorpayWebhookClaim(snapshot.data(), claim, nowMs);
}

/** Store signed, normalized event evidence once. Conflicting reuse of an event ID is quarantined. */
export async function persistRazorpayWebhookInboxEvent(
  db: RazorpayWebhookInboxDatabase,
  envelope: RazorpayWebhookEnvelope,
  receivedAt = new Date(),
) {
  if (!isValidRazorpayWebhookEventId(envelope.eventId)) return { kind: 'invalid_event_id' as const };
  if (!/^[a-f0-9]{64}$/.test(envelope.payloadHash)) return { kind: 'invalid_payload_hash' as const };
  const eventKey = getRazorpayWebhookEventKey(envelope.mode, envelope.eventId);
  const eventRef = getRazorpayWebhookInboxRef(db, eventKey);
  const evidenceRef = eventRef.collection('evidence').doc('receipt');

  return db.runTransaction(async (transaction) => {
    const eventSnapshot = await transaction.get(eventRef);
    if (eventSnapshot.exists) {
      const existing = eventSnapshot.data();
      if (existing?.payloadHash === envelope.payloadHash) {
        return { kind: 'duplicate' as const, eventKey, state: existing.state as RazorpayWebhookInboxState };
      }
      const conflictKey = sha256(`${eventKey}\0${envelope.payloadHash}`);
      const conflictRef = db.collection('razorpayWebhookEventConflicts').doc(conflictKey);
      const conflictSnapshot = await transaction.get(conflictRef);
      if (!conflictSnapshot.exists) {
        transaction.create(conflictRef, {
          eventKey,
          eventId: envelope.eventId,
          priorState: existing?.state ?? null,
          priorGeneration: existing?.generation ?? null,
          originalPayloadHash: typeof existing?.payloadHash === 'string' ? existing.payloadHash : null,
          conflictingPayloadHash: envelope.payloadHash,
          eventType: envelope.eventType,
          receivedAt,
          reasonCode: 'event_id_payload_conflict',
        });
      }
      // Preserve historical/unversioned source receipts byte-for-byte. Record
      // conflicting reuse in the separate conflict collection only.
      if (!isV2RazorpayWebhookReceipt(existing)) return { kind: 'conflict' as const, eventKey };
      transaction.update(eventRef, {
        state: 'conflicting', reviewRequired: true, leaseOwner: null, leaseUntil: null,
        [dueField(envelope.mode)]: null, lastFailureCode: 'event_id_payload_conflict', updatedAt: receivedAt,
      });
      return { kind: 'conflict' as const, eventKey };
    }

    const initialState: RazorpayWebhookInboxState = envelope.validationError === 'invalid_association'
      ? 'conflicting' : envelope.validationError ? 'manual_review' : 'pending';
    transaction.create(eventRef, {
      schemaVersion: 2,
      provider: 'razorpay',
      mode: envelope.mode,
      eventId: envelope.eventId,
      eventType: envelope.eventType,
      payloadHash: envelope.payloadHash,
      entityIds: envelope.entityIds,
      normalizedPayload: envelope.normalizedPayload,
      state: initialState,
      [dueField(envelope.mode)]: envelope.validationError ? null : receivedAt,
      attempts: 0,
      generation: 0,
      reviewRequired: Boolean(envelope.validationError),
      ...(envelope.validationError ? { lastFailureCode: sanitizeWebhookErrorCode(envelope.validationError) } : {}),
      receivedAt,
      updatedAt: receivedAt,
    });
    transaction.create(evidenceRef, {
      schemaVersion: 2,
      mode: envelope.mode,
      eventId: envelope.eventId,
      eventType: envelope.eventType,
      payloadHash: envelope.payloadHash,
      entityIds: envelope.entityIds,
      normalizedPayload: envelope.normalizedPayload,
      receivedAt,
    });
    transaction.create(eventRef.collection('history').doc('received'), {
      action: initialState === 'pending' ? 'received' : 'received_' + initialState,
      reasonCode: envelope.validationError ? sanitizeWebhookErrorCode(envelope.validationError) : null,
      at: receivedAt,
    });
    return { kind: 'created' as const, eventKey, state: initialState };
  });
}

/** Claim pending/retryable work or reclaim an expired lease with a new fencing generation. */
export async function claimRazorpayWebhookInboxEvent(
  db: RazorpayWebhookInboxDatabase,
  eventKey: string,
  workerId: string,
  nowMs = Date.now(),
  leaseMs = RAZORPAY_WEBHOOK_INBOX_LEASE_MS,
) {
  if (!workerId || !Number.isSafeInteger(nowMs) || !Number.isSafeInteger(leaseMs) || leaseMs < 1_000) {
    return { kind: 'invalid_request' as const };
  }
  const eventRef = getRazorpayWebhookInboxRef(db, eventKey);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(eventRef);
    if (!snapshot.exists) return { kind: 'not_found' as const };
    const event = snapshot.data() || {};
    // Legacy, missing, malformed and future versions are operator-review only.
    // In particular, do not rewrite their state or claim fields while isolating them.
    if (!isV2RazorpayWebhookReceipt(event)) {
      return { kind: 'legacy_excluded' as const, state: event.state, versionClass: classifyRazorpayWebhookReceiptVersion(event.schemaVersion) };
    }
    const leaseUntil = timestampMillis(event.leaseUntil);
    const expiredProcessing = event.state === 'processing' && leaseUntil !== undefined && leaseUntil <= nowMs;
    if (event.state !== 'pending' && event.state !== 'retryable_failure' && event.state !== 'waiting_for_mapping' && !expiredProcessing) {
      return { kind: event.state === 'processing' ? 'busy' as const : 'terminal' as const, state: event.state };
    }
    const due = timestampMillis(event[dueField(event.mode)]);
    if ((event.state === 'waiting_for_mapping' || event.state === 'retryable_failure') && due !== undefined && due > nowMs) {
      return { kind: 'deferred' as const, state: event.state };
    }
    if (event.attempts >= MAX_WEBHOOK_ATTEMPTS) {
      transaction.update(eventRef, {
        state: 'manual_review', reviewRequired: true, [dueField(event.mode)]: null,
        lastFailureCode: 'retry_budget_exhausted',
      });
      transaction.create(eventRef.collection('history').doc('recovery_stopped'), {
        action: 'manual_review', priorState: event.state, at: new Date(nowMs),
      });
      return { kind: 'terminal' as const, state: 'manual_review' };
    }
    const receipt = (await transaction.get(eventRef.collection('evidence').doc('receipt'))).data();
    if (!receipt || !receiptMatchesParent(event, receipt, eventKey)) {
      effectConflict(transaction, eventRef, event, eventKey, 'receipt_identity_mismatch', nowMs);
      return { kind: 'terminal' as const, state: 'conflicting' };
    }
    const expectedEffect = getExpectedEffect({ ...event, entityIds: receipt.entityIds }, eventKey);
    const effectRef = getRazorpayWebhookEffectRef(db, expectedEffect.effectKey);
    const effectSnapshot = await transaction.get(effectRef);
    const currentGeneration = Number.isSafeInteger(event.generation) && Number(event.generation) >= 0
      ? Number(event.generation) : -1;
    if (effectSnapshot.exists && (!markerMatchesExpected(effectSnapshot.data(), expectedEffect, currentGeneration) ||
        effectSnapshot.data()?.status !== 'prepared')) {
      effectConflict(transaction, eventRef, event, eventKey, 'effect_identity_conflict', nowMs);
      return { kind: 'terminal' as const, state: 'conflicting' };
    }
    if (currentGeneration < 0) {
      effectConflict(transaction, eventRef, event, eventKey, 'effect_generation_invalid', nowMs);
      return { kind: 'terminal' as const, state: 'conflicting' };
    }
    const embeddedBeforeClaim = event.reconciliationEffect && typeof event.reconciliationEffect === 'object'
      ? event.reconciliationEffect as Record<string, unknown>
      : undefined;
    if ((currentGeneration === 0 && embeddedBeforeClaim !== undefined) ||
        (currentGeneration > 0 && !embeddedMatchesExpected(embeddedBeforeClaim, expectedEffect, currentGeneration, ['prepared', 'unresolved']))) {
      effectConflict(transaction, eventRef, event, eventKey, 'embedded_effect_identity_conflict', nowMs);
      return { kind: 'terminal' as const, state: 'conflicting' };
    }
    const generation = currentGeneration + 1;
    const leaseUntilMs = nowMs + leaseMs;
    const at = new Date(nowMs);
    transaction.update(eventRef, {
      state: 'processing',
      attempts: (Number.isSafeInteger(event.attempts) ? Number(event.attempts) : 0) + 1,
      generation,
      leaseOwner: workerId,
      leaseUntil: new Date(leaseUntilMs),
      [dueField(event.mode)]: new Date(leaseUntilMs),
      processingStartedAt: at,
      updatedAt: at,
      lastFailureCode: null,
      reconciliationEffect: {
        recordPurpose: RAZORPAY_WEBHOOK_EFFECT_RECORD_PURPOSE,
        ledgerPostingAuthority: RAZORPAY_WEBHOOK_EFFECT_LEDGER_AUTHORITY,
        key: expectedEffect.effectKey,
        eventKey,
        eventId: expectedEffect.eventId,
        mode: expectedEffect.mode,
        eventType: expectedEffect.eventType,
        kind: expectedEffect.kind,
        status: 'prepared',
        generation,
        preparedAt: effectSnapshot.data()?.preparedAt || at,
        expected: {
          eventType: expectedEffect.eventType,
          paymentId: expectedEffect.providerPaymentId,
          razorpayOrderId: expectedEffect.providerOrderId,
          refundId: expectedEffect.providerRefundId,
        },
      },
    });
    const marker = {
      schemaVersion: 1,
      recordPurpose: RAZORPAY_WEBHOOK_EFFECT_RECORD_PURPOSE,
      ledgerPostingAuthority: RAZORPAY_WEBHOOK_EFFECT_LEDGER_AUTHORITY,
      provider: expectedEffect.provider,
      eventKey,
      eventId: expectedEffect.eventId,
      mode: expectedEffect.mode,
      eventType: expectedEffect.eventType,
      kind: expectedEffect.kind,
      status: 'prepared',
      expected: {
        paymentId: expectedEffect.providerPaymentId,
        razorpayOrderId: expectedEffect.providerOrderId,
        refundId: expectedEffect.providerRefundId,
      },
      idempotencyKey: expectedEffect.effectKey,
      generation,
      preparedAt: effectSnapshot.data()?.preparedAt || at,
      updatedAt: at,
    };
    if (effectSnapshot.exists) transaction.update(effectRef, marker);
    else transaction.create(effectRef, marker);
    transaction.create(eventRef.collection('history').doc(`claim_${generation}`), {
      action: expiredProcessing ? 'lease_reclaimed' : 'claimed',
      generation,
      workerId,
      at,
    });
    return {
      kind: 'claimed' as const,
      receipt,
      claim: { eventKey, workerId, generation, leaseUntilMs } satisfies RazorpayWebhookInboxClaim,
    };
  });
}

/** Complete a claim only while its owner, generation and unexpired lease still match. */
export async function finishRazorpayWebhookInboxEvent(
  db: RazorpayWebhookInboxDatabase,
  claim: RazorpayWebhookInboxClaim,
  state: Exclude<RazorpayWebhookInboxState, 'pending' | 'processing' | 'processed'>,
  nowMs = Date.now(),
  errorCode?: string,
  financialEvidence?: RazorpayWebhookFinancialEvidence,
) {
  const eventRef = getRazorpayWebhookInboxRef(db, claim.eventKey);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(eventRef);
    const event = snapshot.data();
    if (!snapshot.exists || !event) return { kind: 'stale_claim' as const };
    // Finalization is an independent mutation boundary: never let a caller
    // drive conflict/quarantine or any other write against a non-v2 receipt,
    // even if it presents a current-looking legacy claim.
    const versionClass = classifyRazorpayWebhookReceiptVersion(event.schemaVersion);
    if (versionClass !== 'v2') return { kind: 'legacy_excluded' as const, versionClass };
    if (!isCurrentRazorpayWebhookClaim(event, claim, nowMs)) return { kind: 'stale_claim' as const };
    const receipt = (await transaction.get(eventRef.collection('evidence').doc('receipt'))).data();
    if (!receipt || !receiptMatchesParent(event, receipt, claim.eventKey)) {
      effectConflict(transaction, eventRef, event, claim.eventKey, 'receipt_identity_mismatch', nowMs);
      return { kind: 'conflicting_receipt' as const };
    }
    const expected = getExpectedEffect({ ...event, entityIds: receipt.entityIds }, claim.eventKey);
    const effectRef = getRazorpayWebhookEffectRef(db, expected.effectKey);
    const effectSnapshot = await transaction.get(effectRef);
    const marker = effectSnapshot.data();
    const embedded = event.reconciliationEffect && typeof event.reconciliationEffect === 'object'
      ? event.reconciliationEffect as Record<string, unknown>
      : undefined;
    const at = new Date(nowMs);
    const safeErrorCode = errorCode ? sanitizeWebhookErrorCode(errorCode) : null;
    const retry = state === 'waiting_for_mapping' || state === 'retryable_failure';
    const next = retry ? new Date(nowMs + Math.min(3_600_000, 30_000 * 2 ** (claim.generation - 1))) : null;
    const terminalAccepted = state === 'applied' || state === 'duplicate' || state === 'ignored';
    const markerIdentityValid = effectSnapshot.exists && markerMatchesExpected(marker, expected, claim.generation) &&
      marker?.status === 'prepared' && embeddedMatchesExpected(embedded, expected, claim.generation, ['prepared']);
    if (!markerIdentityValid) {
      effectConflict(transaction, eventRef, event, claim.eventKey, 'effect_identity_conflict', nowMs);
      return { kind: 'conflicting_effect' as const };
    }
    const financialEvent = expected.eventType === 'payment.captured' || expected.eventType === 'refund.processed';
    const requiresFinancialEvidence = terminalAccepted && financialEvent && (state === 'applied' || state === 'duplicate');
    const suppliedEvidenceIsValid = (state === 'applied' || state === 'duplicate') && financialEvent &&
      validFinancialEvidence(financialEvidence, expected, state, receipt);
    if ((requiresFinancialEvidence && !suppliedEvidenceIsValid) || (financialEvidence !== undefined && !suppliedEvidenceIsValid)) {
      effectConflict(transaction, eventRef, event, claim.eventKey, 'financial_evidence_invalid', nowMs);
      return { kind: 'conflicting_financial_evidence' as const };
    }
    const outcomeClass: RazorpayWebhookOutcomeClass = !terminalAccepted ? 'unresolved'
      : financialEvent && state === 'applied' ? 'domain_effect_applied'
      : financialEvent && state === 'duplicate' ? 'duplicate_domain_effect_verified'
      : 'non_financial';
    if (terminalAccepted) {
      const effect = {
        schemaVersion: 1,
        recordPurpose: RAZORPAY_WEBHOOK_EFFECT_RECORD_PURPOSE,
        ledgerPostingAuthority: RAZORPAY_WEBHOOK_EFFECT_LEDGER_AUTHORITY,
        provider: expected.provider,
        eventKey: expected.eventKey,
        eventId: expected.eventId,
        mode: expected.mode,
        eventType: expected.eventType,
        kind: expected.kind,
        expected: {
          paymentId: expected.providerPaymentId,
          razorpayOrderId: expected.providerOrderId,
          refundId: expected.providerRefundId,
        },
        status: 'finalized',
        outcome: state,
        outcomeClass,
        idempotencyKey: expected.effectKey,
        generation: claim.generation,
        reconciledAt: at,
        updatedAt: at,
      };
      transaction.update(effectRef, effect);
    }
    transaction.update(eventRef, {
      state, [dueField(event.mode)]: next,
      leaseOwner: null,
      leaseUntil: null,
      updatedAt: at,
      ...(state === 'applied' || state === 'duplicate' || state === 'ignored' ? { processedAt: at } : {}),
      reviewRequired: state === 'manual_review' || state === 'conflicting',
      lastFailureCode: safeErrorCode,
      reconciliationEffect: {
        ...embedded,
        recordPurpose: RAZORPAY_WEBHOOK_EFFECT_RECORD_PURPOSE,
        ledgerPostingAuthority: RAZORPAY_WEBHOOK_EFFECT_LEDGER_AUTHORITY,
        status: terminalAccepted ? 'finalized' : 'unresolved',
        outcome: terminalAccepted ? state : null,
        outcomeClass,
        financialEvidence: null,
        reconciledAt: terminalAccepted ? at : null,
      },
    });
    transaction.create(eventRef.collection('history').doc(`finish_${claim.generation}`), {
      action: state,
      generation: claim.generation,
      workerId: claim.workerId,
      reasonCode: safeErrorCode,
      at,
    });
    return { kind: 'finished' as const, state };
  });
}
