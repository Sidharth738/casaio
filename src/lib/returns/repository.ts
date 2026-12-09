import 'server-only';
import { createHash } from 'node:crypto';
import { FieldValue, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import type { ReturnAuditEvent, ReturnCaseState, ReturnDeliveryEvidence, ReturnRequestItemRecord, ReturnUnitClaim } from '@/types/returns';
import {
  canTransitionReturnState, deterministicReturnId, deterministicReturnUnitClaimId,
  evaluateReturnEligibility, RETURN_POLICY_REVISION, type ParsedReturnRequest,
} from '@/lib/returns/domain';

type Actor = { uid: string; role: 'customer' | 'admin' };

function snapshotData(snapshot: { exists: boolean; data(): Record<string, unknown> | undefined }) {
  return snapshot.exists ? snapshot.data() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function shipmentMatchesItem(shipment: Record<string, unknown>, itemId: string) {
  const lineMatch = Array.isArray(shipment.itemIds) && shipment.itemIds.includes(itemId);
  const parcelMatch = Array.isArray(shipment.parcels) && shipment.parcels.some((parcel) => isRecord(parcel) && parcel.orderItemId === itemId);
  return lineMatch || parcelMatch;
}

function safeItemSnapshot(item: Record<string, unknown>, unitIndex: number, shipment: Record<string, unknown> | undefined,
  parcel: Record<string, unknown> | undefined, evidence: ReturnDeliveryEvidence): ReturnRequestItemRecord {
  const itemId = item.itemId as string;
  const allocationId = createHash('sha256').update(`${itemId}\0${unitIndex}`).digest('hex');
  return {
    allocationId,
    orderItemId: itemId,
    unitIndex,
    productId: item.productId as string,
    ...(typeof item.variantSku === 'string' ? { variantSku: item.variantSku } : {}),
    title: typeof item.title === 'string' ? item.title.slice(0, 200) : 'Order item',
    supplierId: item.sellerId as string,
    ...(typeof shipment?.id === 'string' ? { shipmentId: shipment.id } : {}),
    ...(typeof parcel?.id === 'string' ? { parcelId: parcel.id } : {}),
    unitPrice: item.unitPrice as number,
    currency: 'INR',
    deliveryEvidence: evidence,
  };
}

export type SubmitReturnResult =
  | { kind: 'created' | 'duplicate'; returnId: string; state: ReturnCaseState }
  | { kind: 'not_found' | 'invalid_order' | 'invalid_selection' | 'ineligible' | 'conflict' | 'manual_review_required' };

export async function submitReturnRequest(db: Firestore, input: {
  orderId: string; customerId: string; idempotencyKey: string; request: ParsedReturnRequest; now?: Date;
}): Promise<SubmitReturnResult> {
  if (!/^[A-Za-z0-9_-]{12,120}$/.test(input.idempotencyKey) || !/^[A-Za-z0-9_-]{1,128}$/.test(input.orderId)) return { kind: 'invalid_order' };
  const returnId = deterministicReturnId(input.customerId, input.orderId, input.idempotencyKey);
  const orderRef = db.collection('orders').doc(input.orderId);
  const returnRef = db.collection('returnRequests').doc(returnId);
  const idempotencyFingerprint = input.request.fingerprint;
  const requestAcceptedAt = (input.now ?? new Date()).toISOString();

  return db.runTransaction(async (tx) => {
    const [orderSnap, priorCaseSnap, shipmentQuery] = await Promise.all([
      tx.get(orderRef), tx.get(returnRef), tx.get(db.collection('shipments').where('orderId', '==', input.orderId)),
    ]);
    const order = snapshotData(orderSnap);
    if (!order) return { kind: 'not_found' as const };
    if (order.customerId !== input.customerId) return { kind: 'not_found' as const };
    if (priorCaseSnap.exists) {
      const previous = priorCaseSnap.data()!;
      if (previous.customerId !== input.customerId || previous.requestFingerprint !== idempotencyFingerprint) return { kind: 'conflict' as const };
      return { kind: 'duplicate' as const, returnId, state: previous.state as ReturnCaseState };
    }
    if (!Array.isArray(order.items) || !order.items.length) return { kind: 'invalid_order' as const };

    const shipments: Array<Record<string, unknown>> = shipmentQuery.docs.map((doc: { id: string; data(): Record<string, unknown> }) => ({ ...doc.data(), id: doc.id }));
    const payment = isRecord(order.payment) ? order.payment : {};
    const selected: Array<{ item: Record<string, unknown>; unitIndex: number; shipment?: Record<string, unknown>; parcel?: Record<string, unknown>; eligibility: ReturnDeliveryEvidence }> = [];
    const unitClaimRefs: Array<{ ref: DocumentReference; itemId: string; unitIndex: number }> = [];
    for (const selection of input.request.selections) {
      const matchingItems = order.items.filter((candidate: unknown) => isRecord(candidate) && candidate.itemId === selection.itemId);
      if (matchingItems.length !== 1) return { kind: 'manual_review_required' as const };
      const item = matchingItems[0] as Record<string, unknown>;
      if (typeof item.quantity !== 'number' || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || typeof item.productId !== 'string' ||
          typeof item.sellerId !== 'string' || typeof item.unitPrice !== 'number' || !Number.isFinite(item.unitPrice)) {
        return { kind: 'manual_review_required' as const };
      }
      const matchedShipments = shipments.filter((shipment) => shipmentMatchesItem(shipment, selection.itemId));
      const shipment = matchedShipments.length === 1 ? matchedShipments[0] : undefined;
      for (const unitIndex of selection.unitIndexes) {
        if (unitIndex >= item.quantity) return { kind: 'invalid_selection' as const };
        const claimId = deterministicReturnUnitClaimId(input.orderId, selection.itemId, unitIndex);
        unitClaimRefs.push({ ref: db.collection('returnUnitClaims').doc(claimId), itemId: selection.itemId, unitIndex });
        const unitParcels = shipment && Array.isArray(shipment.parcels)
          ? shipment.parcels.filter((parcel) => isRecord(parcel) && parcel.orderItemId === selection.itemId && parcel.unitIndex === unitIndex)
          : [];
        const parcel = unitParcels.length === 1 && isRecord(unitParcels[0]) ? unitParcels[0] : undefined;
        const hasParcels = Array.isArray(shipment?.parcels) && shipment.parcels.length > 0;
        const matchCount = matchedShipments.length === 1 && (hasParcels ? unitParcels.length <= 1 : true) ? 1 : 0;
        const timestamp = shipment?.carrierConfirmedDeliveredAt;
        const eligibility = evaluateReturnEligibility({
          itemHasStableId: true,
          shipmentMatchCount: matchCount,
          shipmentStatus: shipment?.status,
          reconciliationRequired: shipment?.reconciliationRequired,
          deliveryTimestamp: timestamp,
          // Casaio currently stores webhook receipt time in carrierConfirmedDeliveredAt.
          // Provider delivery-time semantics/timezone are not verified, so never auto-eligible.
          timestampSource: typeof timestamp === 'string' ? 'unverified_webhook_receipt' : 'missing',
          requestAcceptedAt,
          manualReviewReason: payment.method !== 'razorpay' || payment.status !== 'captured' ||
            payment.reconciliationRequired === true ? 'payment_state_requires_manual_review' : undefined,
        });
        const evidence: ReturnDeliveryEvidence = {
          ...(shipment && typeof shipment.id === 'string' ? { shipmentId: shipment.id } : {}),
          ...(parcel && typeof parcel.id === 'string' ? { parcelId: parcel.id } : {}),
          outcome: eligibility.outcome,
          reason: eligibility.reason,
          timestampSource: typeof timestamp === 'string' ? 'unverified_webhook_receipt' : 'missing',
          ...(eligibility.deliveryTimestamp ? { deliveryTimestamp: eligibility.deliveryTimestamp } : {}),
          evaluatedAt: requestAcceptedAt,
        };
        selected.push({ item, unitIndex, shipment, parcel, eligibility: evidence });
      }
    }
    if (selected.some((entry) => entry.eligibility.outcome === 'ineligible')) return { kind: 'ineligible' as const };

    const claimSnaps = await Promise.all(unitClaimRefs.map(({ ref }) => tx.get(ref)));
    if (claimSnaps.some((snap) => {
      if (!snap.exists) return false;
      const state = snap.data()?.state;
      return state === 'active' || state === 'consumed';
    })) return { kind: 'conflict' as const };

    const state: ReturnCaseState = selected.every((entry) => entry.eligibility.outcome === 'eligible') ? 'requested' : 'evidence_review';
    const eventRef = returnRef.collection('events').doc('v1');
    const requestRecord = {
      schemaVersion: 1,
      id: returnId,
      orderId: input.orderId,
      orderNumber: typeof order.orderNumber === 'string' ? order.orderNumber : input.orderId,
      customerId: input.customerId,
      state,
      stateVersion: 1,
      policyRevision: RETURN_POLICY_REVISION,
      requestFingerprint: idempotencyFingerprint,
      reasonCode: input.request.reasonCode,
      ...(input.request.description ? { description: input.request.description } : {}),
      eligibility: selected.map((entry) => entry.eligibility),
      shipmentIds: [...new Set(selected.flatMap((entry) => typeof entry.shipment?.id === 'string' ? [entry.shipment.id] : []))],
      requestAcceptedAt,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    const event: ReturnAuditEvent = {
      actorUid: input.customerId, actorRole: 'customer', previousState: null, nextState: state,
      previousVersion: 0, nextVersion: 1, reason: `customer_submitted:${input.request.reasonCode}`,
      createdAt: FieldValue.serverTimestamp(),
    };
    tx.create(returnRef, requestRecord);
    tx.create(eventRef, event);
    for (const entry of selected) {
      const itemRecord = safeItemSnapshot(entry.item, entry.unitIndex, entry.shipment, entry.parcel, entry.eligibility);
      const claimId = deterministicReturnUnitClaimId(input.orderId, itemRecord.orderItemId, entry.unitIndex);
      tx.create(returnRef.collection('items').doc(itemRecord.allocationId), itemRecord);
      const claimRef = db.collection('returnUnitClaims').doc(claimId);
      const claimData: ReturnUnitClaim = {
        orderId: input.orderId, orderItemId: itemRecord.orderItemId, unitIndex: entry.unitIndex,
        returnId, customerId: input.customerId, state: 'active',
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      };
      const claimIndex = unitClaimRefs.findIndex((claim) => claim.itemId === itemRecord.orderItemId && claim.unitIndex === entry.unitIndex);
      if (claimSnaps[claimIndex]?.exists) tx.set(claimRef, claimData);
      else tx.create(claimRef, claimData);
    }
    return { kind: 'created' as const, returnId, state };
  });
}

export type TransitionReturnResult =
  | { kind: 'transitioned'; state: ReturnCaseState; stateVersion: number }
  | { kind: 'not_found' | 'conflict' | 'invalid_transition' };

export async function transitionReturnRequest(db: Firestore, input: {
  returnId: string; expectedVersion: number; nextState: ReturnCaseState; actor: Actor; reason: string; evidenceReference?: string;
}): Promise<TransitionReturnResult> {
  if (input.actor.role !== 'admin' || !/^[a-f0-9]{64}$/.test(input.returnId) ||
      !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1 ||
      input.reason.trim().length < 10 || input.reason.trim().length > 500) return { kind: 'invalid_transition' };
  if (input.evidenceReference && (input.evidenceReference.trim().length < 8 || input.evidenceReference.trim().length > 300)) return { kind: 'invalid_transition' };
  const returnRef = db.collection('returnRequests').doc(input.returnId);
  return db.runTransaction(async (tx) => {
    const recordSnap = await tx.get(returnRef);
    if (!recordSnap.exists) return { kind: 'not_found' as const };
    const record = recordSnap.data()!;
    const priorState = record.state as ReturnCaseState;
    const priorVersion = record.stateVersion;
    if (!Number.isSafeInteger(priorVersion) || priorVersion !== input.expectedVersion || !canTransitionReturnState(priorState, input.nextState)) {
      return { kind: 'conflict' as const };
    }
    if (priorState === 'evidence_review' && input.nextState === 'under_review' && !input.evidenceReference) return { kind: 'invalid_transition' as const };
    const itemsSnap = await tx.get(returnRef.collection('items'));
    const itemRecords = itemsSnap.docs.map((doc: { data(): Record<string, unknown> }) => doc.data());
    if (typeof record.orderId !== 'string' || itemRecords.some((item) => typeof item.orderItemId !== 'string' || !Number.isSafeInteger(item.unitIndex))) {
      return { kind: 'invalid_transition' as const };
    }
    const claimRefs = itemRecords.map((item) => db.collection('returnUnitClaims').doc(
      deterministicReturnUnitClaimId(record.orderId as string, item.orderItemId as string, item.unitIndex as number),
    ));
    const claimSnaps = await Promise.all(claimRefs.map((ref: DocumentReference) => tx.get(ref)));
    const nextVersion = priorVersion + 1;
    const eventRef = returnRef.collection('events').doc(`v${nextVersion}`);
    const event: ReturnAuditEvent = {
      actorUid: input.actor.uid, actorRole: 'admin', previousState: priorState, nextState: input.nextState,
      previousVersion: priorVersion, nextVersion, reason: input.reason.trim(),
      ...(input.evidenceReference ? { evidenceReference: input.evidenceReference.trim() } : {}),
      createdAt: FieldValue.serverTimestamp(),
    };
    const update: Record<string, unknown> = {
      state: input.nextState, stateVersion: nextVersion, updatedAt: FieldValue.serverTimestamp(),
    };
    if (input.nextState === 'approved' || input.nextState === 'rejected') {
      update.decision = { actorUid: input.actor.uid, state: input.nextState, reason: input.reason.trim(), decidedAt: FieldValue.serverTimestamp() };
    }
    if (input.nextState === 'closed') update.closedAt = FieldValue.serverTimestamp();
    if (input.evidenceReference) update.manualReviewEvidenceReference = input.evidenceReference.trim();
    tx.update(returnRef, update);
    tx.create(eventRef, event);
    if (input.nextState === 'rejected') {
      for (const [index, snap] of claimSnaps.entries()) {
        if (snap.exists && snap.data()?.returnId === input.returnId && snap.data()?.state === 'active') {
          tx.update(claimRefs[index], { state: 'released', updatedAt: FieldValue.serverTimestamp() });
        }
      }
    }
    return { kind: 'transitioned' as const, state: input.nextState, stateVersion: nextVersion };
  });
}

export function itemAllocationDocumentId(itemId: string, unitIndex: number) {
  return createHash('sha256').update(`${itemId}\0${unitIndex}`).digest('hex');
}
