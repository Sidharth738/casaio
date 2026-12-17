import 'server-only';

import { createHash } from 'node:crypto';
import { FieldValue, type DocumentReference, type DocumentSnapshot, type Firestore, type Query, type QuerySnapshot, type Transaction } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { deterministicReturnUnitClaimId } from '@/lib/returns/domain';
import {
  evaluateSupplierEarningUnit, isPositivePaise, MAX_SETTLEMENT_EARNING_UNITS,
  supplierEarningId, supplierFinanceSnapshotId, supplierSettlementId, validateBiweeklyPeriod,
} from '@/lib/suppliers/settlement-model';

type Reader = {
  getDoc(target: DocumentReference): Promise<DocumentSnapshot>;
  getQuery(target: Query): Promise<QuerySnapshot>;
};
type RecordValue = Record<string, unknown>;
const ID = /^[A-Za-z0-9_-]{1,150}$/;
const HASH = /^[a-f0-9]{64}$/;
const ACTION = /^[A-Za-z0-9_-]{16,100}$/;

export type RecordEarningInput = {
  orderId: string; itemId: string; unitIndex: number; amountPaise: number;
  reason: string; evidenceReference: string; accountingEvidenceReference: string;
};

export type RecordSettlementInput = {
  actionId: string; supplierId: string; earningIds: string[]; periodStart: string; periodEnd: string;
  settlementReference: string; evidenceReference: string; reason: string;
};

function sha(value: string) { return createHash('sha256').update(value).digest('hex'); }
function cleanText(value: string) { return value.trim(); }
function validEvidence(value: unknown) { return typeof value === 'string' && value.trim().length >= 8 && value.trim().length <= 300; }
function validReason(value: unknown) { return typeof value === 'string' && value.trim().length >= 10 && value.trim().length <= 500; }
const directReader: Reader = {
  getDoc: (target) => target.get(),
  getQuery: (target) => target.get(),
};
function transactionReader(transaction: Transaction): Reader {
  return {
    getDoc: (target) => transaction.get(target),
    getQuery: (target) => transaction.get(target),
  };
}

type UnitContext = {
  order?: RecordValue;
  item?: RecordValue;
  snapshot?: RecordValue;
  shipments: RecordValue[];
  returnClaim?: RecordValue;
  matchingReturnStates: string[];
  hasRefundHistory: boolean;
  existingEarning?: RecordValue;
  state: ReturnType<typeof evaluateSupplierEarningUnit>;
};

async function readUnitContext(db: Firestore, reader: Reader, orderId: string, itemId: string, unitIndex: number, now: Date): Promise<UnitContext> {
  const orderRef = db.collection('orders').doc(orderId);
  const orderSnap = await reader.getDoc(orderRef);
  if (!orderSnap.exists) return { shipments: [], matchingReturnStates: [], hasRefundHistory: false,
    state: { state: 'historical_excluded', reason: 'order_not_found' } };
  const order = orderSnap.data() as RecordValue;
  const items = Array.isArray(order.items) ? order.items.filter((entry): entry is RecordValue => Boolean(entry && typeof entry === 'object')) : [];
  const matches = items.filter((item) => item.itemId === itemId);
  const item = matches.length === 1 ? matches[0] : undefined;
  const snapshotRef = db.collection('orderItemFinanceSnapshots').doc(supplierFinanceSnapshotId(orderId, itemId));
  const claimRef = db.collection('returnUnitClaims').doc(deterministicReturnUnitClaimId(orderId, itemId, unitIndex));
  const earningRef = db.collection('supplierEarnings').doc(supplierEarningId(orderId, itemId, unitIndex));
  const [snapshotSnap, shipmentsSnap, claimSnap, returnsSnap, attemptsSnap, earningSnap] = await Promise.all([
    reader.getDoc(snapshotRef),
    reader.getQuery(db.collection('shipments').where('orderId', '==', orderId).limit(51)),
    reader.getDoc(claimRef),
    reader.getQuery(db.collection('returnRequests').where('orderId', '==', orderId).limit(51)),
    reader.getQuery(orderRef.collection('refundAttempts').limit(51)),
    reader.getDoc(earningRef),
  ]);
  const matchingReturnStates: string[] = [];
  const returnDocs = returnsSnap.docs || [];
  if (returnDocs.length > 50) matchingReturnStates.push('ambiguous_return_history');
  for (const returnDoc of returnDocs.slice(0, 50)) {
    const returnItems = await reader.getQuery(returnDoc.ref.collection('items').where('orderItemId', '==', itemId).limit(100));
    if ((returnItems.docs || []).some((entry: { data(): RecordValue }) => {
      const value = entry.data();
      return value.orderItemId === itemId && value.unitIndex === unitIndex;
    })) {
      const state = returnDoc.data()?.state;
      matchingReturnStates.push(typeof state === 'string' ? state : 'unknown');
    }
  }
  const shipmentDocs = shipmentsSnap.docs || [];
  const shipmentMatches = shipmentDocs.slice(0, 50).map((entry: { id: string; data(): RecordValue }) => ({ id: entry.id, ...entry.data() }));
  const snapshot = snapshotSnap.exists ? snapshotSnap.data() as RecordValue : undefined;
  const returnClaim = claimSnap.exists ? claimSnap.data() as RecordValue : undefined;
  const earning = earningSnap.exists ? earningSnap.data() as RecordValue : undefined;
  const state = evaluateSupplierEarningUnit({
    policyVersion: order.supplierEarningsPolicyVersion,
    order: { ...order, id: orderId },
    item: item || {}, itemMatchCount: matches.length, unitIndex,
    financeSnapshot: snapshot,
    shipmentMatches,
    returnClaim,
    matchingReturnStates,
    hasRefundHistory: (attemptsSnap.docs || []).length > 0 || (shipmentDocs.length > 50),
    existingEarning: earning,
    now,
  });
  return { order, item, snapshot, shipments: shipmentMatches, returnClaim, matchingReturnStates,
    hasRefundHistory: (attemptsSnap.docs || []).length > 0, existingEarning: earning, state };
}

