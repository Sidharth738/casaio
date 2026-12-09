import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type { DocumentReference } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { getCaptureReconciliationReason } from '@/lib/payment/attempt-state';
import { getActivePaymentAttemptRef, getCheckoutCoordinationRef, getCheckoutLaunchClaimRef } from '@/lib/payment/attempts';
import { buildPaymentObservedClaimUpdate } from '@/lib/payment/checkout-launch-claim-state';
import { rupeesToPaise } from '@/lib/orders/money';
import { buildCancellationInventoryUpdates } from '@/lib/orders/cancellation-inventory';
import { isBeforeSupplierWorkForCancellation } from '@/lib/orders/fulfillment-validation';
import type { OrderItem } from '@/types';
import { stageOnlineReservationConsumed } from '@/lib/coupons/user-usage';
import { getRefundAttemptRef, isRefundAttempt, transitionRefundAttempt } from '@/lib/payment/refund-attempts';
import { anyShipmentCarrierConfirmedDelivered } from '@/lib/shipments/carrier-delivery';
import {
  claimRazorpayWebhookInboxEvent,
  finishRazorpayWebhookInboxEvent,
  isRazorpayWebhookClaimCurrentInTransaction,
  isV2RazorpayWebhookReceipt,
  dueField,
  type RazorpayWebhookFinancialEvidence,
  type RazorpayWebhookInboxClaim,
} from '@/lib/payment/razorpay-webhook-inbox';
import { recordWebhookRecoveryConsidered, recordWebhookRecoveryResult, type WebhookRecoveryCategory } from '@/lib/payment/webhook-recovery-audit';
import { notifyPersistedRazorpayEvent } from '@/lib/notifications/customer-lifecycle';

type Outcome = 'applied' | 'duplicate' | 'waiting_for_mapping' | 'conflicting' | 'ignored' | 'retryable_failure';

function result(outcome: Outcome, status = 200, reason?: string, financialEvidence?: RazorpayWebhookFinancialEvidence) {
  return { outcome, status, reason, ...(financialEvidence ? { financialEvidence } : {}) };
}

function paymentFinancialEvidence(payment: NonNullable<ReplayEvidence['payment']>, orderId: string, duplicate: boolean) {
  if (!payment.id || !payment.order_id || !Number.isSafeInteger(payment.amount) || (payment.amount || 0) <= 0 || payment.currency !== 'INR') return undefined;
  return {
    kind: 'payment_capture' as const,
    domainOrderId: orderId,
    providerPaymentId: payment.id,
    providerOrderId: payment.order_id,
    providerRefundId: null,
    amountPaise: payment.amount!,
    currency: 'INR' as const,
    verification: duplicate ? 'handler_verified_duplicate' as const : 'handler_transaction_applied' as const,
  };
}

function refundFinancialEvidence(refund: NonNullable<ReplayEvidence['refund']>, orderId: string, duplicate: boolean) {
  if (!refund.id || !refund.payment_id || !Number.isSafeInteger(refund.amount) || (refund.amount || 0) <= 0 || refund.currency !== 'INR') return undefined;
  return {
    kind: 'refund_processed' as const,
    domainOrderId: orderId,
    providerPaymentId: refund.payment_id,
    providerOrderId: null,
    providerRefundId: refund.id,
    amountPaise: refund.amount!,
    currency: 'INR' as const,
    verification: duplicate ? 'handler_verified_duplicate' as const : 'handler_transaction_applied' as const,
  };
}

function paymentResult(state: string, payment: NonNullable<ReplayEvidence['payment']>, orderId: string, eventType: string) {
  if (state === 'missing') return result('waiting_for_mapping');
  if (state.startsWith('already-')) {
    const evidence = eventType === 'payment.captured' ? paymentFinancialEvidence(payment, orderId, true) : undefined;
    return result('duplicate', 200, undefined, evidence);
  }
  if (state === 'authorized' || state === 'paid') {
    const evidence = state === 'paid' && eventType === 'payment.captured'
      ? paymentFinancialEvidence(payment, orderId, false) : undefined;
    return result('applied', 200, undefined, evidence);
  }
  return result('conflicting');
}

type ReplayEvidence = {
  payment?: { id?: string; order_id?: string; amount?: number; currency?: string; status?: string };
  refund?: { id?: string; payment_id?: string; amount?: number; currency?: string; status?: string; receiptHash?: string; orderNoteHash?: string };
};

export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function getRefundReviewRef(
  eventName: string,
  refund: { id?: string; payment_id?: string; amount?: number; currency?: string; status?: string },
) {
  const key = createHash('sha256')
    .update([eventName, refund.payment_id || '', refund.id || '', String(refund.amount ?? ''), refund.currency || '', refund.status || ''].join('\0'))
    .digest('hex');
  return adminDb.collection('refundWebhookReview').doc(key);
}

function refundReviewData(
  eventName: string,
  refund: { id?: string; payment_id?: string; amount?: number; currency?: string; status?: string },
  reason: string,
  orderId?: string,
) {
  return {
    event: eventName,
    paymentId: refund.payment_id || null,
    refundId: refund.id || null,
    amountPaise: Number.isSafeInteger(refund.amount) ? refund.amount : null,
    currency: refund.currency || null,
    providerStatus: refund.status || null,
    ...(orderId ? { orderId } : {}),
    reason,
    receivedAt: new Date().toISOString(),
  };
}

