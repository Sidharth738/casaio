import { createHash, randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { createUnitClaimId } from '@/lib/shipments/parcel-model';
import { validateManualShipmentUpdate } from '@/lib/shipments/manual-shipping';
import type { Order } from '@/types';
import type { CasaioShipment, ShipmentStatus } from '@/types/shipment';
import { notifyManualShipmentRecorded } from '@/lib/notifications/customer-lifecycle';

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const { id } = await params;
  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }

  const shipmentRef = adminDb.collection('shipments').doc(id);
  const historyRef = shipmentRef.collection('history').doc(randomUUID());
  const recordedAt = new Date().toISOString();
  try {
    const result = await adminDb.runTransaction(async (tx) => {
      const shipmentSnap = await tx.get(shipmentRef);
      if (!shipmentSnap.exists) throw Object.assign(new Error('Shipment not found'), { status: 404 });
      const shipment = { id: shipmentSnap.id, ...shipmentSnap.data() } as CasaioShipment;
      if (shipment.manualOperations !== true) {
        throw Object.assign(new Error('Only shipments created for manual operations can be updated here'), { status: 409 });
      }
      if (shipment.reconciliationRequired === true) {
        throw Object.assign(new Error('Shipment is under carrier reconciliation; review and resolve that state before manual updates'), { status: 409 });
      }
      const parsed = validateManualShipmentUpdate(body, shipment.status);
      if (!parsed.ok) throw Object.assign(new Error(parsed.reason), { status: 400 });
      const input = parsed.value;
      if (shipment.updatedAt !== input.expectedUpdatedAt) {
        throw Object.assign(new Error('Shipment changed since it was opened. Refresh and review the latest details.'), { status: 409 });
      }
      const orderRef = adminDb.collection('orders').doc(shipment.orderId);
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists) throw Object.assign(new Error('Related order not found'), { status: 409 });
      const order = { id: orderSnap.id, ...orderSnap.data() } as Order;
      if (order.payment?.method !== 'razorpay' || order.payment.status !== 'captured' || order.payment.reconciliationRequired ||
          order.orderStatus === 'cancelled' || order.cancellationStatus === 'processing' || order.cancellationStatus === 'completed') {
        throw Object.assign(new Error('Only active orders with captured Razorpay payment can be updated'), { status: 409 });
      }
      const items = Array.isArray(order.items) ? order.items : [];
      const selected = shipment.itemIds.map((itemId) => items.find((item) => item.itemId === itemId));
      if (!shipment.itemIds.length || selected.some((item) => !item || item.sellerId !== shipment.supplierId ||
          !['packed', 'dispatched', 'shipped', 'out_for_delivery'].includes(item.fulfillmentStatus || ''))) {
        throw Object.assign(new Error('Shipment items or supplier association are no longer valid'), { status: 409 });
      }
      const totalUnits = selected.reduce((total, item) => total + (item?.quantity || 0), 0);
      if (!Number.isSafeInteger(totalUnits) || totalUnits < 1 || totalUnits > 30 ||
          selected.some((item) => !Number.isSafeInteger(item?.quantity) || (item?.quantity || 0) < 1)) {
        throw Object.assign(new Error('Shipment unit claims are invalid; contact support for review'), { status: 409 });
      }
      const claims = selected.flatMap((item) => Array.from({ length: item!.quantity }, (_, unitIndex) => ({
        itemId: item!.itemId!, unitIndex,
        ref: adminDb.collection('shipmentItemClaims').doc(createHash('sha256').update(createUnitClaimId(shipment.orderId, item!.itemId!, unitIndex)).digest('hex')),
      })));
      const lineClaims = shipment.itemIds.map((itemId) => adminDb.collection('shipmentItemClaims').doc(
        createHash('sha256').update(`${shipment.orderId}\0${itemId}`).digest('hex'),
      ));
      const claimSnaps = await Promise.all([...claims.map((claim) => tx.get(claim.ref)), ...lineClaims.map((ref) => tx.get(ref))]);
      if (claimSnaps.some((claim) => !claim.exists || claim.data()?.shipmentId !== shipment.id || claim.data()?.orderId !== shipment.orderId)) {
        throw Object.assign(new Error('Shipment unit ownership claim is missing or inconsistent'), { status: 409 });
      }

      const nextStatus = input.status as ShipmentStatus;
      const updated: CasaioShipment = {
        ...shipment,
        courierName: input.courierName,
        awbNumber: input.awbNumber,
        ...(input.trackingUrl ? { trackingUrl: input.trackingUrl } : {}),
        bookedAt: input.bookedAt,
        ...(input.dispatchAt ? { dispatchAt: input.dispatchAt } : {}),
        status: nextStatus,
        statusSource: 'manual_admin',
        ...(input.internalNote !== undefined ? { manualInternalNote: input.internalNote } : {}),
        updatedAt: recordedAt,
      };
      const previousState = {
        status: shipment.status,
        courierName: shipment.courierName || null,
        awbNumber: shipment.awbNumber || null,
        trackingUrl: shipment.trackingUrl || null,
        bookedAt: shipment.bookedAt || null,
        dispatchAt: shipment.dispatchAt || null,
        manualInternalNote: shipment.manualInternalNote || null,
      };
      tx.update(shipmentRef, {
        courierName: updated.courierName,
        awbNumber: updated.awbNumber,
        ...(updated.trackingUrl ? { trackingUrl: updated.trackingUrl } : {}),
        bookedAt: updated.bookedAt,
        ...(updated.dispatchAt ? { dispatchAt: updated.dispatchAt } : {}),
        status: updated.status,
        statusSource: 'manual_admin',
        ...(input.internalNote !== undefined ? { manualInternalNote: input.internalNote } : {}),
        updatedAt: recordedAt,
      });
      tx.create(historyRef, {
        action: 'manual_shipment_updated', actorId: admin.uid, timestamp: recordedAt,
        previousState,
        newState: {
          status: updated.status, courierName: updated.courierName, awbNumber: updated.awbNumber,
          trackingUrl: updated.trackingUrl || null, bookedAt: updated.bookedAt,
          dispatchAt: updated.dispatchAt || null,
          manualInternalNote: updated.manualInternalNote || null,
        },
      });
      return updated;
    });
    try { await notifyManualShipmentRecorded(id, historyRef.id); } catch { /* Shipment history remains authoritative. */ }
    return NextResponse.json({ shipment: result });
  } catch (error) {
    const e = error as { status?: number; message?: string };
    if (e.status === 409) {
      try {
        const latest = await shipmentRef.collection('history').orderBy('timestamp', 'desc').limit(1).get();
        const lastEvent = latest.docs[0];
        if (lastEvent) await notifyManualShipmentRecorded(id, lastEvent.id);
      } catch { /* A later shipment review can retry notification recovery. */ }
    }
    return NextResponse.json({ error: e.status ? e.message : 'Could not save manual shipment details' }, { status: e.status || 500 });
  }
}
