import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import type { OrderStatus } from '@/types';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { validateAdminOrderStatusOverride } from '@/lib/orders/admin-status-override';

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ orderId: string }> }
) {
  try {
    if (!await requireServerRole(req, ['admin'])) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    const { orderId } = await params;
    const body = await req.json();
    const { orderStatus, note } = body as {
      orderStatus: OrderStatus;
      note?: string;
    };

    if (!orderStatus) {
      return NextResponse.json({ error: 'Order status is required' }, { status: 400 });
    }

    const orderRef = adminDb.collection('orders').doc(orderId);
    const result = await adminDb.runTransaction(async (transaction) => {
      const snap = await transaction.get(orderRef);
      if (!snap.exists) return { kind: 'not_found' as const };
      const orderData = snap.data() || {};
      if (orderData.cancellationStatus === 'processing') return { kind: 'workflow_locked' as const };
      const validation = validateAdminOrderStatusOverride(orderData.orderStatus, orderStatus, orderData.items);
      if (!validation.allowed) return { kind: validation.reason };
      if (orderData.orderStatus === orderStatus) return { kind: 'unchanged' as const };

      const now = new Date().toISOString();
      transaction.update(orderRef, {
        orderStatus,
        statusTimeline: [
          ...(Array.isArray(orderData.statusTimeline) ? orderData.statusTimeline : []),
          {
            status: orderStatus,
            timestamp: now,
            note: typeof note === 'string' && note.trim()
              ? note.trim().slice(0, 1000)
              : `Admin status correction: Order status set to "${orderStatus}".`,
            updatedBy: 'admin',
          },
        ],
        updatedAt: now,
      });
      return { kind: 'updated' as const };
    });

    if (result.kind === 'not_found') return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    if (result.kind === 'workflow_controlled') {
      return NextResponse.json({ error: 'Cancellation and delivery must be recorded through their authoritative workflows.' }, { status: 409 });
    }
    if (result.kind === 'terminal_order') {
      return NextResponse.json({ error: 'Terminal order states cannot be changed through generic status correction.' }, { status: 409 });
    }
    if (result.kind === 'invalid_fulfillment') {
      return NextResponse.json({ error: 'Order status does not match the fulfillment state of all active items.' }, { status: 409 });
    }
    if (result.kind === 'invalid_status') return NextResponse.json({ error: 'Unsupported order status.' }, { status: 400 });
    if (result.kind === 'workflow_locked') return NextResponse.json({ error: 'Order cancellation is being processed.' }, { status: 409 });

    return NextResponse.json({
      success: true,
      message: result.kind === 'unchanged' ? 'Order status is unchanged.' : `Order status corrected to "${orderStatus}"`,
    });
  } catch (error: unknown) {
    const errorCode = error && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
    const safeDiagnosticCodes = new Set([
      'aborted', 'already-exists', 'cancelled', 'data-loss', 'deadline-exceeded',
      'failed-precondition', 'internal', 'invalid-argument', 'not-found',
      'out-of-range', 'permission-denied', 'resource-exhausted', 'unauthenticated',
      'unavailable', 'unimplemented', 'unknown',
    ]);
    const safeCode = typeof errorCode === 'string' && safeDiagnosticCodes.has(errorCode)
      ? errorCode
      : undefined;
    console.error('Admin order status update failed', {
      errorType: 'unexpected_server_error',
      ...(safeCode ? { errorCode: safeCode } : {}),
    });
    return NextResponse.json(
      { error: 'Unable to update order status. Please try again.' },
      { status: 500 },
    );
  }
}
