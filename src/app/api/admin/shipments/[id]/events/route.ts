import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const { id } = await params;
  const shipment = await adminDb.collection('shipments').doc(id).get();
  if (!shipment.exists) return NextResponse.json({ error: 'Shipment not found' }, { status: 404 });
  const events = await shipment.ref.collection('events').orderBy('receivedAt', 'desc').limit(100).get();
  const history = await shipment.ref.collection('history').orderBy('timestamp', 'desc').limit(100).get();
  return NextResponse.json({ events: events.docs.map((doc) => {
    const event = doc.data();
    return {
      id: doc.id,
      receivedAt: event.receivedAt,
      providerEventTime: event.providerEventTime,
      currentStatus: event.currentStatus,
      shipmentStatus: event.shipmentStatus,
      shipmentStatusId: event.shipmentStatusId,
      appliedToShipment: event.appliedToShipment,
      ignoredReason: event.ignoredReason,
    };
  }), history: history.docs.map((doc) => {
    const event = doc.data();
    const previousState = event.previousState && typeof event.previousState === 'object' && !Array.isArray(event.previousState)
      ? event.previousState as Record<string, unknown>
      : undefined;
    return {
      id: doc.id,
      action: event.action,
      actorId: event.actorId,
      timestamp: event.timestamp,
      parcelId: event.parcelId,
      orderItemId: event.orderItemId,
      unitIndex: event.unitIndex,
      previousMeasurement: event.previousMeasurement,
      measuredPackage: event.measuredPackage,
      newState: event.newState,
      manualInternalNote: event.manualInternalNote,
      ...(typeof event.reason === 'string' ? { reason: event.reason } : {}),
      ...(previousState ? {
        previousState: {
          ...(typeof previousState.status === 'string' ? { status: previousState.status } : {}),
          ...(typeof previousState.courierName === 'string' ? { courierName: previousState.courierName } : {}),
          ...(typeof previousState.awbNumber === 'string' ? { awbNumber: previousState.awbNumber } : {}),
          ...(typeof previousState.trackingUrl === 'string' ? { trackingUrl: previousState.trackingUrl } : {}),
          ...(typeof previousState.bookedAt === 'string' ? { bookedAt: previousState.bookedAt } : {}),
          ...(typeof previousState.dispatchAt === 'string' ? { dispatchAt: previousState.dispatchAt } : {}),
          ...(typeof previousState.manualInternalNote === 'string' ? { manualInternalNote: previousState.manualInternalNote } : {}),
          ...(typeof previousState.reconciliationRequired === 'boolean' ? { reconciliationRequired: previousState.reconciliationRequired } : {}),
          ...(typeof previousState.carrierConfirmedDeliveredAt === 'string' ? { carrierConfirmedDeliveredAt: previousState.carrierConfirmedDeliveredAt } : {}),
          ...(typeof previousState.providerDeliveryTimestamp === 'string' ? { providerDeliveryTimestamp: previousState.providerDeliveryTimestamp } : {}),
          ...(typeof previousState.latestProviderEventAt === 'string' ? { latestProviderEventAt: previousState.latestProviderEventAt } : {}),
        },
      } : {}),
    };
  }) }, { headers: { 'Cache-Control': 'no-store' } });
}
