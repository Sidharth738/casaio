import Razorpay from 'razorpay';
import { NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { getRazorpayConfiguration } from '@/lib/payment/razorpay-config';
import { RazorpayConfigurationError } from '@/lib/payment/razorpay-config-core';
import { markRefundReconciliationRequired, reserveCancellationRefundAttempt, transitionRefundAttempt, type CancellationActor, type VerifiedRefundEvidence } from '@/lib/payment/refund-attempts';

type ProviderRefund = {
  id?: unknown; payment_id?: unknown; amount?: unknown; currency?: unknown; status?: unknown;
  receipt?: unknown; notes?: { orderId?: unknown };
};

function providerEvidence(refund: ProviderRefund): VerifiedRefundEvidence | null {
  if (typeof refund.id !== 'string' || typeof refund.payment_id !== 'string' || !Number.isSafeInteger(refund.amount) ||
      typeof refund.currency !== 'string' || !['pending', 'processed', 'failed'].includes(String(refund.status))) return null;
  return {
    refundId: refund.id, paymentId: refund.payment_id, amount: refund.amount as number,
    currency: refund.currency, status: refund.status as VerifiedRefundEvidence['status'],
    ...(typeof refund.receipt === 'string' ? { receipt: refund.receipt } : {}),
    ...(typeof refund.notes?.orderId === 'string' ? { orderNote: refund.notes.orderId } : {}),
  };
}

function refundResponse(kind: string) {
  if (kind === 'succeeded' || kind === 'already_applied') return NextResponse.json({ success: true, message: 'Order cancelled and refund confirmed.', paymentStatus: 'refunded' });
  if (kind === 'failed') return NextResponse.json({ error: 'Razorpay confirmed that the refund failed. The order remains active; contact support.' }, { status: 409 });
  if (kind === 'reconciliation_required') return NextResponse.json({ success: false, reconciliationRequired: true, message: 'Your refund outcome needs review. Do not submit another payment or refund request.', paymentStatus: 'captured' }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  return NextResponse.json({ success: true, reconciliationRequired: kind === 'submission_unknown', message: kind === 'submission_unknown' ? 'Your refund is being checked. Bank and payment-method processing times vary.' : 'Your refund is processing. Bank and payment-method processing times vary.', paymentStatus: 'refund_pending' }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
}

async function fetchAllRefunds(razorpay: Razorpay, paymentId: string): Promise<ProviderRefund[]> {
  const refunds: ProviderRefund[] = [];
  const seen = new Set<string>();
  let skip = 0;
  for (let page = 0; page < 100; page++) {
    const response = await razorpay.payments.fetchMultipleRefund(paymentId, { count: 100, skip });
    if (!Array.isArray(response.items)) throw new Error('Invalid refund list');
    for (const refund of response.items as ProviderRefund[]) {
      if (typeof refund.id === 'string') {
        if (seen.has(refund.id)) throw new Error('Repeated refund page');
        seen.add(refund.id);
      }
      refunds.push(refund);
    }
    if (response.items.length < 100) return refunds;
    skip += response.items.length;
  }
  throw new Error('Refund list exceeded the safe pagination limit');
}

export async function processOnlineCancellation(orderId: string, customerId: string, actor?: CancellationActor) {
  const orderRef = adminDb.collection('orders').doc(orderId);
  const preview = await orderRef.get();
  if (!preview.exists || preview.data()?.customerId !== customerId) {
    return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  }
  const previewPayment = preview.data()?.payment;
  if (previewPayment?.method !== 'razorpay') return null;

  let configuration;
  try {
    configuration = getRazorpayConfiguration();
  } catch (error: unknown) {
    if (error instanceof RazorpayConfigurationError) {
      return NextResponse.json({ error: 'Payment configuration is invalid' }, { status: 503 });
    }
    throw error;
  }
  if (configuration.mode === 'simulation' || previewPayment.razorpayPaymentId?.startsWith('pay_sim_')) {
    return NextResponse.json({ error: 'Simulated payments cannot be refunded through Razorpay.' }, { status: 409 });
  }

  const reservation = await reserveCancellationRefundAttempt(orderId, customerId, undefined, actor);
  if (reservation.kind === 'not_found') return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  if (reservation.kind === 'invalid_amount') return NextResponse.json({ error: 'Order amount requires support review.' }, { status: 409 });
  if (reservation.kind === 'ineligible') return NextResponse.json({ error: 'This order is not eligible for cancellation.' }, { status: 409 });
  if (reservation.kind === 'inconsistent' || reservation.kind === 'invalid_request') {
    return NextResponse.json({ error: 'Cancellation requires support review.' }, { status: 409 });
  }
  let attempt = reservation.attempt;
  if (attempt.state === 'succeeded') return refundResponse('succeeded');
  if (attempt.state === 'failed') return refundResponse('failed');
  if (attempt.state === 'provider_identified') {
    const current = (await orderRef.get()).data();
    const storedPayment = current?.payment;
    if (current?.orderStatus === 'cancelled' && current.cancellationStatus === 'completed' &&
        storedPayment?.status === 'refunded' && storedPayment.razorpayRefundId === attempt.providerRefundId) {
      const synchronized = await transitionRefundAttempt(orderId, attempt.id, 'succeeded', {
        paymentId: attempt.paymentId, amount: attempt.amount, currency: attempt.currency,
        refundId: attempt.providerRefundId!, status: 'processed',
      });
      return refundResponse(synchronized.kind === 'transitioned' || synchronized.kind === 'already_applied'
        ? 'succeeded'
        : 'reconciliation_required');
    }
    if (storedPayment?.status === 'refund_failed' && storedPayment.razorpayRefundId === attempt.providerRefundId) {
      const synchronized = await transitionRefundAttempt(orderId, attempt.id, 'failed', {
        paymentId: attempt.paymentId, amount: attempt.amount, currency: attempt.currency,
        refundId: attempt.providerRefundId!, status: 'failed',
      });
      return refundResponse(synchronized.kind === 'transitioned' || synchronized.kind === 'already_applied'
        ? 'failed'
        : 'reconciliation_required');
    }
    return refundResponse('provider_identified');
  }

  const razorpay = new Razorpay({ key_id: configuration.keyId, key_secret: configuration.keySecret });
  try {
    let payment;
    let existingRefunds: ProviderRefund[];
    try {
      payment = await razorpay.payments.fetch(attempt.paymentId);
      existingRefunds = await fetchAllRefunds(razorpay, attempt.paymentId);
    } catch {
      return NextResponse.json({
        error: 'Refund status could not be checked. The cancellation remains pending; contact support before retrying.',
      }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
    const amountRefunded = payment.amount_refunded;
    if (payment.id !== attempt.paymentId || payment.status !== 'captured' ||
        payment.amount !== attempt.amount || payment.currency !== attempt.currency ||
        !Number.isSafeInteger(amountRefunded) || (amountRefunded as number) > attempt.amount) {
      await markRefundReconciliationRequired(orderId, attempt.id, 'refund_balance_uncertain');
      return refundResponse('reconciliation_required');
    }

    const matching = existingRefunds.filter((refund) => refund.receipt === attempt.requestBody.receipt);
    const otherNonFailed = existingRefunds.filter((refund) => refund.receipt !== attempt.requestBody.receipt && refund.status !== 'failed');
    if (otherNonFailed.length > 0 || ((amountRefunded as number) > 0 && matching.length === 0)) {
      await markRefundReconciliationRequired(orderId, attempt.id, 'refund_balance_uncertain');
      return refundResponse('reconciliation_required');
    }
    if (matching.length > 1) {
      await markRefundReconciliationRequired(orderId, attempt.id, 'refund_balance_uncertain');
      return refundResponse('reconciliation_required');
    }
    if (matching.length === 1) {
      const evidence = providerEvidence(matching[0]);
      if (!evidence || evidence.paymentId !== attempt.paymentId || evidence.amount !== attempt.amount ||
          evidence.currency !== attempt.currency || evidence.receipt !== attempt.requestBody.receipt ||
          (evidence.status === 'processed' && amountRefunded !== attempt.amount) ||
          (evidence.status === 'failed' && amountRefunded !== 0)) {
        await markRefundReconciliationRequired(orderId, attempt.id, 'refund_provider_data_invalid');
        return refundResponse('reconciliation_required');
      }
      if (attempt.state === 'not_submitted') {
        const started = await transitionRefundAttempt(orderId, attempt.id, 'submission_unknown');
        if (started.kind !== 'transitioned' && started.kind !== 'already_applied') return refundResponse('reconciliation_required');
        attempt = started.attempt;
      }
      const state = evidence.status === 'pending' ? 'provider_identified' : evidence.status === 'processed' ? 'succeeded' : 'failed';
      const applied = await transitionRefundAttempt(orderId, attempt.id, state, evidence);
      return refundResponse(applied.kind === 'transitioned' || applied.kind === 'already_applied'
        ? applied.attempt.state
        : 'reconciliation_required');
    }
    if (amountRefunded !== 0 || existingRefunds.some((refund) => refund.status !== 'failed')) {
      await markRefundReconciliationRequired(orderId, attempt.id, 'refund_balance_uncertain');
      return refundResponse('reconciliation_required');
    }

    if (attempt.state === 'not_submitted') {
      const started = await transitionRefundAttempt(orderId, attempt.id, 'submission_unknown');
      if (started.kind !== 'transitioned' && started.kind !== 'already_applied') return refundResponse('reconciliation_required');
      attempt = started.attempt;
    }

    // Razorpay SDK 2.9.8 drops custom headers in payments.refund(). Its installed
    // Axios adapter preserves auth/base URL and supports per-request headers.
    const rawApi = razorpay.api as unknown as {
      rq: { post: (url: string, body: string, options: { headers: Record<string, string> }) => Promise<{ data: ProviderRefund }> };
    };
    let response: { data: ProviderRefund };
    try {
      response = await rawApi.rq.post(
        `/v1/payments/${encodeURIComponent(attempt.paymentId)}/refund`,
        attempt.requestBodyJson,
        { headers: { 'Content-Type': 'application/json', 'X-Refund-Idempotency': attempt.idempotencyKey } },
      );
    } catch {
      await markRefundReconciliationRequired(orderId, attempt.id, 'refund_submission_unknown');
      return refundResponse('submission_unknown');
    }
    const evidence = providerEvidence(response.data);
    if (!evidence || evidence.paymentId !== attempt.paymentId || evidence.amount !== attempt.amount ||
        evidence.currency !== attempt.currency) {
      await markRefundReconciliationRequired(orderId, attempt.id, 'refund_provider_data_invalid');
      return refundResponse('reconciliation_required');
    }
    const state = evidence.status === 'pending' ? 'provider_identified' : evidence.status === 'processed' ? 'succeeded' : 'failed';
    const applied = await transitionRefundAttempt(orderId, attempt.id, state, evidence);
    return refundResponse(applied.kind === 'transitioned' || applied.kind === 'already_applied'
      ? applied.attempt.state
      : 'reconciliation_required');
  } catch {
    return NextResponse.json({ error: 'Refund reconciliation could not be completed. Contact support.' }, { status: 503 });
  }
}
