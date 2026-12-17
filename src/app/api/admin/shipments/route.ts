import { createHash, randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { validateShipmentDraft } from '@/lib/shipments/draft-validation';
import { buildShipmentParcels, createUnitClaimId, getParcelPackageSnapshot, getShipmentParcelView } from '@/lib/shipments/parcel-model';
import { getShipmentReadiness } from '@/lib/shipments/shipment-readiness';
import { getShiprocketMpsCapability } from '@/lib/shiprocket/mps-capability';
import { validateVerifiedPickupMapping } from '@/lib/shipments/pickup-mapping';
import type { Order, SupplierPickupMapping } from '@/types';
import type { CasaioShipment } from '@/types/shipment';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const [snapshot, orders] = await Promise.all([
    adminDb.collection('shipments').orderBy('createdAt', 'desc').limit(100).get(),
    adminDb.collection('orders').where('payment.status', '==', 'captured').limit(200).get(),
  ]);
  const eligibleOrders = await Promise.all(orders.docs.map(async (doc) => {
    const order = doc.data();
    if (order.payment?.method !== 'razorpay' || order.payment?.reconciliationRequired || order.orderStatus === 'cancelled' ||
        order.cancellationStatus === 'processing' || order.cancellationStatus === 'completed') return null;
    const items = Array.isArray(order.items) ? order.items : [];
    const packed = items.filter((item) => item?.itemId && item.fulfillmentStatus === 'packed' && typeof item.sellerId === 'string');
    const available = await Promise.all(packed.map(async (item) => {
      const claimId = createHash('sha256').update(`${doc.id}\0${item.itemId}`).digest('hex');
      const claim = await adminDb.collection('shipmentItemClaims').doc(claimId).get();
      return claim.exists
        ? null
        : { itemId: item.itemId, title: item.title, supplierId: item.sellerId, quantity: item.quantity, packageReady: Boolean(getParcelPackageSnapshot(item)) };
    }));
    return available.some(Boolean) ? { orderId: doc.id, orderNumber: order.orderNumber || doc.id, items: available.filter(Boolean) } : null;
  }));
  const shipmentRows = await Promise.all(snapshot.docs.map(async (doc) => {
    const shipment = { id: doc.id, ...doc.data() } as CasaioShipment;
    const [orderSnap, mappingSnap] = await Promise.all([
      adminDb.collection('orders').doc(shipment.orderId).get(),
      adminDb.collection('supplierPickupMappings').doc(shipment.supplierId).get(),
    ]);
    const order = orderSnap.exists ? { id: orderSnap.id, ...orderSnap.data() } as Order : null;
    const mapping = mappingSnap.exists ? { id: mappingSnap.id, ...mappingSnap.data() } as SupplierPickupMapping : null;
    const parcelViews = getShipmentParcelView(shipment, order);
    return {
      ...shipment,
      parcels: parcelViews,
      providerCapabilityStatus: parcelViews.length > 1 ? getShiprocketMpsCapability().status : shipment.providerCapabilityStatus,
      readiness: getShipmentReadiness(order, shipment, mapping),
    };
  }));
  return NextResponse.json({
    shipments: shipmentRows,
    eligibleOrders: eligibleOrders.filter(Boolean),
  }, { headers: { 'Cache-Control': 'no-store' } });
}