export async function listSupplierEarningCandidates(input: {
  db?: Firestore; supplierId?: string; limit?: number; now?: Date;
} = {}) {
  const db = input.db || adminDb;
  const limit = Math.min(Math.max(input.limit || 30, 1), 50);
  const query = db.collection('orders').orderBy('createdAt', 'desc').limit(limit);
  const orders = await query.get();
  const rows: Array<RecordValue> = [];
  let unitsVisited = 0;
  for (const orderDoc of orders.docs) {
    const order = orderDoc.data() as RecordValue;
    const items = Array.isArray(order.items) ? order.items : [];
    for (const item of items) {
      if (!item || typeof item !== 'object' || typeof (item as RecordValue).itemId !== 'string' ||
          (input.supplierId && (item as RecordValue).sellerId !== input.supplierId)) continue;
      const line = item as RecordValue;
      const quantity = line.quantity;
      if (!Number.isSafeInteger(quantity) || Number(quantity) < 1) {
        rows.push({ orderId: orderDoc.id, orderReference: order.orderNumber || orderDoc.id,
          itemId: line.itemId, title: line.title || 'Item', supplierId: line.sellerId || null,
          unitIndex: null, state: 'financial_review_required', reason: 'order_item_quantity_invalid' });
        continue;
      }
      for (let unitIndex = 0; unitIndex < Number(quantity); unitIndex += 1) {
        if (unitsVisited >= 200) return { candidates: rows, truncated: true };
        unitsVisited += 1;
        const context = await readUnitContext(db, directReader, orderDoc.id, line.itemId as string, unitIndex, input.now || new Date());
        rows.push({
          orderId: orderDoc.id, orderReference: typeof order.orderNumber === 'string' ? order.orderNumber : orderDoc.id,
          itemId: line.itemId, title: typeof line.title === 'string' ? line.title : 'Item',
          supplierId: typeof line.sellerId === 'string' ? line.sellerId : null, unitIndex,
          state: context.state.state, reason: context.state.reason,
          ...(context.state.readyAfter ? { readyAfter: context.state.readyAfter } : {}),
          ...(context.state.wholesaleUnitAmountPaise ? { wholesaleUnitAmountPaise: context.state.wholesaleUnitAmountPaise } : {}),
          ...(context.state.eligibleAmountPaise ? { amountPaise: context.state.eligibleAmountPaise } : {}),
          ...(context.state.earningId ? { earningId: context.state.earningId } : {}),
        });
      }
    }
  }
  return { candidates: rows, truncated: false };
}

