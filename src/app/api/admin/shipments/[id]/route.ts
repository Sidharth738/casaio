import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { validateMeasuredParcel, MAX_SHIPMENT_GROSS_WEIGHT_KG } from '@/lib/shipments/parcel-model';
import type { Order, SupplierPickupMapping } from '@/types';
import type { CasaioShipment, ShipmentParcel } from '@/types/shipment';

const MeasurementRequestSchema = z.object({
  parcelId: z.string().min(1).max(150),
  measuredPackage: z.object({
    weightKg: z.number().finite().positive(),
    lengthCm: z.number().finite().positive(),
    widthCm: z.number().finite().positive(),
    heightCm: z.number().finite().positive(),
    includesPackagingMaterial: z.literal(true),
  }).strict(),
}).strict();

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const { id } = await params;
  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const parsed = MeasurementRequestSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: 'Enter positive dimensions and gross weight, and confirm packaging material is included.' }, { status: 400 });

  const shipmentRef = adminDb.collection('shipments').doc(id);
  const historyRef = shipmentRef.collection('history').doc(randomUUID());
  const measuredAt = new Date().toISOString();
  try {
    const result = await adminDb.runTransaction(async (tx) => {
      const shipmentSnap = await tx.get(shipmentRef);
      if (!shipmentSnap.exists) throw Object.assign(new Error('Shipment draft not found'), { status: 404 });
      const shipment = { id: shipmentSnap.id, ...shipmentSnap.data() } as CasaioShipment;
      if (shipment.status !== 'draft' || shipment.shiprocketOrderId || shipment.awbNumber || !Array.isArray(shipment.parcels)) {
        throw Object.assign(new Error('Only new internal parcel drafts can be measured. Ambiguous legacy shipment packages remain read-only.'), { status: 409 });
      }
      const matching = shipment.parcels.filter((parcel) => parcel.id === parsed.data.parcelId);
      if (matching.length !== 1) throw Object.assign(new Error('Parcel not found in this shipment'), { status: 404 });
      const parcel = matching[0];
      const orderRef = adminDb.collection('orders').doc(shipment.orderId);
      const mappingRef = adminDb.collection('supplierPickupMappings').doc(shipment.supplierId);
      const sellerRef = adminDb.collection('sellers').doc(shipment.supplierId);
      const supplierUserRef = adminDb.collection('users').doc(shipment.supplierId);
      const [orderSnap, mappingSnap, sellerSnap, supplierUserSnap] = await Promise.all([
        tx.get(orderRef), tx.get(mappingRef), tx.get(sellerRef), tx.get(supplierUserRef),
      ]);
      if (!orderSnap.exists) throw Object.assign(new Error('Order not found'), { status: 409 });
      const order = { id: orderSnap.id, ...orderSnap.data() } as Order;
      const orderItem = order.items?.find((item) => item.itemId === parcel.orderItemId);
      if (order.payment?.method !== 'razorpay' || order.payment.status !== 'captured' || order.payment.reconciliationRequired ||
          order.orderStatus === 'cancelled' || order.cancellationStatus === 'completed' ||
          orderItem?.fulfillmentStatus !== 'packed' || orderItem.sellerId !== shipment.supplierId ||
          parcel.supplierId !== shipment.supplierId) {
        throw Object.assign(new Error('Parcel measurement requires a packed item from this supplier on an active captured Razorpay order'), { status: 409 });
      }
      if (!sellerSnap.exists || sellerSnap.data()?.status !== 'approved' || !supplierUserSnap.exists ||
          supplierUserSnap.data()?.status !== 'active' || supplierUserSnap.data()?.role !== 'seller') {
        throw Object.assign(new Error('The supplier is no longer approved and active'), { status: 409 });
      }
      const mapping = mappingSnap.data() as SupplierPickupMapping | undefined;
      if (!mappingSnap.exists || mapping?.supplierId !== shipment.supplierId || mapping.status !== 'active' ||
          !mapping.shiprocketVerifiedAt || mapping.pickupLocationId !== shipment.pickupLocationId ||
          (shipment.pickupMappingVersion !== undefined && mapping.configurationVersion !== shipment.pickupMappingVersion)) {
        throw Object.assign(new Error('The shipment pickup mapping changed or is no longer verified; review the draft before measuring'), { status: 409 });
      }
      const minimumPackageWeight = parcel.packageSnapshot.source === 'product_package_details'
        ? parcel.packageSnapshot.packageDimensions.weightKg
        : parcel.packageSnapshot.contentsWeightKg;
      const checked = validateMeasuredParcel(parsed.data.measuredPackage, minimumPackageWeight);
      if (!checked.valid) throw Object.assign(new Error(checked.reason), { status: 400 });
      const totalMeasuredWeight = shipment.parcels.reduce((sum, entry) =>
        sum + (entry.id === parcel.id ? checked.value.weightKg : entry.measuredPackage?.weightKg || 0), 0);
      if (totalMeasuredWeight > MAX_SHIPMENT_GROSS_WEIGHT_KG) {
        throw Object.assign(new Error('Measured shipment weight exceeds Casaio’s internal safety limit'), { status: 400 });
      }
      const measuredPackage = { ...checked.value, measuredAt, measuredBy: admin.uid };
      const updatedParcel: ShipmentParcel = { ...parcel, measuredPackage, status: 'measured', updatedAt: measuredAt };
      const parcels = shipment.parcels.map((entry) => entry.id === parcel.id ? updatedParcel : entry);
      tx.update(shipmentRef, { parcels, updatedAt: measuredAt });
      tx.create(historyRef, {
        action: 'parcel_measured', actorId: admin.uid, timestamp: measuredAt,
        parcelId: parcel.id, orderItemId: parcel.orderItemId, unitIndex: parcel.unitIndex,
        previousMeasurement: parcel.measuredPackage || null,
        measuredPackage,
      });
      return { ...shipment, parcels, updatedAt: measuredAt, id };
    });
    return NextResponse.json({ shipment: result });
  } catch (error) {
    const e = error as { status?: number; message?: string };
    return NextResponse.json({ error: e.status ? e.message : 'Could not save parcel measurements' }, { status: e.status || 500 });
  }
}
