import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import type { ReturnAuditEvent, ReturnCaseState, ReturnDeliveryEvidence } from '@/types/returns';
import { applyShiprocketEvent, normalizeShiprocketWebhook, stableShiprocketEventId } from '@/lib/shipments/shiprocket-events';
import { isValidShiprocketWebhookKey } from '@/lib/shipments/webhook-auth';
import { notifyReturnDecision, notifyShiprocketTrackingEvent } from '@/lib/notifications/customer-lifecycle';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  if (!isValidShiprocketWebhookKey(request.headers.get('x-api-key'), process.env.SHIPROCKET_WEBHOOK_TOKEN)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  let payload: unknown;
  try {
    const reader = request.body?.getReader();
    if (!reader) return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 256_000) {
        await reader.cancel();
        return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const event = normalizeShiprocketWebhook(payload);
  if (!event) return NextResponse.json({ error: 'Invalid tracking event' }, { status: 400 });

  const matches = await adminDb.collection('shipments').where('awbNumber', '==', event.awbNumber).limit(2).get();
  if (matches.size !== 1) return NextResponse.json({ error: 'Unknown or ambiguous AWB' }, { status: 404 });
  const shipmentRef = matches.docs[0].ref;
  const shipmentId = shipmentRef.id;
  const eventId = createHash('sha256').update(stableShiprocketEventId(event)).digest('hex');
  const eventRef = shipmentRef.collection('events').doc(eventId);
  const receivedAt = new Date().toISOString();

  try {
    const outcome = await adminDb.runTransaction(async (tx) => {
      const [shipmentSnap, eventSnap] = await Promise.all([tx.get(shipmentRef), tx.get(eventRef)]);
      if (!shipmentSnap.exists) return 'missing';
      if (eventSnap.exists) return 'duplicate';
      const current = shipmentSnap.data()!;
      // The initial lookup is only a candidate. Recheck the master AWB inside
      // the transaction so a concurrent AWB change cannot attach a stale event.
      if (current.awbNumber !== event.awbNumber) return 'awb-changed';
      const result = applyShiprocketEvent({
        status: current.status,
        ...(typeof current.carrierConfirmedDeliveredAt === 'string' ? { carrierConfirmedDeliveredAt: current.carrierConfirmedDeliveredAt } : {}),
        ...(typeof current.providerDeliveryTimestamp === 'string' ? { providerDeliveryTimestamp: current.providerDeliveryTimestamp } : {}),
        ...(typeof current.reconciliationRequired === 'boolean' ? { reconciliationRequired: current.reconciliationRequired } : {}),
      }, event, receivedAt);
      const correctionQuery = result.applied && result.state.reconciliationRequired === true
        ? adminDb.collection('returnRequests').where('shipmentIds', 'array-contains', shipmentId).limit(201)
        : null;
      const correctionSnapshot = correctionQuery ? await tx.get(correctionQuery) : null;
      const affectedReturnDocs = correctionSnapshot?.docs ?? [];
      if (affectedReturnDocs.length > 200) return 'too-many-return-cases';
      const eventRecord = {
        shipmentId,
        awbNumber: event.awbNumber,
        ...(event.providerEventTime ? { providerEventTime: event.providerEventTime } : {}),
        receivedAt,
        currentStatus: event.currentStatus,
        ...(event.currentStatusId === undefined ? {} : { currentStatusId: event.currentStatusId }),
        shipmentStatus: event.shipmentStatus,
        ...(event.shipmentStatusId === undefined ? {} : { shipmentStatusId: event.shipmentStatusId }),
        scans: event.scans,
        rawPayload: event.rawPayload,
        appliedToShipment: result.applied,
        ...(result.ignoredReason ? { ignoredReason: result.ignoredReason } : {}),
      };
      tx.create(eventRef, eventRecord);
      if (result.applied) {
        const update: Record<string, unknown> = {
          status: result.state.status,
          statusSource: 'shiprocket',
          reconciliationRequired: result.state.reconciliationRequired ?? false,
          courierName: event.courierName,
          latestProviderEventAt: receivedAt,
          latestProviderStatusId: event.shipmentStatusId ?? null,
          updatedAt: receivedAt,
        };
        if (result.state.carrierConfirmedDeliveredAt) update.carrierConfirmedDeliveredAt = result.state.carrierConfirmedDeliveredAt;
        else if (current.carrierConfirmedDeliveredAt) update.carrierConfirmedDeliveredAt = FieldValue.delete();
        if (result.state.providerDeliveryTimestamp) update.providerDeliveryTimestamp = result.state.providerDeliveryTimestamp;
        else if (current.providerDeliveryTimestamp) update.providerDeliveryTimestamp = FieldValue.delete();
        tx.update(shipmentRef, update);
      }
      for (const returnDoc of affectedReturnDocs) {
        const record = returnDoc.data();
        const previousState = record.state as ReturnCaseState;
        if (!['requested', 'under_review', 'approved', 'evidence_review'].includes(previousState)) continue;
        const previousVersion = record.stateVersion;
        if (!Number.isSafeInteger(previousVersion) || (previousVersion as number) < 1) continue;
        const nextVersion = (previousVersion as number) + 1;
        const caseEventRef = returnDoc.ref.collection('events').doc(`v${nextVersion}`);
        const eligibility = Array.isArray(record.eligibility) ? record.eligibility.map((candidate) => {
          if (!candidate || typeof candidate !== 'object' || (candidate as ReturnDeliveryEvidence).shipmentId !== shipmentId) return candidate;
          return { ...(candidate as ReturnDeliveryEvidence), outcome: 'manual_review', reason: 'carrier_tracking_correction_requires_review', evaluatedAt: receivedAt };
        }) : record.eligibility;
        const caseEvent: ReturnAuditEvent = {
          actorUid: 'system:shiprocket-webhook', actorRole: 'system',
          previousState, nextState: 'evidence_review', previousVersion: previousVersion as number,
          nextVersion, reason: 'carrier_tracking_correction_requires_review', evidenceReference: eventId,
          createdAt: FieldValue.serverTimestamp(),
        };
        tx.update(returnDoc.ref, {
          state: 'evidence_review', stateVersion: nextVersion, eligibility,
          manualReviewEvidenceReference: eventId, updatedAt: FieldValue.serverTimestamp(),
        });
        tx.create(caseEventRef, caseEvent);
      }
      return 'accepted';
    });
    if (outcome === 'awb-changed') return NextResponse.json({ error: 'Unknown or changed AWB' }, { status: 404 });
    if (outcome === 'too-many-return-cases') return NextResponse.json({ error: 'Tracking correction requires manual return-case reconciliation.' }, { status: 503 });
    if (outcome === 'accepted' || outcome === 'duplicate') {
      try { await notifyShiprocketTrackingEvent(shipmentId, eventId); } catch { /* Carrier event remains authoritative if notification delivery is unavailable. */ }
      try {
        const affectedReturns = await adminDb.collection('returnRequests')
          .where('shipmentIds', 'array-contains', shipmentId).limit(201).get();
        await Promise.all(affectedReturns.docs
          .filter((record) => record.data().manualReviewEvidenceReference === eventId && Number.isSafeInteger(record.data().stateVersion))
          .map((record) => notifyReturnDecision(record.id, record.data().stateVersion)));
      } catch { /* Return-case evidence remains authoritative if notification recovery is unavailable. */ }
    }
    return NextResponse.json({ received: true, duplicate: outcome === 'duplicate' }, { status: 200 });
  } catch {
    // Do not emit provider payloads, AWBs, or customer data into logs.
    return NextResponse.json({ error: 'Tracking event could not be recorded' }, { status: 500 });
  }
}