export async function recordSupplierEarning(input: RecordEarningInput, actorUid: string, db = adminDb, now = new Date()) {
  if (!ID.test(input.orderId) || !ID.test(input.itemId) || !Number.isSafeInteger(input.unitIndex) || input.unitIndex < 0 ||
      !isPositivePaise(input.amountPaise) || !validReason(input.reason) || !validEvidence(input.evidenceReference) ||
      !validEvidence(input.accountingEvidenceReference) || !actorUid) return { kind: 'invalid' as const };
  const earningId = supplierEarningId(input.orderId, input.itemId, input.unitIndex);
  const earningRef = db.collection('supplierEarnings').doc(earningId);
  const eventRef = earningRef.collection('events').doc('recorded');
  return db.runTransaction(async (tx) => {
    const context = await readUnitContext(db, transactionReader(tx), input.orderId, input.itemId, input.unitIndex, now);
    const prior = context.existingEarning;
    if (prior) {
      return prior.amountPaise === input.amountPaise && prior.evidenceReference === cleanText(input.evidenceReference) &&
        prior.accountingEvidenceReference === cleanText(input.accountingEvidenceReference)
        ? { kind: 'duplicate' as const, earningId }
        : { kind: 'conflict' as const, earningId };
    }
    if (context.state.state !== 'eligible_for_manual_amount' || !context.item || !context.state.supplierId ||
        !isPositivePaise(context.state.wholesaleUnitAmountPaise) || input.amountPaise > context.state.wholesaleUnitAmountPaise) {
      return { kind: 'blocked' as const, reason: context.state.reason };
    }
    const snapshot = context.snapshot!;
    const record = {
      schemaVersion: 1, earningId, state: 'eligible', orderId: input.orderId, itemId: input.itemId,
      unitIndex: input.unitIndex, supplierId: context.state.supplierId, currency: 'INR',
      wholesaleUnitAmountPaise: context.state.wholesaleUnitAmountPaise,
      amountPaise: input.amountPaise, basis: 'owner_verified_final_amount',
      sourceFinanceSnapshotId: snapshot.id || supplierFinanceSnapshotId(input.orderId, input.itemId),
      carrierDeliveredAt: context.state.carrierDeliveredAt, readyAfter: context.state.readyAfter,
      reason: cleanText(input.reason), evidenceReference: cleanText(input.evidenceReference),
      accountingEvidenceReference: cleanText(input.accountingEvidenceReference),
      createdBy: actorUid, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    };
    tx.create(earningRef, record);
    tx.create(eventRef, { action: 'earning_recorded', actorUid, amountPaise: input.amountPaise,
      evidenceReference: record.evidenceReference, accountingEvidenceReference: record.accountingEvidenceReference,
      reason: record.reason, createdAt: FieldValue.serverTimestamp() });
    return { kind: 'recorded' as const, earningId };
  });
}

