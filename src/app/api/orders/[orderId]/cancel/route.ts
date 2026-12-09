import { NextRequest, NextResponse } from 'next/server';
import { requireServerUser } from '@/lib/firebase/server-auth';
import { processOnlineCancellation } from '@/lib/orders/cancellation-refund';
import { processCodCancellation } from '@/lib/orders/cancellation-cod';
import { RazorpayConfigurationError } from '@/lib/payment/razorpay-config-core';

export async function POST(request: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  try {
    const user = await requireServerUser(request);
    if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    const { orderId } = await params;
    const onlineResult = await processOnlineCancellation(orderId, user.uid);
    if (onlineResult) return onlineResult;
    return processCodCancellation(orderId, user.uid);
  } catch (error: unknown) {
    if (error instanceof RazorpayConfigurationError) {
      return NextResponse.json({ error: 'Payment configuration is invalid' }, { status: 503 });
    }
    console.error('Order cancellation failed');
    return NextResponse.json({ error: 'Failed to cancel order' }, { status: 500 });
  }
}