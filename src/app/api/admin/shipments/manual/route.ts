import { createHash, randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { createUnitClaimId, MAX_PARCELS_PER_SHIPMENT } from '@/lib/shipments/parcel-model';
import type { Order } from '@/types';

const RequestSchema = z.object({
  orderId: z.string().trim().min(1).max(150),
  itemIds: z.array(z.string().trim().min(1).max(150)).min(1).max(30),
}).strict();

export async function POST(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const parsed = RequestSchema.safeParse(body);
  if (!parsed.success || new Set(parsed.data?.itemIds || []).size !== parsed.data?.itemIds.length) {
    return NextResponse.json({ error: 'Choose one or more unique packed order items.' }, { status: 400 });
  }

  const { orderId, itemIds } = parsed.data;
  const orderRef = adminDb.collection('orders').doc(orderId);
  const shipmentRef = adminDb.collection('shipments').doc(randomUUID());
  const now = new Date().toISOString();
  const lineClaims = itemIds.map((itemId) => ({
    itemId,
    ref: adminDb.collection('shipmentItemClaims').doc(createHash('sha256').update(`${orderId}\0${itemId}`).digest('hex')),
  }));
  try {
    const shipment = await adminDb.runTransaction(async (tx) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists) throw Object.assign(new Error('Order not found'), { status: 404 });
      const order = { id: orderSnap.id, ...orderSnap.data() } as Order;
      if (order.payment?.method !== 'razorpay' || order.payment.status !== 'captured' || order.payment.reconciliationRequired ||
          order.orderStatus === 'cancelled' || order.cancellationStatus === 'processing' || order.cancellationStatus === 'completed') {
        throw Object.assign(new Error('Manual shipment records require an active order with persisted captured Razorpay payment'), { status: 409 });
      }
      const items = itemIds.map((itemId) => order.items?.find((item) => item.itemId === itemId));
      if (items.some((item) => !item || item.fulfillmentStatus !== 'packed' || !item.itemId || !item.sellerId)) {
        throw Object.assign(new Error('Every selected item must have a stable ID and be packed'), { status: 409 });
      }
      const suppliers = [...new Set(items.map((item) => item!.sellerId))];
      if (suppliers.length !== 1) throw Object.assign(new Error('A manual shipment may contain items from one supplier only'), { status: 400 });
      const supplierId = suppliers[0];
      const totalUnits = items.reduce((total, item) => total + (item?.quantity || 0), 0);
      if (!Number.isSafeInteger(totalUnits) || totalUnits < 1 || totalUnits > MAX_PARCELS_PER_SHIPMENT ||
          items.some((item) => !Number.isSafeInteger(item?.quantity) || (item?.quantity || 0) < 1)) {
        throw Object.assign(new Error(`Manual shipment selection must contain between 1 and ${MAX_PARCELS_PER_SHIPMENT} units`), { status: 400 });
      }
      const sellerRef = adminDb.collection('sellers').doc(supplierId);
      const supplierUserRef = adminDb.collection('users').doc(supplierId);
      const unitClaims = items.flatMap((item) => Array.from({ length: item!.quantity }, (_, unitIndex) => ({
        itemId: item!.itemId!, unitIndex,
        ref: adminDb.collection('shipmentItemClaims').doc(createHash('sha256').update(createUnitClaimId(orderId, item!.itemId!, unitIndex)).digest('hex')),
      })));
      const [sellerSnap, userSnap, ...claimSnaps] = await Promise.all([
        tx.get(sellerRef), tx.get(supplierUserRef),
        ...lineClaims.map((claim) => tx.get(claim.ref)),
        ...unitClaims.map((claim) => tx.get(claim.ref)),
      ]);
      if (!sellerSnap.exists || sellerSnap.data()?.status !== 'approved' || !userSnap.exists ||
          userSnap.data()?.status !== 'active' || userSnap.data()?.role !== 'seller') {
        throw Object.assign(new Error('An approved and active supplier is required'), { status: 409 });
      }
      if (claimSnaps.some((claim) => claim.exists)) {
        throw Object.assign(new Error('One or more selected items already belong to a shipment'), { status: 409 });
      }

      const record = {
        orderId,
        orderNumber: order.orderNumber || orderId,
        itemIds,
        supplierId,
        itemPackageSnapshots: items.map((item) => ({
          itemId: item!.itemId!,
          quantity: item!.quantity,
          ...(item!.packageDimensions ? { packageDimensions: { ...item!.packageDimensions } } : {}),
          ...(item!.packageDetailsUpdatedAt ? { packageDetailsUpdatedAt: item!.packageDetailsUpdatedAt } : {}),
          ...(item!.packagingProfileSnapshot ? { packagingProfileSnapshot: { ...item!.packagingProfileSnapshot } } : {}),
        })),
        status: 'draft' as const,
        manualOperations: true as const,
        statusSource: 'manual_admin' as const,
        createdAt: now,
        updatedAt: now,
        createdBy: admin.uid,
      };
      tx.create(shipmentRef, record);
      lineClaims.forEach(({ itemId, ref }) => tx.create(ref, {
        orderId, itemId, shipmentId: shipmentRef.id, supplierId, createdAt: now, claimType: 'legacy_line',
      }));
      unitClaims.forEach(({ itemId, unitIndex, ref }) => tx.create(ref, {
        orderId, itemId, unitIndex, shipmentId: shipmentRef.id, supplierId, createdAt: now, claimType: 'unit',
      }));
      tx.create(shipmentRef.collection('history').doc('manual-created'), {
        action: 'manual_shipment_created', actorId: admin.uid, timestamp: now,
        orderId, itemIds, supplierId, status: 'draft',
      });
      return { id: shipmentRef.id, ...record };
    });
    return NextResponse.json({ shipment }, { status: 201 });
  } catch (error) {
    const e = error as { status?: number; message?: string };
    return NextResponse.json({ error: e.status ? e.message : 'Could not create manual shipment record' }, { status: e.status || 500 });
  }
}