async function preserveRefundForReview(
  claim: RazorpayWebhookInboxClaim,
  eventName: string,
  refund: { id?: string; payment_id?: string; amount?: number; currency?: string; status?: string },
  reason: string,
  orderId?: string,
) {
  const eventRef = getRefundReviewRef(reason === 'refund_payment_not_mapped_to_order' ? eventName + '.unmapped' : eventName, refund);
  await adminDb.runTransaction(async (transaction) => {
    if (!await isRazorpayWebhookClaimCurrentInTransaction(transaction, adminDb, claim)) throw new Error('stale_claim');
    const snapshot = await transaction.get(eventRef);
    if (snapshot.exists) return;
    transaction.create(eventRef, refundReviewData(eventName, refund, reason, orderId));
  });
}

async function markOrderRefundReview(claim: RazorpayWebhookInboxClaim, orderRef: DocumentReference, paymentId: string, refundId: string, reason: string) {
  await adminDb.runTransaction(async (transaction) => {
    if (!await isRazorpayWebhookClaimCurrentInTransaction(transaction, adminDb, claim)) throw new Error('stale_claim');
    const snapshot = await transaction.get(orderRef);
    const order = snapshot.data();
    if (!snapshot.exists || order?.payment?.method !== 'razorpay' ||
        order.payment.razorpayPaymentId !== paymentId || order.payment.razorpayRefundId !== refundId) return;
    transaction.update(orderRef, {
      'payment.reconciliationRequired': true,
      'payment.reconciliationStatus': 'open',
      'payment.reconciliationReason': reason,
      updatedAt: new Date().toISOString(),
    });
  });
}

