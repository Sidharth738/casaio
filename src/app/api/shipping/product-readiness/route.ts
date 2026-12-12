import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import {
  getProductShippingReadiness,
  getSupplierShippingEligibilityIssues,
} from '@/lib/shipping/product-readiness';

export const runtime = 'nodejs';

/** Returns only sanitized readiness codes; customer and supplier financial data is not exposed. */
export async function GET(request: NextRequest) {
  const user = await requireServerRole(request, ['seller', 'admin']);
  if (!user) return NextResponse.json({ error: 'Seller or admin access required' }, { status: 403 });

  try {
    const productsSnapshot = user.role === 'admin'
      ? await adminDb.collection('products').get()
      : await adminDb.collection('products').where('sellerId', '==', user.uid).get();
    const productDocuments = productsSnapshot.docs;
    const supplierIds = [...new Set(productDocuments
      .map((doc) => doc.data().sellerId)
      .filter((value): value is string => typeof value === 'string' && value.length > 0))];

    const [privateDocuments, sellerDocuments, userDocuments, mappingDocuments] = await Promise.all([
      Promise.all(productDocuments.map((doc) => adminDb.collection('productPrivate').doc(doc.id).get())),
      Promise.all(supplierIds.map((id) => adminDb.collection('sellers').doc(id).get())),
      Promise.all(supplierIds.map((id) => adminDb.collection('users').doc(id).get())),
      Promise.all(supplierIds.map((id) => adminDb.collection('supplierPickupMappings').doc(id).get())),
    ]);

    const sellersById = new Map(supplierIds.map((id, index) => [id, sellerDocuments[index]]));
    const usersById = new Map(supplierIds.map((id, index) => [id, userDocuments[index]]));
    const mappingsById = new Map(supplierIds.map((id, index) => [id, mappingDocuments[index]]));
    const readiness: Record<string, { status: string; reasons: string[]; packageDetailsComplete: boolean }> = {};

    for (let index = 0; index < productDocuments.length; index += 1) {
      const productDocument = productDocuments[index];
      const product = productDocument.data();
      const supplierId = typeof product.sellerId === 'string' ? product.sellerId : '';
      const seller = supplierId ? sellersById.get(supplierId) : undefined;
      const supplierUser = supplierId ? usersById.get(supplierId) : undefined;
      const mapping = supplierId ? mappingsById.get(supplierId) : undefined;
      const supplierIssues = supplierId
        ? getSupplierShippingEligibilityIssues(
            supplierId,
            seller?.exists ? seller.data() : null,
            supplierUser?.exists ? supplierUser.data() : null,
            mapping?.exists ? mapping.id : null,
            mapping?.exists ? mapping.data() : null,
          )
        : ['seller_record_missing' as const];
      const packageRecord = privateDocuments[index].data();
      const result = getProductShippingReadiness({
        productStatus: product.status,
        packageDimensions: packageRecord?.packageDimensions,
        packageDetailsUpdatedAt: packageRecord?.packageDetailsUpdatedAt,
        supplierIssues,
      });
      readiness[productDocument.id] = result;
    }

    return NextResponse.json({ readiness }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Product shipping readiness lookup failed', {
      code: typeof (error as { code?: unknown } | null)?.code === 'string'
        ? (error as { code: string }).code
        : undefined,
    });
    return NextResponse.json({ error: 'Shipping readiness is temporarily unavailable.' }, { status: 503 });
  }
}
