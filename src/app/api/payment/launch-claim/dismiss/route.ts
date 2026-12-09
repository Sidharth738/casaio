import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerUser } from '@/lib/firebase/server-auth';
import { getCheckoutLaunchClaimRef } from '@/lib/payment/attempts';
import type { CheckoutLaunchClaim } from '@/lib/payment/checkout-launch-claim-state';

export const runtime = 'nodejs';

/**
 * A browser dismissal is not proof that an already-authorized Checkout can no
 * longer complete. Keep this endpoint as a read-only acknowledgement for
 * existing clients; it deliberately never releases or resets the claim.
 */
export async function POST(request: NextRequest) {
  try {
    const user = await requireServerUser(request);
    if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    const body = await request.json();
    const orderId = body?.orderId;
    const claimId = body?.claimId;
    if (typeof orderId !== 'string' || orderId.length < 1 || orderId.length > 150 ||
        typeof claimId !== 'string' || !/^[0-9a-f-]{36}$/i.test(claimId)) {
      return NextResponse.json({ error: 'A valid order and launch claim are required.' }, { status: 400 });
    }

    const [orderSnap, claimSnap] = await Promise.all([
      adminDb.collection('orders').doc(orderId).get(),
      getCheckoutLaunchClaimRef(orderId).get(),
    ]);
    const order = orderSnap.data();
    const claim = claimSnap.data() as Partial<CheckoutLaunchClaim> | undefined;
    if (!orderSnap.exists || order?.customerId !== user.uid) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }
    if (!claimSnap.exists || claim?.claimId !== claimId || claim.orderId !== orderId || claim.userId !== user.uid) {
      return NextResponse.json({ error: 'Payment claim could not be confirmed.' }, {
        status: 409,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    return NextResponse.json({
      released: false,
      statusRefreshRequired: true,
      message: 'Checkout was closed. Payment remains pending reconciliation; do not pay again. Refresh status or contact support if it remains unresolved.',
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({
      error: 'Checkout was closed, but payment status could not be confirmed. Do not pay again; refresh status or contact support if it remains unresolved.',
      code: 'checkout_launch_status_unknown',
    }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