async function reconcile(eventType: string, evidence: ReplayEvidence, webhookClaim: RazorpayWebhookInboxClaim) {
  if (!['payment.captured', 'payment.authorized', 'payment.failed', 'refund.processed', 'refund.failed'].includes(eventType)) {
    return result('ignored');
  }
  const refund = evidence.refund;
  if (eventType === 'refund.processed' || eventType === 'refund.failed') {
    const expectedRefundStatus = eventType === 'refund.processed' ? 'processed' : 'failed';
    const refundEventName: 'refund.processed' | 'refund.failed' = eventType === 'refund.processed' ? 'refund.processed' : 'refund.failed';
    if (!refund?.id || !refund.payment_id || refund.status !== expectedRefundStatus) {
      return result('conflicting', 400);
    }

    const matchingOrders = await adminDb.collection('orders')
      .where('payment.razorpayPaymentId', '==', refund.payment_id)
      .limit(2)
      .get();
    if (matchingOrders.docs.length > 1) return result('conflicting', 409);
    const order = matchingOrders.docs[0];
    if (!order) {
      await preserveRefundForReview(webhookClaim, eventType, refund, 'refund_payment_not_mapped_to_order');
      return result('waiting_for_mapping');
    }

    const orderData = order.data();
    if (orderData.payment?.method !== 'razorpay' || orderData.payment?.razorpayPaymentId !== refund.payment_id) {
      await preserveRefundForReview(webhookClaim, eventType, refund, 'refund_payment_order_mapping_mismatch', order.id);
      return result('conflicting');
    }
    if (refund.orderNoteHash && refund.orderNoteHash !== digest(order.id)) return result('conflicting', 409);
    const activeAttemptId = orderData.payment?.activeRefundAttemptId;
    if (typeof activeAttemptId === 'string' && activeAttemptId.length > 0) {
      const attemptRef = getRefundAttemptRef(adminDb, order.id, activeAttemptId);
      const attemptSnapshot = await attemptRef.get();
      const attempt = attemptSnapshot.data();
      if (!attemptSnapshot.exists) return result('waiting_for_mapping', 503);
      if (!isRefundAttempt(attempt) || attempt.id !== activeAttemptId || attempt.orderId !== order.id ||
          attempt.paymentId !== refund.payment_id) return result('conflicting', 409);
      if (refund.receiptHash && digest(attempt.requestBody.receipt) !== refund.receiptHash) return result('conflicting', 409);
      if (!orderData.payment.razorpayRefundId) return result('waiting_for_mapping', 503);
      if (orderData.payment.razorpayRefundId !== refund.id) {
        await preserveRefundForReview(webhookClaim, eventType, refund, 'refund_id_does_not_match_saved_attempt', order.id);
        return result('conflicting');
      }
      if (typeof refund.amount !== 'number' || !Number.isSafeInteger(refund.amount) || refund.currency !== 'INR') {
        await preserveRefundForReview(webhookClaim, eventType, refund, 'durable_refund_amount_or_currency_invalid', order.id);
        return result('conflicting', 409);
      }

      const verifiedRefund = {
        orderId: order.id,
        paymentId: refund.payment_id,
        amount: refund.amount,
        currency: refund.currency,
        refundId: refund.id,
        status: expectedRefundStatus,
        ...(refund.receiptHash ? { receipt: attempt.requestBody.receipt } : {}),
        ...(refund.orderNoteHash ? { orderNote: order.id } : {}),
      } as const;
      const transition = await transitionRefundAttempt(
        order.id,
        activeAttemptId,
        eventType === 'refund.processed' ? 'succeeded' : 'failed',
        verifiedRefund,
        undefined,
        undefined,
        webhookClaim,
      );
      if (transition.kind === 'stale_webhook_claim') {
        return result('retryable_failure', 503);
      }
      if (transition.kind === 'reconciliation_required') {
        return result('conflicting', 500);
      }
      if (transition.kind === 'invalid_evidence' || transition.kind === 'conflict' || transition.kind === 'inconsistent') {
        await preserveRefundForReview(webhookClaim, eventType, refund, 'durable_refund_evidence_does_not_match_attempt', order.id);
        return result('conflicting', 409);
      }
      if (transition.kind === 'not_found') return result('waiting_for_mapping', 503);
      if (transition.kind === 'invalid_transition') {
        if (transition.state === 'failed' || transition.state === 'succeeded') {
          return result('conflicting', 200, 'opposite_terminal_refund_status');
        }
        return result('conflicting', 503);
      }
      if (transition.kind === 'already_applied') {
        const financialEvidence = eventType === 'refund.processed' && !transition.reviewRequired
          ? refundFinancialEvidence(refund, order.id, true) : undefined;
        return result(transition.reviewRequired ? 'conflicting' : 'duplicate', 200, undefined, financialEvidence);
      }
      const financialEvidence = eventType === 'refund.processed' && transition.kind === 'transitioned'
        ? refundFinancialEvidence(refund, order.id, false) : undefined;
      return result(transition.kind === 'transitioned' ? 'applied' : 'conflicting', 200, undefined, financialEvidence);
    }

    // Keep the legacy path available only for orders that predate durable
    // attempts. A missing/stale pointer must not bypass an attempt in history.
    const attemptHistory = await adminDb.collection('orders').doc(order.id).collection('refundAttempts').get();
    if (!attemptHistory.empty) {
      return result('waiting_for_mapping', 503);
    }

    // Legacy orders have no immutable attempt amount. Accept only a valid full
    // INR refund matching the order amount; partial/ambiguous events are kept
    // for operator review and never finalize cancellation or inventory.
    if (!Number.isSafeInteger(refund.amount) || (refund.amount as number) <= 0 || refund.currency !== 'INR') {
      await preserveRefundForReview(webhookClaim, eventType, refund, 'invalid_legacy_refund_amount_or_currency', order.id);
      await markOrderRefundReview(webhookClaim, order.ref, refund.payment_id, refund.id, 'legacy_refund_amount_or_currency_invalid');
      return result('conflicting');
    }

    const now = new Date().toISOString();
    const reviewRef = getRefundReviewRef(refundEventName, refund);
    const refundResult = await adminDb.runTransaction(async (transaction) => {
      const [snapshot, reviewSnapshot, claimIsCurrent] = await Promise.all([
        transaction.get(order.ref),
        transaction.get(reviewRef),
        isRazorpayWebhookClaimCurrentInTransaction(transaction, adminDb, webhookClaim),
      ]);
      if (!claimIsCurrent) return 'stale-webhook-claim';
      if (reviewSnapshot.exists) return 'duplicate-review';
      const current = snapshot.data();
      if (!snapshot.exists || !current || current.payment?.method !== 'razorpay' ||
          current.payment?.razorpayPaymentId !== refund.payment_id) return 'mismatch';

      const currentRefundId = current.payment?.razorpayRefundId;
      if (!currentRefundId) {
        // Refund events can arrive before the cancellation request persists the
        // provider's refund ID. Keep the signed receipt eligible for local recovery.
        return 'retry';
      }
      if (currentRefundId !== refund.id) return 'ignored';

      if (current.payment?.reconciliationRequired && current.payment.reconciliationStatus !== 'resolved') return 'duplicate-review';
      const currentStatus = current.payment?.status;
      if (current.payment?.activeRefundAttemptId) return 'retry';
      if (refund.receiptHash && refund.receiptHash !== digest('cancel_' + order.id)) return 'mismatch';
      let expectedAmount: number;
      try {
        expectedAmount = rupeesToPaise(Number(current.pricing?.totalAmount));
      } catch {
        transaction.update(order.ref, {
          'payment.reconciliationRequired': true,
          'payment.reconciliationStatus': 'open',
          'payment.reconciliationReason': 'legacy_refund_order_amount_invalid',
          updatedAt: now,
        });
        return 'invalid-order-amount';
      }
      if (!Number.isSafeInteger(expectedAmount) || expectedAmount <= 0) {
        transaction.update(order.ref, {
          'payment.reconciliationRequired': true,
          'payment.reconciliationStatus': 'open',
          'payment.reconciliationReason': 'legacy_refund_order_amount_invalid',
          updatedAt: now,
        });
        return 'invalid-order-amount';
      }
      if (currentStatus === 'refunded' || currentStatus === 'refund_failed') {
        const sameTerminal = (currentStatus === 'refunded') === (eventType === 'refund.processed');
        return sameTerminal && refund.amount === expectedAmount ? 'duplicate' : 'mismatch';
      }
      if (currentStatus !== 'captured' && currentStatus !== 'refund_pending') return 'ignored';
      const previouslyRefunded = current.payment?.refundedAmountPaise;
      if (previouslyRefunded === undefined) {
        transaction.update(order.ref, {
          'payment.reconciliationRequired': true,
          'payment.reconciliationStatus': 'open',
          'payment.reconciliationReason': 'legacy_refund_balance_unknown',
          updatedAt: now,
        });
        return 'unknown-refunded-balance';
      }
      if (previouslyRefunded !== undefined && (!Number.isSafeInteger(previouslyRefunded) || previouslyRefunded < 0 || previouslyRefunded > expectedAmount)) {
        transaction.update(order.ref, {
          'payment.reconciliationRequired': true,
          'payment.reconciliationStatus': 'open',
          'payment.reconciliationReason': 'legacy_refund_balance_invalid',
          updatedAt: now,
        });
        return 'invalid-refunded-balance';
      }
      const remaining = expectedAmount - previouslyRefunded;
      if ((refund.amount as number) > remaining) {
        transaction.update(order.ref, {
          'payment.reconciliationRequired': true,
          'payment.reconciliationStatus': 'open',
          'payment.reconciliationReason': 'legacy_refund_exceeds_remaining_balance',
          updatedAt: now,
        });
        return 'over-refund';
      }
      if ((refund.amount as number) < expectedAmount || previouslyRefunded !== undefined && previouslyRefunded > 0) {
        transaction.update(order.ref, {
          ...(eventType === 'refund.processed'
            ? { 'payment.refundedAmountPaise': previouslyRefunded + (refund.amount as number) }
            : {}),
          'payment.reconciliationRequired': true,
          'payment.reconciliationStatus': 'open',
          'payment.reconciliationReason': 'legacy_partial_refund_requires_review',
          updatedAt: now,
        });
        transaction.create(reviewRef, refundReviewData(refundEventName, refund, 'legacy_partial_refund_requires_review', order.id));
        return 'partial-review';
      }

      if (eventType === 'refund.processed') {
        if (current.cancellationStatus === 'processing') {
          const items = Array.isArray(current.items) ? current.items as OrderItem[] : [];
          const shipmentSnapshot = await transaction.get(
            adminDb.collection('shipments').where('orderId', '==', order.id),
          );
          if (anyShipmentCarrierConfirmedDelivered(shipmentSnapshot.docs.map((shipment) => shipment.data()))) {
            transaction.update(order.ref, {
              'payment.status': 'refunded',
              'payment.refundedAmountPaise': expectedAmount,
              cancellationStatus: 'failed',
              'payment.reconciliationRequired': true,
              'payment.reconciliationStatus': 'open',
              'payment.reconciliationReason': 'carrier_delivery_before_refund_completion',
              updatedAt: now,
            });
            return 'delivery-review';
          }
          const uniqueProductIds = Array.from(new Set(items.map((item) => item.productId)));
          const productRefs = uniqueProductIds.map((productId) => adminDb.collection('products').doc(productId));
          const [productSnapshots, activeAttemptSnap, checkoutCoordinationSnap] = await Promise.all([
            Promise.all(productRefs.map((productRef) => transaction.get(productRef))),
            current.customerId ? transaction.get(getActivePaymentAttemptRef(current.customerId)) : Promise.resolve(null),
            current.customerId ? transaction.get(getCheckoutCoordinationRef(current.customerId)) : Promise.resolve(null),
          ]);
          const productData = new Map<string, Record<string, unknown>>();
          for (let index = 0; index < productRefs.length; index++) {
            const productSnapshot = productSnapshots[index];
            if (productSnapshot.exists) productData.set(productRefs[index].id, productSnapshot.data() || {});
          }
          const restoration = buildCancellationInventoryUpdates(items, productData, now);
          if (!restoration.ok || items.length === 0 || items.some((item) => !isBeforeSupplierWorkForCancellation(item.fulfillmentStatus))) {
            transaction.update(order.ref, {
              'payment.status': 'refunded',
              'payment.refundedAmountPaise': expectedAmount,
              cancellationStatus: 'failed',
              'payment.reconciliationRequired': true,
              'payment.reconciliationStatus': 'open',
              'payment.reconciliationReason': 'cancellation_inventory_restore_failed',
              updatedAt: now,
            });
            return 'inventory-conflict';
          }

          for (const [productId, updates] of restoration.updates) {
            transaction.update(adminDb.collection('products').doc(productId), updates);
          }
          transaction.update(order.ref, {
            'payment.status': 'refunded',
            'payment.refundedAmountPaise': expectedAmount,
            orderStatus: 'cancelled',
            items: items.map((item) => ({ ...item, fulfillmentStatus: 'cancelled' })),
            cancellationStatus: 'completed',
            statusTimeline: [
              ...(current.statusTimeline || []),
              {
                status: 'cancelled',
                timestamp: now,
                note: 'Order cancelled after Razorpay confirmed the refund.',
                updatedBy: 'system',
              },
            ],
            updatedAt: now,
          });
          const activeAttemptRef = current.customerId ? getActivePaymentAttemptRef(current.customerId) : null;
          if (activeAttemptRef && activeAttemptSnap?.exists && activeAttemptSnap.data()?.orderId === order.id) {
            transaction.delete(activeAttemptRef);
          }
          const checkoutCoordinationRef = current.customerId ? getCheckoutCoordinationRef(current.customerId) : null;
          if (checkoutCoordinationRef && checkoutCoordinationSnap?.exists && checkoutCoordinationSnap.data()?.orderId === order.id) {
            transaction.delete(checkoutCoordinationRef);
          }
          return 'processed-and-cancelled';
        }

        transaction.update(order.ref, {
          'payment.status': 'refunded',
          'payment.refundedAmountPaise': expectedAmount,
          updatedAt: now,
        });
        return 'processed';
      }

      // A confirmed refund is terminal for this refund ID. In particular, a
      // late failure delivery cannot downgrade it.
      transaction.update(order.ref, {
        'payment.status': 'refund_failed',
        ...(current.cancellationStatus === 'processing' ? { cancellationStatus: 'failed' } : {}),
        updatedAt: now,
      });
      return 'failed';
    });

    if (refundResult === 'retry') {
      return result('waiting_for_mapping', 503);
    }
    if (refundResult === 'stale-webhook-claim') {
      return result('retryable_failure', 503);
    }
    if (refundResult === 'partial-review' || refundResult === 'invalid-order-amount' || refundResult === 'unknown-refunded-balance' ||
        refundResult === 'invalid-refunded-balance' || refundResult === 'over-refund' ||
        refundResult === 'ignored' || refundResult === 'mismatch' || refundResult === 'duplicate-review') {
      await preserveRefundForReview(webhookClaim, eventType, refund,
        refundResult === 'partial-review' ? 'legacy_partial_refund_requires_review' : `legacy_refund_${refundResult}`,
        order.id);
      return result('conflicting');
    }
    if (refundResult === 'delivery-review') {
      return result('conflicting');
    }
    if (refundResult === 'inventory-conflict') {
      return result('conflicting', 500);
    }
    const financialEvidence = eventType === 'refund.processed' && (refundResult === 'duplicate' || refundResult === 'processed' || refundResult === 'processed-and-cancelled')
      ? refundFinancialEvidence(refund, order.id, refundResult === 'duplicate') : undefined;
    return result(refundResult === 'duplicate' ? 'duplicate' : 'applied', 200, undefined, financialEvidence);
  }

  const payment = evidence.payment;
  if (!payment?.order_id || !payment.id) return result('conflicting', 400);

  const orders = await adminDb.collection('orders')
    .where('payment.razorpayOrderId', '==', payment.order_id)
    .limit(2)
    .get();
  if (orders.empty) return result('waiting_for_mapping');

  if (orders.docs.length > 1) return result('conflicting', 409);
  const orderRef = orders.docs[0].ref;
  const matchedOrder = orders.docs[0].data();
  if (matchedOrder.payment?.method !== 'razorpay' || matchedOrder.payment?.razorpayOrderId !== payment.order_id) {
    return result('conflicting', 409);
  }
  if (eventType === 'payment.failed') {
    if (payment.status !== 'failed') return result('conflicting', 400);
    const failureResult = await adminDb.runTransaction(async (transaction) => {
      const [orderSnapshot, claimIsCurrent] = await Promise.all([
        transaction.get(orderRef),
        isRazorpayWebhookClaimCurrentInTransaction(transaction, adminDb, webhookClaim),
      ]);
      if (!claimIsCurrent) return 'stale';
      const current = orderSnapshot.data();
      if (!orderSnapshot.exists || !current || current.payment?.method !== 'razorpay' || current.payment?.razorpayOrderId !== payment.order_id) return 'mismatch';
      if (current.payment.lastFailurePaymentId === payment.id) return 'duplicate';
      const now = new Date().toISOString();
      transaction.update(orderRef, {
        'payment.lastFailureAt': now,
        'payment.lastFailurePaymentId': payment.id,
        'payment.lastFailureReason': 'Payment failed',
        updatedAt: now,
      });
      return 'updated';
    });
    if (failureResult === 'stale') return result('retryable_failure', 503);
    if (failureResult === 'mismatch') return result('conflicting', 409);
    return result(failureResult === 'duplicate' ? 'duplicate' : 'applied');
  }
  if (eventType === 'payment.authorized') {
    if (payment.status !== 'authorized') return result('conflicting', 400);
    const now = new Date().toISOString();
    const paymentState = await adminDb.runTransaction(async (transaction) => {
      const claimIsCurrent = await isRazorpayWebhookClaimCurrentInTransaction(transaction, adminDb, webhookClaim);
      if (!claimIsCurrent) return 'stale-webhook-claim';
      const snapshot = await transaction.get(orderRef);
      const order = snapshot.data();
      if (!snapshot.exists || !order || order.payment?.method !== 'razorpay' || order.payment?.razorpayOrderId !== payment.order_id) return 'missing';
      const expectedAmount = rupeesToPaise(Number(order.pricing?.totalAmount || 0));
      if (payment.amount !== expectedAmount || payment.currency !== 'INR') return 'amount-mismatch';
      const claimRef = getCheckoutLaunchClaimRef(orderRef.id);
      const claimSnap = await transaction.get(claimRef);
      const claimUpdate = claimSnap.exists
        ? buildPaymentObservedClaimUpdate(claimSnap.data(), payment.order_id!, payment.id!, now)
        : undefined;
      if (claimUpdate) transaction.update(claimRef, claimUpdate);
      if (order.payment?.status === 'captured') {
        if (order.payment?.razorpayPaymentId === payment.id) return order.payment.reconciliationRequired ? 'reconciliation-required' : 'already-captured';
        transaction.update(orderRef, {
          'payment.reconciliationRequired': true,
          'payment.reconciliationStatus': 'open',
          'payment.reconciliationReason': 'authorization_for_additional_payment_id',
          'payment.reconciliationPaymentIds': FieldValue.arrayUnion(payment.id),
          updatedAt: now,
        });
        return 'reconciliation-required';
      }
      if (order.payment?.status === 'refunded' || order.payment?.status === 'refund_pending' || order.payment?.status === 'refund_failed') {
        if (order.payment?.razorpayAuthorizedPaymentId === payment.id || order.payment?.razorpayPaymentId === payment.id) return order.payment.reconciliationRequired ? 'reconciliation-required' : 'already-refunded';
        transaction.update(orderRef, {
          'payment.reconciliationRequired': true,
          'payment.reconciliationStatus': 'open',
          'payment.reconciliationReason': 'authorization_after_refund_state',
          'payment.reconciliationPaymentIds': FieldValue.arrayUnion(payment.id),
          updatedAt: now,
        });
        return 'reconciliation-required';
      }
      if (order.payment?.status === 'authorized') {
        if (order.payment?.razorpayAuthorizedPaymentId === payment.id) return order.payment.reconciliationRequired ? 'reconciliation-required' : 'already-authorized';
        transaction.update(orderRef, {
          'payment.reconciliationRequired': true,
          'payment.reconciliationStatus': 'open',
          'payment.reconciliationReason': 'multiple_authorized_payment_ids',
          'payment.reconciliationPaymentIds': FieldValue.arrayUnion(payment.id),
          updatedAt: now,
        });
        return 'reconciliation-required';
      }
      const needsReconciliation = order.payment?.status === 'failed' || Boolean(order.payment?.failureFinalizedAt) ||
        order.orderStatus === 'cancelled' || order.cancellationStatus === 'completed';
      if (order.payment?.status !== 'pending' && order.payment?.status !== 'failed' &&
          !(order.payment?.status === 'refunded' || order.payment?.status === 'refund_pending' || order.payment?.status === 'refund_failed') &&
          !needsReconciliation) return 'conflict';
      transaction.update(orderRef, {
        'payment.status': 'authorized',
        'payment.razorpayAuthorizedPaymentId': payment.id,
        'payment.authorizedAt': now,
        ...(needsReconciliation ? {
          'payment.reconciliationRequired': true,
          'payment.reconciliationStatus': 'open',
          'payment.reconciliationReason': 'late_authorization_after_failure_or_cancellation',
          'payment.reconciliationPaymentIds': FieldValue.arrayUnion(payment.id),
        } : {}),
        updatedAt: now,
      });
      return needsReconciliation ? 'reconciliation-required' : 'authorized';
    });
    if (paymentState === 'stale-webhook-claim') return result('retryable_failure', 503);
    if (paymentState === 'amount-mismatch') return result('conflicting', 400);
    if (paymentState === 'conflict') return result('conflicting', 409);
    return paymentResult(paymentState, payment, orderRef.id, eventType);
  }
  if (eventType !== 'payment.captured') return result('ignored');
  if (payment.status !== 'captured') return result('conflicting', 400);

  const now = new Date().toISOString();
  const paymentState = await adminDb.runTransaction(async (transaction) => {
    const claimIsCurrent = await isRazorpayWebhookClaimCurrentInTransaction(transaction, adminDb, webhookClaim);
    if (!claimIsCurrent) return 'stale-webhook-claim';
    const snapshot = await transaction.get(orderRef);
    const order = snapshot.data();
    const activeAttemptRef = order?.customerId ? getActivePaymentAttemptRef(order.customerId) : null;
    const claimRef = getCheckoutLaunchClaimRef(orderRef.id);
    const [activeAttemptSnap, claimSnap] = await Promise.all([
      activeAttemptRef ? transaction.get(activeAttemptRef) : Promise.resolve(null),
      transaction.get(claimRef),
    ]);
    if (!snapshot.exists || !order || order.payment?.method !== 'razorpay') return 'missing';
    if (order.payment?.razorpayOrderId !== payment.order_id) return 'conflict';
    const expectedAmount = rupeesToPaise(Number(order.pricing?.totalAmount || 0));
    if (payment.amount !== expectedAmount || payment.currency !== 'INR') return 'amount-mismatch';
    if (order.payment?.status === 'refunded' || order.payment?.status === 'refund_pending' || order.payment?.status === 'refund_failed') {
      await stageOnlineReservationConsumed(transaction, adminDb, order, orderRef.id, now);
      const claimUpdate = claimSnap?.exists
        ? buildPaymentObservedClaimUpdate(claimSnap.data(), payment.order_id!, payment.id!, now)
        : undefined;
      if (claimUpdate) transaction.update(claimRef, claimUpdate);
      if (order.payment?.razorpayPaymentId === payment.id) return order.payment.reconciliationRequired ? 'reconciliation-required' : 'already-refunded';
      transaction.update(orderRef, {
        'payment.reconciliationRequired': true,
        'payment.reconciliationStatus': 'open',
        'payment.reconciliationReason': 'additional_capture_after_refund_state',
        'payment.reconciliationPaymentIds': FieldValue.arrayUnion(payment.id),
        updatedAt: now,
      });
      return 'reconciliation-required';
    }
    if (order.payment?.status === 'captured') {
      await stageOnlineReservationConsumed(transaction, adminDb, order, orderRef.id, now);
      const claimUpdate = claimSnap?.exists
        ? buildPaymentObservedClaimUpdate(claimSnap.data(), payment.order_id!, payment.id!, now)
        : undefined;
      if (claimUpdate) transaction.update(claimRef, claimUpdate);
      if (order.payment?.razorpayPaymentId === payment.id) return order.payment.reconciliationRequired ? 'reconciliation-required' : 'already-paid';
      transaction.update(orderRef, {
        'payment.reconciliationRequired': true,
        'payment.reconciliationStatus': 'open',
        'payment.reconciliationReason': 'additional_captured_payment_id',
        'payment.reconciliationPaymentIds': FieldValue.arrayUnion(payment.id),
        updatedAt: now,
      });
      return 'reconciliation-required';
    }
    const orderNeedsReconciliation = order.payment?.status === 'failed' || Boolean(order.payment?.failureFinalizedAt) ||
      order.orderStatus === 'cancelled' || order.cancellationStatus === 'completed';
    if ((order.payment?.status !== 'pending' && order.payment?.status !== 'authorized' && !orderNeedsReconciliation) || order.payment?.razorpayOrderId !== payment.order_id) return 'conflict';
    const reconciliationReason = getCaptureReconciliationReason(order, payment.id!);
    const needsReconciliation = orderNeedsReconciliation || Boolean(reconciliationReason);

    await stageOnlineReservationConsumed(transaction, adminDb, order, orderRef.id, now);
    const claimUpdate = claimSnap?.exists
      ? buildPaymentObservedClaimUpdate(claimSnap.data(), payment.order_id!, payment.id!, now)
      : undefined;
    if (claimUpdate) transaction.update(claimRef, claimUpdate);

    transaction.update(orderRef, {
      'payment.status': 'captured',
      'payment.razorpayPaymentId': payment.id,
      'payment.paidAt': now,
      ...(needsReconciliation ? {
        'payment.reconciliationRequired': true,
        'payment.reconciliationStatus': 'open',
        'payment.reconciliationReason': reconciliationReason || 'capture_requires_reconciliation',
        'payment.reconciliationPaymentIds': FieldValue.arrayUnion(payment.id),
      } : { orderStatus: 'confirmed' }),
      statusTimeline: [
        ...(order.statusTimeline || []),
        {
          status: needsReconciliation ? 'payment_reconciliation' : 'confirmed',
          timestamp: now,
          note: needsReconciliation
            ? `Razorpay confirmed capture (Payment ID: ${payment.id}); manual order and inventory reconciliation is required.`
            : `Payment captured by Razorpay (Payment ID: ${payment.id}).`,
          updatedBy: 'system',
        },
      ],
      updatedAt: now,
    });
    if (activeAttemptRef && activeAttemptSnap?.exists && activeAttemptSnap.data()?.orderId === orderRef.id) {
      transaction.delete(activeAttemptRef);
    }

    return needsReconciliation ? 'reconciliation-required' : 'paid';
  });

  if (paymentState === 'stale-webhook-claim') return result('retryable_failure', 503);
  if (paymentState === 'amount-mismatch') return result('conflicting', 400);
  if (paymentState === 'conflict') return result('conflicting', 409);
  return paymentResult(paymentState, payment, orderRef.id, eventType);
}

