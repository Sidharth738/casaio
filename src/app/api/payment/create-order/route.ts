import { randomUUID } from 'node:crypto';
import { FieldValue, type DocumentReference } from 'firebase-admin/firestore';
import { NextRequest, NextResponse } from 'next/server';
import Razorpay from 'razorpay';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerUser } from '@/lib/firebase/server-auth';
import {
  canRetryExistingOrder,
  configureRazorpayTimeout,
  getActivePaymentAttemptRef,
  getCheckoutLaunchClaimRef,
} from '@/lib/payment/attempts';
import {
  decideCheckoutLaunchClaim,
  type CheckoutLaunchClaim,
} from '@/lib/payment/checkout-launch-claim-state';
import { getRazorpayConfiguration } from '@/lib/payment/razorpay-config';
import { RazorpayConfigurationError } from '@/lib/payment/razorpay-config-core';
import { rupeesToPaise } from '@/lib/orders/money';

export const runtime = 'nodejs';

function json(data: Record<string, unknown>, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

function launchConflict(message: string, code: string) {
  return json({ error: message, code, statusRefreshRequired: true }, 409);
}

export async function POST(req: NextRequest) {
  let claimId: string | undefined;
  let claimRef: ReturnType<typeof getCheckoutLaunchClaimRef> | undefined;
  try {
    const user = await requireServerUser(req);
    if (!user) return json({ error: 'Authentication required' }, 401);
    const body = await req.json();
    const orderId = body?.orderId;
    if (typeof orderId !== 'string' || orderId.length < 1 || orderId.length > 150) {
      return json({ error: 'Order ID is required' }, 400);
    }

    const orderRef = adminDb.collection('orders').doc(orderId);
    const activeAttemptRef = getActivePaymentAttemptRef(user.uid);
    claimRef = getCheckoutLaunchClaimRef(orderId);
    claimId = randomUUID();
    const now = Date.now();

    const acquisition = await adminDb.runTransaction(async (transaction) => {
      const [orderSnap, activeAttemptSnap, claimSnap] = await Promise.all([
        transaction.get(orderRef),
        transaction.get(activeAttemptRef),
        transaction.get(claimRef!),
      ]);
      const order = orderSnap.data();
      if (!orderSnap.exists || order?.customerId !== user.uid) return { kind: 'missing' as const };
      if (order.payment?.method !== 'razorpay' || order.payment?.status !== 'pending') {
        return { kind: 'order_state' as const };
      }
      if (!activeAttemptSnap.exists || activeAttemptSnap.data()?.orderId !== orderId ||
          activeAttemptSnap.data()?.userId !== user.uid) {
        return { kind: 'active_pointer' as const };
      }

      const decision = decideCheckoutLaunchClaim(
        claimSnap.exists ? claimSnap.data() as Partial<CheckoutLaunchClaim> : undefined,
        typeof order.payment?.razorpayOrderId === 'string' && order.payment.razorpayOrderId.length > 0,
        { userId: user.uid, orderId, claimId: claimId!, now },
      );
      if (decision.kind !== 'acquired') return decision;
      transaction.set(claimRef!, decision.claim);
      return { ...decision, order };
    });

    if (acquisition.kind === 'missing') return json({ error: 'Order not found' }, 404);
    if (acquisition.kind === 'order_state') {
      return launchConflict('This order is not awaiting an online payment.', 'payment_order_not_pending');
    }
    if (acquisition.kind === 'active_pointer') {
      return launchConflict('This order is not the active payment attempt. Refresh payment status.', 'active_payment_attempt_mismatch');
    }
    if (acquisition.kind === 'legacy_untracked') {
      return launchConflict(
        'This payment predates Checkout launch coordination and needs a status check before it can be resumed. Do not pay again yet.',
        'legacy_launch_state_unknown',
      );
    }
    if (acquisition.kind === 'conflict') {
      return launchConflict(
        acquisition.state === 'launch_authorized'
          ? 'Checkout is already authorized for this order. Close the existing Checkout window or refresh payment status; do not open another.'
          : 'Payment status is being checked for this order. Refresh status before continuing; do not pay again yet.',
        'checkout_launch_claimed',
      );
    }

    const orderData = acquisition.order;
    const configuration = getRazorpayConfiguration();
    const amount = Number(orderData.pricing?.totalAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      await releasePreparingClaim(orderRef, activeAttemptRef, claimRef, claimId);
      return json({ error: 'Invalid order amount' }, 400);
    }
    const amountInPaise = rupeesToPaise(amount);
    let gatewayOrderId = typeof orderData.payment?.razorpayOrderId === 'string'
      ? orderData.payment.razorpayOrderId
      : undefined;

    if (gatewayOrderId?.startsWith('order_sim_') || configuration.mode === 'simulation') {
      if (configuration.mode !== 'simulation' || (gatewayOrderId && !gatewayOrderId.startsWith('order_sim_'))) {
        await blockPreparingClaim(claimRef, claimId, 'blocked');
        return launchConflict('Payment mode does not match this order.', 'payment_mode_mismatch');
      }
      if (!gatewayOrderId) {
        gatewayOrderId = `order_sim_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        await orderRef.update({ 'payment.razorpayOrderId': gatewayOrderId, updatedAt: new Date().toISOString() });
      }
      const authorized = await authorizeLaunch(orderRef, activeAttemptRef, claimRef, claimId, user.uid, orderId, gatewayOrderId);
      if (!authorized) return launchConflict('Checkout authorization changed. Refresh payment status.', 'checkout_launch_superseded');
      return json({
        id: gatewayOrderId,
        amount: amountInPaise,
        currency: 'INR',
        pricing: orderData.pricing,
        isSimulation: true,
        claimId,
      });
    }

    if (gatewayOrderId) {
      if (gatewayOrderId.startsWith('order_sim_')) {
        await blockPreparingClaim(claimRef, claimId, 'blocked');
        return launchConflict('Payment mode does not match this order.', 'payment_mode_mismatch');
      }
      const razorpay = new Razorpay({ key_id: configuration.keyId, key_secret: configuration.keySecret });
      configureRazorpayTimeout(razorpay);
      const [providerOrder, paymentList] = await Promise.all([
        razorpay.orders.fetch(gatewayOrderId),
        razorpay.orders.fetchPayments(gatewayOrderId),
      ]);
      if (providerOrder.id !== gatewayOrderId || providerOrder.amount !== amountInPaise ||
          providerOrder.currency !== 'INR') {
        await blockPreparingClaim(claimRef, claimId, 'blocked', gatewayOrderId);
        return launchConflict('Payment order details do not match. Contact support before paying.', 'provider_order_mismatch');
      }
      if (!canRetryExistingOrder(providerOrder, paymentList.items)) {
        await blockPreparingClaim(claimRef, claimId, 'payment_observed', gatewayOrderId);
        return launchConflict(
          'A payment attempt or unresolved provider state already exists. Do not pay again; refresh status or contact support.',
          'provider_payment_state_unresolved',
        );
      }
    } else {
      const razorpay = new Razorpay({ key_id: configuration.keyId, key_secret: configuration.keySecret });
      configureRazorpayTimeout(razorpay);
      const receipt = `rcpt_${orderId.slice(0, 20)}`;
      const existingGatewayOrders = await razorpay.orders.all({ receipt, count: 1 });
      let gatewayOrder = existingGatewayOrders.items.find((candidate) => candidate.receipt === receipt);
      let wasCreatedByThisRequest = false;
      if (gatewayOrder && (gatewayOrder.amount !== amountInPaise || gatewayOrder.currency !== 'INR')) {
        await blockPreparingClaim(claimRef, claimId, 'blocked');
        return launchConflict('Existing payment order does not match this order. Contact support.', 'provider_order_mismatch');
      }

      if (!gatewayOrder) {
        try {
          gatewayOrder = await razorpay.orders.create({
            amount: amountInPaise,
            currency: 'INR',
            receipt,
            notes: { orderId, customerId: user.uid },
          });
          wasCreatedByThisRequest = true;
        } catch {
          // The stable receipt lets a later prelaunch retry recover this same
          // provider order if the create response was lost.
          try {
            const recovered = await razorpay.orders.all({ receipt, count: 1 });
            gatewayOrder = recovered.items.find((candidate) => candidate.receipt === receipt);
          } catch {
            await releasePreparingClaim(orderRef, activeAttemptRef, claimRef, claimId);
            return json({ error: 'Payment setup is not confirmed. Refresh status before continuing.', code: 'provider_setup_unknown' }, 503);
          }
          if (!gatewayOrder) {
            await releasePreparingClaim(orderRef, activeAttemptRef, claimRef, claimId);
            return json({ error: 'Payment setup is not confirmed. Refresh status before continuing.', code: 'provider_setup_unknown' }, 503);
          }
        }
      }

      if (!gatewayOrder?.id || gatewayOrder.amount !== amountInPaise || gatewayOrder.currency !== 'INR') {
        await blockPreparingClaim(claimRef, claimId, 'blocked');
        return launchConflict('Payment setup could not be confirmed. Contact support before paying.', 'provider_order_mismatch');
      }
      if (gatewayOrder.attempts !== 0 || gatewayOrder.status !== 'created') {
        await blockPreparingClaim(claimRef, claimId, 'payment_observed', gatewayOrder.id);
        return launchConflict('A payment attempt already exists for this order. Do not pay again; refresh status.', 'provider_payment_state_unresolved');
      }
      if (!wasCreatedByThisRequest) {
        const paymentList = await razorpay.orders.fetchPayments(gatewayOrder.id);
        if (!canRetryExistingOrder(gatewayOrder, paymentList.items)) {
          await blockPreparingClaim(claimRef, claimId, 'payment_observed', gatewayOrder.id);
          return launchConflict('A payment attempt already exists for this order. Do not pay again; refresh status.', 'provider_payment_state_unresolved');
        }
      }
      gatewayOrderId = gatewayOrder.id;
    }

    const authorized = await authorizeLaunch(orderRef, activeAttemptRef, claimRef, claimId, user.uid, orderId, gatewayOrderId);
    if (!authorized) {
      return launchConflict('Checkout authorization changed. Refresh payment status before continuing.', 'checkout_launch_superseded');
    }

    return json({
      id: gatewayOrderId,
      amount: amountInPaise,
      currency: 'INR',
      pricing: orderData.pricing,
      keyId: configuration.keyId,
      isSimulation: false,
      claimId,
    });
  } catch (error: unknown) {
    // A preparing claim has not given a browser permission to open Checkout.
    // Releasing it is safe; launch_authorized claims are never released here.
    if (claimRef && claimId) {
      try {
        await releasePreparingClaim(undefined, undefined, claimRef, claimId);
      } catch {
        // If the claim cannot be safely released, its preparing lease will
        // expire and the next worker will have to pass all fencing checks.
      }
    }
    if (error instanceof RazorpayConfigurationError) {
      return json({ error: 'Payment configuration is invalid' }, 503);
    }
    console.error('Razorpay order creation failed');
    return json({ error: 'Payment setup failed before Checkout could launch.' }, 500);
  }
}

async function authorizeLaunch(
  orderRef: DocumentReference,
  activeAttemptRef: DocumentReference,
  claimRef: DocumentReference,
  claimId: string,
  userId: string,
  orderId: string,
  razorpayOrderId: string,
): Promise<boolean> {
  return adminDb.runTransaction(async (transaction) => {
    const [orderSnap, activeSnap, claimSnap] = await Promise.all([
      transaction.get(orderRef),
      transaction.get(activeAttemptRef),
      transaction.get(claimRef),
    ]);
    const order = orderSnap.data();
    const claim = claimSnap.data() as Partial<CheckoutLaunchClaim> | undefined;
    const leaseExpiresAt = Date.parse(claim?.leaseUntil || '');
    if (!orderSnap.exists || order?.customerId !== userId || order.payment?.method !== 'razorpay' ||
        order.payment?.status !== 'pending' ||
        (order.payment?.razorpayOrderId && order.payment.razorpayOrderId !== razorpayOrderId) ||
        !activeSnap.exists || activeSnap.data()?.userId !== userId || activeSnap.data()?.orderId !== orderId ||
        !claimSnap.exists || claim?.claimId !== claimId || claim.state !== 'preparing' ||
        !Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= Date.now()) return false;

    transaction.update(orderRef, {
      'payment.razorpayOrderId': razorpayOrderId,
      updatedAt: new Date().toISOString(),
    });
    transaction.update(claimRef, {
      state: 'launch_authorized',
      razorpayOrderId,
      authorizedAt: new Date().toISOString(),
      leaseUntil: FieldValue.delete(),
    });
    return true;
  });
}

async function releasePreparingClaim(
  orderRef: DocumentReference | undefined,
  activeAttemptRef: DocumentReference | undefined,
  claimRef: DocumentReference,
  claimId: string,
): Promise<void> {
  await adminDb.runTransaction(async (transaction) => {
    const claimSnap = await transaction.get(claimRef);
    const claim = claimSnap.data() as Partial<CheckoutLaunchClaim> | undefined;
    if (!claimSnap.exists || claim?.claimId !== claimId || claim.state !== 'preparing') return;
    if (orderRef && activeAttemptRef) {
      const [orderSnap, activeSnap] = await Promise.all([
        transaction.get(orderRef),
        transaction.get(activeAttemptRef),
      ]);
      const order = orderSnap.data();
      if (!orderSnap.exists || order?.payment?.status !== 'pending' ||
          activeSnap.data()?.orderId !== orderRef.id) return;
    }
    transaction.update(claimRef, {
      state: 'released_unattempted',
      releasedAt: new Date().toISOString(),
      leaseUntil: FieldValue.delete(),
    });
  });
}

async function blockPreparingClaim(
  claimRef: DocumentReference,
  claimId: string,
  state: 'payment_observed' | 'blocked',
  razorpayOrderId?: string,
): Promise<void> {
  await adminDb.runTransaction(async (transaction) => {
    const claimSnap = await transaction.get(claimRef);
    const claim = claimSnap.data() as Partial<CheckoutLaunchClaim> | undefined;
    if (!claimSnap.exists || claim?.claimId !== claimId || claim.state !== 'preparing') return;
    transaction.update(claimRef, {
      state,
      ...(razorpayOrderId ? { razorpayOrderId } : {}),
      updatedAt: new Date().toISOString(),
      leaseUntil: FieldValue.delete(),
    });
  });
}