export async function recordManualSupplierSettlement(input: RecordSettlementInput, actorUid: string, db = adminDb) {
  const period = validateBiweeklyPeriod(input.periodStart, input.periodEnd);
  if (!ACTION.test(input.actionId) || !ID.test(input.supplierId) || !Array.isArray(input.earningIds) ||
      input.earningIds.length < 1 || input.earningIds.length > MAX_SETTLEMENT_EARNING_UNITS ||
      new Set(input.earningIds).size !== input.earningIds.length || input.earningIds.some((id) => !HASH.test(id)) ||
      !period || !validEvidence(input.settlementReference) || !validEvidence(input.evidenceReference) ||
      !validReason(input.reason) || !actorUid) return { kind: 'invalid' as const };
  const earningIds = [...input.earningIds].sort();
  const settlementId = supplierSettlementId(input.actionId);
  const settlementRef = db.collection('supplierSettlements').doc(settlementId);
  const eventRef = settlementRef.collection('events').doc('recorded');
  const fingerprint = sha(JSON.stringify({ supplierId: input.supplierId, earningIds, period, settlementReference: cleanText(input.settlementReference), evidenceReference: cleanText(input.evidenceReference) }));
  const earningRefs = earningIds.map((id) => db.collection('supplierEarnings').doc(id));
  return db.runTransaction(async (tx) => {
    const [priorSettlement, earningSnaps] = await Promise.all([tx.get(settlementRef), Promise.all(earningRefs.map((earning) => tx.get(earning)))]);
    if (priorSettlement.exists) return priorSettlement.data()?.fingerprint === fingerprint
      ? { kind: 'duplicate' as const, settlementId }
      : { kind: 'idempotency_conflict' as const };
    const records = earningSnaps.map((snapshot) => snapshot.exists ? snapshot.data() as RecordValue : null);
    if (records.some((earning) => !earning || earning.state !== 'eligible' || earning.supplierId !== input.supplierId ||
        earning.currency !== 'INR' || !isPositivePaise(earning.amountPaise))) return { kind: 'blocked' as const };
    const reader = transactionReader(tx);
    const contexts = await Promise.all(records.map((earning) => readUnitContext(db, reader,
      earning!.orderId as string, earning!.itemId as string, earning!.unitIndex as number, new Date())));
    if (contexts.some((context, index) => context.state.state !== 'eligible' ||
        context.state.earningId !== records[index]!.earningId ||
        context.state.eligibleAmountPaise !== records[index]!.amountPaise)) return { kind: 'blocked' as const };
    const total = records.reduce((sum, earning) => sum + Number(earning!.amountPaise), 0);
    if (!Number.isSafeInteger(total) || total <= 0) return { kind: 'blocked' as const };
    tx.create(settlementRef, {
      schemaVersion: 1, state: 'paid_externally_recorded', supplierId: input.supplierId,
      earningIds, amountPaise: total, currency: 'INR', periodStart: period.start, periodEnd: period.end,
      settlementReference: cleanText(input.settlementReference), evidenceReference: cleanText(input.evidenceReference),
      reason: cleanText(input.reason), actorUid, fingerprint,
      recordedAt: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp(),
      paymentMethod: 'manual_external', externalTransferInitiatedByCasaio: false,
    });
    tx.create(eventRef, { action: 'manual_settlement_recorded', actorUid, amountPaise: total,
      earningIds, settlementReference: cleanText(input.settlementReference), evidenceReference: cleanText(input.evidenceReference),
      reason: cleanText(input.reason), createdAt: FieldValue.serverTimestamp() });
    for (let index = 0; index < records.length; index += 1) {
      const earning = records[index]!;
      tx.create(settlementRef.collection('items').doc(earningIds[index]), {
        earningId: earningIds[index], orderId: earning.orderId, itemId: earning.itemId,
        unitIndex: earning.unitIndex, amountPaise: earning.amountPaise, currency: 'INR',
      });
      tx.update(earningRefs[index], { state: 'settled', settlementId, settledAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    }
    return { kind: 'recorded' as const, settlementId, amountPaise: total };
  });
}

export async function listSupplierOwnSettlementData(supplierId: string, db = adminDb) {
  const [earnings, settlements, candidates] = await Promise.all([
    db.collection('supplierEarnings').where('supplierId', '==', supplierId).limit(100).get(),
    db.collection('supplierSettlements').where('supplierId', '==', supplierId).limit(100).get(),
    listSupplierEarningCandidates({ db, supplierId, limit: 30 }),
  ]);
  return {
    pending: candidates.candidates.filter((candidate) => candidate.state !== 'eligible' && candidate.state !== 'settled').map((candidate) => ({
      orderId: candidate.orderId, itemId: candidate.itemId, title: candidate.title, unitIndex: candidate.unitIndex,
      state: candidate.state === 'return_window_open' || candidate.state === 'delivery_pending' ? 'pending' : 'review_required',
      readyAfter: candidate.readyAfter,
    })),
    earnings: earnings.docs.map((doc) => {
      const value = doc.data();
      return { id: doc.id, state: value.state, amountPaise: value.amountPaise, currency: value.currency,
        orderId: value.orderId, itemId: value.itemId, unitIndex: value.unitIndex, readyAfter: value.readyAfter,
        createdAt: value.createdAt, settledAt: value.settledAt };
    }),
    settlements: settlements.docs.map((doc) => {
      const value = doc.data();
      return { id: doc.id, amountPaise: value.amountPaise, currency: value.currency, periodStart: value.periodStart,
        periodEnd: value.periodEnd, settlementReference: value.settlementReference, recordedAt: value.recordedAt,
        state: value.state, earningIds: value.earningIds };
    }),
  };
}

export async function listAdminSettlements(db = adminDb): Promise<Array<RecordValue & { id: string }>> {
  const snapshot = await db.collection('supplierSettlements').orderBy('createdAt', 'desc').limit(100).get();
  return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}