/** Both ingress and recovery process the create-only receipt under the same transaction fence. */
export async function processInboxEvent(eventKey: string) {
  const work = await claimRazorpayWebhookInboxEvent(adminDb, eventKey, randomUUID());
  if (work.kind === 'legacy_excluded') return {
    outcome: 'legacy_excluded', status: 200, outcomeClass: 'unresolved' as const,
    recoveryCategory: 'skipped' as const,
  };
  if (work.kind === 'busy') return { outcome: 'processing', status: 503, recoveryCategory: 'busy' as const };
  if (work.kind === 'deferred') return {
    outcome: work.state, status: 200, outcomeClass: 'unresolved' as const,
    recoveryCategory: work.state === 'waiting_for_mapping' ? 'waiting' as const : 'skipped' as const,
  };
  if (work.kind === 'terminal') {
    if (work.state === 'applied' || work.state === 'duplicate') {
      try { await notifyPersistedRazorpayEvent(eventKey); } catch { /* Persisted payment state remains authoritative. */ }
    }
    return { outcome: work.state, status: 200, outcomeClass: 'unresolved' as const, recoveryCategory: 'terminal' as const };
  }
  if (work.kind !== 'claimed') return result('retryable_failure', 503);
  let decision;
  try {
    decision = await reconcile(work.receipt.eventType, work.receipt.normalizedPayload, work.claim);
  } catch {
    decision = result('retryable_failure', 503);
  }
  const financialEvent = work.receipt.eventType === 'payment.captured' || work.receipt.eventType === 'refund.processed';
  const outcomeClass = decision.outcome === 'applied' && financialEvent && decision.financialEvidence
    ? 'domain_effect_applied' as const
    : decision.outcome === 'duplicate' && financialEvent && decision.financialEvidence
      ? 'duplicate_domain_effect_verified' as const
      : ['applied', 'duplicate', 'ignored'].includes(decision.outcome)
        ? 'non_financial' as const : 'unresolved' as const;
  const finished = await finishRazorpayWebhookInboxEvent(adminDb, work.claim, decision.outcome, Date.now(),
    decision.outcome === 'retryable_failure' ? 'webhook_processing_failed' : decision.reason,
    'financialEvidence' in decision ? decision.financialEvidence : undefined);
  if (finished.kind === 'finished') {
    if ((work.receipt.eventType === 'payment.captured' || work.receipt.eventType === 'refund.processed') &&
        (decision.outcome === 'applied' || decision.outcome === 'duplicate')) {
      try { await notifyPersistedRazorpayEvent(eventKey); } catch { /* Verified provider state is retained independently. */ }
    }
    return { ...decision, outcomeClass };
  }
  if (finished.kind === 'conflicting_effect' || finished.kind === 'conflicting_receipt' || finished.kind === 'conflicting_financial_evidence') {
    return { ...result('conflicting', 409, 'effect_identity_conflict'), outcomeClass: 'unresolved' as const };
  }
  return result('retryable_failure', 503);
}

