import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { shiprocketClient } from '@/lib/shiprocket/client';
import { validateSupplierPickupLocation } from '@/lib/shipments/pickup-mapping';
import type { SupplierPickupMapping } from '@/types';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const [mappings, sellers] = await Promise.all([
    adminDb.collection('supplierPickupMappings').get(),
    adminDb.collection('sellers').where('status', '==', 'approved').get(),
  ]);
  return NextResponse.json({
    mappings: mappings.docs.map((doc) => {
      const mapping = doc.data();
      return { id: doc.id, supplierId: mapping.supplierId, pickupLocationId: mapping.pickupLocationId, pickupLocationName: mapping.pickupLocationName, status: mapping.status };
    }),
    suppliers: sellers.docs.map((doc) => ({ id: doc.id, storeName: doc.data().storeName || 'Supplier' })),
  }, { headers: { 'Cache-Control': 'no-store' } });
}

/** Admin-initiated verification against existing Shiprocket pickup locations; this never registers one. */
export async function POST(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  let body: { supplierId?: unknown; pickupLocationId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const supplierId = typeof body.supplierId === 'string' ? body.supplierId.trim() : '';
  const pickupLocationId = typeof body.pickupLocationId === 'string' || typeof body.pickupLocationId === 'number'
    ? String(body.pickupLocationId).trim() : '';
  if (!supplierId || !pickupLocationId || supplierId.length > 150 || pickupLocationId.length > 100) {
    return NextResponse.json({ error: 'Supplier and existing pickup location ID are required' }, { status: 400 });
  }

  try {
    const [sellerSnap, userSnap, response] = await Promise.all([
      adminDb.collection('sellers').doc(supplierId).get(),
      adminDb.collection('users').doc(supplierId).get(),
      shiprocketClient.getPickupLocations(),
    ]);
    if (!sellerSnap.exists || sellerSnap.data()?.status !== 'approved' || !userSnap.exists ||
        userSnap.data()?.status !== 'active' || userSnap.data()?.role !== 'seller') {
      return NextResponse.json({ error: 'Supplier must be approved and active' }, { status: 409 });
    }
    const collection = Array.isArray(response.data) ? response.data : Array.isArray(response) ? response : [];
    const providerLocation = collection.find((entry) => entry && typeof entry === 'object' &&
      String((entry as Record<string, unknown>).id) === pickupLocationId) as Record<string, unknown> | undefined;
    const providerStatus = String(providerLocation?.status ?? '').trim().toLowerCase();
    if (!providerLocation || Number(providerLocation.phone_verified) !== 1 || !['active', '1', 'true'].includes(providerStatus)) {
      return NextResponse.json({ error: 'Pickup location was not found or is not verified and active in Shiprocket' }, { status: 409 });
    }

    const seller = sellerSnap.data()!;
    const locationName = typeof providerLocation.pickup_location === 'string' ? providerLocation.pickup_location : '';
    const addressSnapshot = validateSupplierPickupLocation(seller as Parameters<typeof validateSupplierPickupLocation>[0], providerLocation);
    if (!locationName || !addressSnapshot) {
      return NextResponse.json({ error: 'Pickup location does not match the approved supplier business address; verify it manually' }, { status: 409 });
    }

    const mappingRef = adminDb.collection('supplierPickupMappings').doc(supplierId);
    const now = new Date().toISOString();
    const mapping: Omit<SupplierPickupMapping, 'id' | 'configurationVersion'> = {
      supplierId,
      pickupLocationId,
      pickupLocationName: locationName,
      status: 'active',
      addressSnapshot,
      shiprocketVerifiedAt: now,
      verifiedBy: admin.uid,
      createdAt: now,
      updatedAt: now,
    };
    const eventRef = mappingRef.collection('history').doc(randomUUID());
    const configurationVersion = await adminDb.runTransaction(async (tx) => {
      const old = await tx.get(mappingRef);
      const oldVersion = old.data()?.configurationVersion;
      const nextVersion = (Number.isSafeInteger(oldVersion) && oldVersion >= 0 ? oldVersion : 0) + 1;
      tx.set(mappingRef, { ...mapping, configurationVersion: nextVersion, createdAt: old.data()?.createdAt || now });
      tx.create(eventRef, { action: old.exists ? 'verified_or_updated' : 'verified', actorId: admin.uid, timestamp: now, pickupLocationId, configurationVersion: nextVersion });
      return nextVersion;
    });
    return NextResponse.json({ mapping: { id: supplierId, ...mapping, configurationVersion } });
  } catch (error) {
    // Shiprocket/provider errors are intentionally sanitized.
    const status = (error as { code?: string })?.code === 'configuration' ? 503 : 502;
    return NextResponse.json({ error: status === 503 ? 'Shiprocket credentials are not configured' : 'Could not verify pickup location' }, { status });
  }
}