/** Creates an internal shipment draft only; no Shiprocket order or AWB is created here. */
export async function POST(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  let body: { orderId?: unknown; itemIds?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
  const itemIds = Array.isArray(body.itemIds) && body.itemIds.every((id) => typeof id === 'string')
    ? body.itemIds.map((id: string) => id.trim()) : [];
  if (!orderId || orderId.length > 150 || itemIds.length === 0 || itemIds.length > 50 ||
      new Set(itemIds).size !== itemIds.length || itemIds.some((id) => !id || id.length > 150)) {
    return NextResponse.json({ error: 'Order and one or more valid item IDs are required' }, { status: 400 });
  }
  const orderRef = adminDb.collection('orders').doc(orderId);
  const shipmentRef = adminDb.collection('shipments').doc(randomUUID());
  const now = new Date().toISOString();
  const lineClaims = itemIds.map((itemId) => ({ itemId, ref: adminDb.collection('shipmentItemClaims').doc(createHash('sha256').update(`${orderId}\0${itemId}`).digest('hex')) }));
  try {
    const shipment = await adminDb.runTransaction(async (tx) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists) throw Object.assign(new Error('Order not found'), { status: 404 });
      const order = { id: orderSnap.id, ...orderSnap.data() } as Order;
      const validation = validateShipmentDraft(order, itemIds);
      if (!validation.ok) throw Object.assign(new Error(validation.reason), { status: 409 });
      const supplierId = validation.supplierId;
      const mappingRef = adminDb.collection('supplierPickupMappings').doc(supplierId);
      const sellerRef = adminDb.collection('sellers').doc(supplierId);
      const userRef = adminDb.collection('users').doc(supplierId);
      const unitClaims = validation.items.flatMap((item) => Array.from({ length: item.quantity }, (_, unitIndex) => ({
        itemId: item.itemId!,
        unitIndex,
        ref: adminDb.collection('shipmentItemClaims').doc(createHash('sha256').update(createUnitClaimId(orderId, item.itemId!, unitIndex)).digest('hex')),
      })));
      const [mappingSnap, sellerSnap, userSnap, ...claimSnaps] = await Promise.all([
        tx.get(mappingRef), tx.get(sellerRef), tx.get(userRef),
        ...lineClaims.map((claim) => tx.get(claim.ref)),
        ...unitClaims.map((claim) => tx.get(claim.ref)),
      ]);
      const pickupSnapshot = validateVerifiedPickupMapping(
        mappingSnap.data(),
        mappingSnap.id,
        supplierId,
      );
      if (!sellerSnap.exists || sellerSnap.data()?.status !== 'approved' ||
          !userSnap.exists || userSnap.data()?.status !== 'active' || userSnap.data()?.role !== 'seller') {
        throw Object.assign(new Error('An approved and active supplier is required'), { status: 409 });
      }
      if (!pickupSnapshot) {
        throw Object.assign(new Error('An active, verified pickup mapping with a valid supplier address and PIN is required'), { status: 409 });
      }
      if (claimSnaps.some((snap) => snap.exists)) throw Object.assign(new Error('One or more product units already belong to a shipment'), { status: 409 });
      const parcels = buildShipmentParcels(validation.items, supplierId, now, randomUUID);
      if (!parcels) throw Object.assign(new Error('Shipment parcels exceed the configured count or weight safety limits'), { status: 409 });
      const record = {
        orderId,
        orderNumber: order.orderNumber,
        itemIds,
        supplierId,
        parcels: parcels.parcels,
        ...(parcels.parcels.length > 1 ? { providerCapabilityStatus: getShiprocketMpsCapability().status } : {}),
        ...(order.shippingAddress ? { destinationAddressSnapshot: {
          name: order.customerDetails?.name || order.shippingAddress.fullName,
          email: order.customerDetails?.email || '',
          phone: order.customerDetails?.phone || order.shippingAddress.phoneNumber,
          address: order.shippingAddress.addressLine1,
          ...(order.shippingAddress.addressLine2 ? { address2: order.shippingAddress.addressLine2 } : {}),
          city: order.shippingAddress.city,
          state: order.shippingAddress.state,
          country: order.shippingAddress.country,
          postalCode: order.shippingAddress.postalCode,
        } } : {}),
        pickupMappingId: pickupSnapshot.pickupMappingId,
        pickupMappingVersion: pickupSnapshot.pickupMappingVersion,
        pickupLocationName: pickupSnapshot.pickupLocationName,
        pickupLocationId: pickupSnapshot.pickupLocationId,
        pickupAddressSnapshot: pickupSnapshot.pickupAddressSnapshot,
        itemPackageSnapshots: validation.items.map((item) => ({
          itemId: item.itemId!,
          quantity: item.quantity,
          ...(item.packageDimensions ? { packageDimensions: { ...item.packageDimensions } } : {}),
          ...(item.packageDetailsUpdatedAt ? { packageDetailsUpdatedAt: item.packageDetailsUpdatedAt } : {}),
          ...(item.packagingProfileSnapshot ? { packagingProfileSnapshot: { ...item.packagingProfileSnapshot } } : {}),
        })),
        status: 'draft',
        createdAt: now,
        updatedAt: now,
        createdBy: admin.uid,
      };
      tx.create(shipmentRef, record);
      lineClaims.forEach(({ itemId, ref }) => tx.create(ref, { orderId, itemId, shipmentId: shipmentRef.id, supplierId, createdAt: now, claimType: 'legacy_line' }));
      unitClaims.forEach(({ itemId, unitIndex, ref }) => tx.create(ref, { orderId, itemId, unitIndex, shipmentId: shipmentRef.id, supplierId, createdAt: now, claimType: 'unit' }));
      tx.create(shipmentRef.collection('history').doc('created'), {
        action: 'draft_created', actorId: admin.uid, timestamp: now,
        parcelIds: parcels.parcels.map((parcel) => parcel.id), itemIds,
      });
      return record;
    });
    return NextResponse.json({ shipment: { id: shipmentRef.id, ...shipment } }, { status: 201 });
  } catch (error) {
    const e = error as { status?: number; message?: string };
    return NextResponse.json({ error: e.status ? e.message : 'Could not create shipment draft' }, { status: e.status || 500 });
  }
}