export const RECOVERY_BATCH_LIMIT = 20;

export type WebhookRecoveryCounts = Record<WebhookRecoveryCategory, number>;

export type RecoveryBatchDependencies = {
  loadDue?: (mode: 'test' | 'live', limit: number) => Promise<Array<{ id: string; data(): Record<string, unknown> }>>;
  processEvent?: (eventKey: string) => Promise<{ outcome: string; status: number; recoveryCategory?: string; outcomeClass?: string; reason?: string }>;
  recordConsidered?: typeof recordWebhookRecoveryConsidered;
  recordResult?: typeof recordWebhookRecoveryResult;
};

export class WebhookRecoveryBatchInterrupted extends Error {
  constructor(
    readonly selected: number,
    readonly counts: WebhookRecoveryCounts,
    readonly persistedResults: number,
  ) {
    super('webhook_recovery_batch_interrupted');
  }
}

function emptyRecoveryCounts(): WebhookRecoveryCounts {
  return { completed: 0, skipped: 0, busy: 0, waiting: 0, conflicting: 0, failed: 0 };
}

function recoveryCategory(processed: { outcome: string; status: number; recoveryCategory?: string }): WebhookRecoveryCategory {
  if (processed.recoveryCategory === 'busy') return 'busy';
  if (processed.recoveryCategory === 'terminal') return 'skipped';
  if (processed.recoveryCategory === 'waiting') return 'waiting';
  if (processed.outcome === 'conflicting') return 'conflicting';
  if (processed.outcome === 'waiting_for_mapping') return 'waiting';
  if (processed.outcome === 'applied' || processed.outcome === 'duplicate' || processed.outcome === 'ignored') return 'completed';
  if (processed.status >= 500 || processed.outcome === 'retryable_failure') return 'failed';
  return 'skipped';
}

