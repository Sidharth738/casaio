import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import type { CasaioShipment } from '@/types/shipment';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });

  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const requestBody = body && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {};
  const reason = typeof requestBody.reason === 'string' ? requestBody.reason.trim() : '';
  const expectedUpdatedAt = typeof requestBody.expectedUpdatedAt === 'string'
    ? requestBody.expectedUpdatedAt.trim()
    : '';
  if (reason.length < 10 || reason.length > 1000 || !expectedUpdatedAt) {
    return NextResponse.json({ error: 'Provide the expected shipment version and a reconciliation reason between 10 and 1000 characters' }, { status: 400 });
  }

  const { id } = await params;
  const shipmentRef = adminDb.collection('shipments').doc(id);
  const historyRef = shipmentRef.collection('history').doc(randomUUID());
  const timestamp = new Date().toISOString();
  try {
    const outcome = await adminDb.runTransaction(async (tx) => {
      const shipmentSnap = await tx.get(shipmentRef);
      if (!shipmentSnap.exists) throw Object.assign(new Error('Shipment not found'), { status: 404 });
      const shipment = shipmentSnap.data() as CasaioShipment;
      if (shipment.reconciliationRequired !== true) {
        throw Object.assign(new Error('Shipment has no pending reconciliation'), { status: 409 });
      }
      if (shipment.updatedAt !== expectedUpdatedAt) {
        throw Object.assign(new Error('Shipment changed after it was loaded; review the latest carrier state before reconciling'), { status: 409 });
      }
      const previousState = {
        status: shipment.status,
        reconciliationRequired: true,
        ...(shipment.carrierConfirmedDeliveredAt ? { carrierConfirmedDeliveredAt: shipment.carrierConfirmedDeliveredAt } : {}),
        ...(shipment.providerDeliveryTimestamp ? { providerDeliveryTimestamp: shipment.providerDeliveryTimestamp } : {}),
        ...(shipment.latestProviderEventAt ? { latestProviderEventAt: shipment.latestProviderEventAt } : {}),
      };
      tx.update(shipmentRef, {
        reconciliationRequired: false,
        reconciliationResolvedAt: timestamp,
        reconciliationResolvedBy: admin.uid,
        reconciliationResolutionReason: reason,
        updatedAt: timestamp,
      });
      tx.create(historyRef, {
        action: 'reconciliation_cleared',
        actorId: admin.uid,
        timestamp,
        reason,
        previousState,
      });
      return { reconciliationRequired: false };
    });
    return NextResponse.json(outcome);
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 404 || status === 409) {
      return NextResponse.json({ error: (error as Error).message }, { status });
    }
    return NextResponse.json({ error: 'Shipment reconciliation could not be recorded' }, { status: 500 });
  }
}
