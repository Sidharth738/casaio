import { NextRequest, NextResponse } from 'next/server';
import type { ReturnCaseState, ReturnReasonCode } from '@/types/returns';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { adminDateTime, projectAdminEligibility, RETURN_CASE_STATES, RETURN_REASON_CODES } from '@/lib/returns/admin-view';

function stateValue(value: unknown): ReturnCaseState {
  return RETURN_CASE_STATES.includes(value as ReturnCaseState) ? value as ReturnCaseState : 'evidence_review';
}

function safeTrackingUrl(value: unknown) {
  if (typeof value !== 'string') return undefined;
  try { return new URL(value).protocol === 'https:' ? value : undefined; } catch { return undefined; }
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ returnId: string }> }) {
  if (!await requireServerRole(request, ['admin'])) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const { returnId } = await params;
  if (!/^[a-f0-9]{64}$/.test(returnId)) return NextResponse.json({ error: 'Return request not found' }, { status: 404 });
  try {
    const ref = adminDb.collection('returnRequests').doc(returnId);
    const snapshot = await ref.get();
    if (!snapshot.exists) return NextResponse.json({ error: 'Return request not found' }, { status: 404 });
    const record = snapshot.data() || {};
    const orderId = typeof record.orderId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(record.orderId) ? record.orderId : '';
    const [itemsSnapshot, eventsSnapshot, orderSnapshot] = await Promise.all([
      ref.collection('items').get(),
      ref.collection('events').orderBy('nextVersion', 'asc').get(),
      orderId ? adminDb.collection('orders').doc(orderId).get() : Promise.resolve(null),
    ]);
    const order = orderSnapshot?.exists ? orderSnapshot.data() || {} : {};
    const orderItems = Array.isArray(order.items) ? order.items as Array<Record<string, unknown>> : [];
    const requestedItems = itemsSnapshot.docs.map((doc) => {
      const item = doc.data();
      const matchingOrderItem = orderItems.find((candidate) => candidate.itemId === item.orderItemId);
      const tracking = matchingOrderItem?.trackingDetails && typeof matchingOrderItem.trackingDetails === 'object'
        ? matchingOrderItem.trackingDetails as Record<string, unknown>
        : {};
      return {
        title: typeof item.title === 'string' ? item.title : 'Order item',
        variantSku: typeof item.variantSku === 'string' ? item.variantSku : undefined,
        unitIndex: Number.isSafeInteger(item.unitIndex) ? item.unitIndex : undefined,
        supplierId: typeof matchingOrderItem?.sellerId === 'string' ? matchingOrderItem.sellerId
          : typeof item.supplierId === 'string' ? item.supplierId : undefined,
        supplierName: typeof matchingOrderItem?.sellerStoreName === 'string' ? matchingOrderItem.sellerStoreName : undefined,
        shipmentId: typeof item.shipmentId === 'string' ? item.shipmentId : undefined,
        parcelId: typeof item.parcelId === 'string' ? item.parcelId : undefined,
        deliveryEvidence: projectAdminEligibility([item.deliveryEvidence])[0],
        supplierReportedDeliveredAt: adminDateTime(tracking.deliveredAt),
      };
    });
    const shipmentIds = [...new Set([
      ...(Array.isArray(record.shipmentIds) ? record.shipmentIds.filter((id): id is string => typeof id === 'string') : []),
      ...requestedItems.flatMap((item) => item.shipmentId ? [item.shipmentId] : []),
    ])].filter((id) => /^[A-Za-z0-9_-]{1,128}$/.test(id)).slice(0, 20);
    const shipments = await Promise.all(shipmentIds.map(async (id) => {
      const shipmentSnapshot = await adminDb.collection('shipments').doc(id).get();
      if (!shipmentSnapshot.exists) return { id, unavailable: true };
      const shipment = shipmentSnapshot.data() || {};
      return {
        id,
        status: typeof shipment.status === 'string' ? shipment.status : 'unknown',
        reconciliationRequired: shipment.reconciliationRequired === true,
        reconciliationResolutionReason: typeof shipment.reconciliationResolutionReason === 'string' ? shipment.reconciliationResolutionReason : undefined,
        carrierConfirmedDeliveredAt: adminDateTime(shipment.carrierConfirmedDeliveredAt),
        providerDeliveryTimestamp: typeof shipment.providerDeliveryTimestamp === 'string' ? shipment.providerDeliveryTimestamp : undefined,
        latestProviderEventAt: adminDateTime(shipment.latestProviderEventAt),
        awbNumber: typeof shipment.awbNumber === 'string' ? shipment.awbNumber : undefined,
        courierName: typeof shipment.courierName === 'string' ? shipment.courierName : undefined,
        trackingUrl: safeTrackingUrl(shipment.trackingUrl),
        parcels: Array.isArray(shipment.parcels) ? shipment.parcels.filter((parcel) => parcel && typeof parcel === 'object').map((parcel) => {
          const value = parcel as Record<string, unknown>;
          return {
            id: typeof value.id === 'string' ? value.id : undefined,
            unitIndex: Number.isSafeInteger(value.unitIndex) ? value.unitIndex : undefined,
            status: typeof value.status === 'string' ? value.status : 'unknown',
          };
        }) : [],
      };
    }));
    const customer = order.customerDetails && typeof order.customerDetails === 'object'
      ? order.customerDetails as Record<string, unknown> : {};
    const decision = record.decision && typeof record.decision === 'object' ? record.decision as Record<string, unknown> : null;
    const returnRequest = {
      id: snapshot.id,
      orderId,
      orderNumber: typeof record.orderNumber === 'string' ? record.orderNumber : orderId,
      state: stateValue(record.state),
      stateVersion: Number.isSafeInteger(record.stateVersion) ? record.stateVersion : 0,
      reasonCode: RETURN_REASON_CODES.includes(record.reasonCode as ReturnReasonCode) ? record.reasonCode as ReturnReasonCode : 'other',
      description: typeof record.description === 'string' ? record.description : undefined,
      createdAt: adminDateTime(record.createdAt),
      updatedAt: adminDateTime(record.updatedAt),
      eligibility: projectAdminEligibility(record.eligibility),
      decision: decision ? {
        state: decision.state === 'approved' || decision.state === 'rejected' ? decision.state : undefined,
        reason: typeof decision.reason === 'string' ? decision.reason : undefined,
        actorUid: typeof decision.actorUid === 'string' ? decision.actorUid : undefined,
        decidedAt: adminDateTime(decision.decidedAt),
      } : undefined,
    };
    const events = eventsSnapshot.docs.map((doc) => {
      const event = doc.data();
      return {
        eventId: doc.id,
        previousState: typeof event.previousState === 'string' ? event.previousState : null,
        nextState: stateValue(event.nextState),
        previousVersion: Number.isSafeInteger(event.previousVersion) ? event.previousVersion : 0,
        nextVersion: Number.isSafeInteger(event.nextVersion) ? event.nextVersion : 0,
        actorUid: typeof event.actorUid === 'string' ? event.actorUid : 'unknown',
        actorRole: typeof event.actorRole === 'string' ? event.actorRole : 'unknown',
        reason: typeof event.reason === 'string' ? event.reason : 'Audit reason unavailable',
        evidenceReference: typeof event.evidenceReference === 'string' ? event.evidenceReference : undefined,
        createdAt: adminDateTime(event.createdAt),
      };
    });
    return NextResponse.json({
      returnRequest,
      customer: {
        name: typeof customer.name === 'string' ? customer.name : 'Unavailable',
        email: typeof customer.email === 'string' ? customer.email : undefined,
        phone: typeof customer.phone === 'string' ? customer.phone : undefined,
      },
      items: requestedItems,
      shipments,
      events,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Return request could not be loaded.' }, { status: 503 });
  }
}