export async function recoverWebhookBatch(
  mode: 'test' | 'live', limit = RECOVERY_BATCH_LIMIT, invocationId?: string,
  dependencies: RecoveryBatchDependencies = {},
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > RECOVERY_BATCH_LIMIT) throw new RangeError('Invalid batch size');
  const field = dueField(mode);
  const queriedRows = dependencies.loadDue
    ? await dependencies.loadDue(mode, limit)
    : (await adminDb.collection('razorpayWebhookEvents')
      .where('schemaVersion', '==', 2)
      .where(field, '>=', new Date(0)).where(field, '<=', new Date(Date.now())).orderBy(field).limit(limit).get()).docs;
  // Defense in depth for injected loaders/tests and any future query changes.
  // Missing, malformed, v1 and unknown versions never enter a v2 recovery batch.
  const dueRows = queriedRows.filter((row) => isV2RazorpayWebhookReceipt(row.data()));
  const processEvent = dependencies.processEvent || processInboxEvent;
  const recordConsidered = dependencies.recordConsidered || recordWebhookRecoveryConsidered;
  const recordResult = dependencies.recordResult || recordWebhookRecoveryResult;
  const counts = emptyRecoveryCounts();
  let persistedResults = 0;
  const outcomes: Array<{ eventKey: string; eventId: string; previousState: string; resultingOutcome: string; outcomeClass: string; category: WebhookRecoveryCategory; errorCode?: string }> = [];
  for (const row of dueRows) {
    const previousState = typeof row.data().state === 'string' ? row.data().state as string : 'unknown';
    const eventId = String(row.data().eventId || '');
    try {
      if (invocationId) await recordConsidered(invocationId, row.id, eventId, previousState);
    } catch { throw new WebhookRecoveryBatchInterrupted(dueRows.length, counts, persistedResults); }
    let processed;
    try {
      processed = await processEvent(row.id);
    } catch {
      processed = { outcome: 'retryable_failure', status: 503, outcomeClass: 'unresolved' as const, reason: 'webhook_processing_failed' };
    }
    const category = recoveryCategory(processed);
    const outcome = {
      eventKey: row.id, eventId, previousState,
      resultingOutcome: processed.outcome,
      outcomeClass: 'outcomeClass' in processed ? processed.outcomeClass || 'unresolved' : 'unresolved',
      category,
      ...('reason' in processed && processed.reason ? { errorCode: processed.reason } : {}),
    };
    if (invocationId) {
      try {
        await recordResult(invocationId, row.id, outcome);
      } catch { throw new WebhookRecoveryBatchInterrupted(dueRows.length, counts, persistedResults); }
    }
    counts[category]++;
    persistedResults++;
    outcomes.push(outcome);
  }
  return { selected: dueRows.length, unavailable: counts.failed + counts.busy, counts, outcomes, persistedResults };
}
