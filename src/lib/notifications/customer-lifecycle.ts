import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { isContactEmailConfigured, isValidEmail, sendCustomerLifecycleEmail } from '@/lib/email/contact-mail';
import { rupeesToPaise } from '@/lib/orders/money';

export type CustomerLifecycleNotificationType = 'order' | 'payment' | 'fulfillment' | 'return' | 'refund';
const EMAIL_DELIVERY_LEASE_MS = 2 * 60 * 1000;

type CustomerLifecycleEvent = {
  sourceId: string;
  type: CustomerLifecycleNotificationType;
  title: string;
  message: string;
  link: string;
};

type MailSender = (input: { to: string; subject: string; message: string; path: string }) => Promise<boolean>;

function deterministicId(kind: string, sourceId: string) {
  return createHash('sha256').update(`casaio-customer-lifecycle-v1\0${kind}\0${sourceId}`).digest('hex');
}

function safePath(value: string) {
  return value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') ? value : '/account/orders';
}

function validEvent(event: CustomerLifecycleEvent) {
  return typeof event.sourceId === 'string' && event.sourceId.length > 0 && event.sourceId.length <= 300 &&
    ['order', 'payment', 'fulfillment', 'return', 'refund'].includes(event.type) &&
    event.title.trim().length > 0 && event.title.length <= 120 && event.message.trim().length > 0 && event.message.length <= 500;
}

/** Records the in-app item and private email outbox together; SMTP runs only after commit. */
export async function recordCustomerLifecycleNotification(
  event: CustomerLifecycleEvent & { userId: string; orderId: string; email?: string },
  options: { db?: Firestore; sendEmail?: MailSender; attemptEmail?: boolean } = {},
) {
  const db = options.db || adminDb;
  if (!validEvent(event) || !event.userId || event.userId.length > 128 || !event.orderId || event.orderId.length > 150) {
    return { kind: 'invalid' as const };
  }
  const id = deterministicId(event.type, event.sourceId);
  const notificationRef = db.collection('notifications').doc(id);
  const outboxRef = db.collection('notificationEmailOutbox').doc(id);
  const createdAt = new Date().toISOString();
  const email = typeof event.email === 'string' && isValidEmail(event.email) ? event.email.trim() : null;
  const path = safePath(event.link);
  const subject = `Casaio: ${event.title}`.slice(0, 160);
  const emailMessage = `${event.message}\n\nOrder reference: ${event.orderId}`;

  const recorded = await db.runTransaction(async (tx) => {
    const [notificationSnap, outboxSnap] = await Promise.all([tx.get(notificationRef), tx.get(outboxRef)]);
    if (notificationSnap.exists !== outboxSnap.exists) return { kind: 'conflict' as const };
    if (notificationSnap.exists) {
      const notification = notificationSnap.data()!;
      const outbox = outboxSnap.data()!;
      const sameNotification = notification.userId === event.userId && notification.orderId === event.orderId &&
        notification.sourceEventId === id && notification.type === event.type;
      const sameOutbox = outbox.userId === event.userId && outbox.orderId === event.orderId &&
        outbox.sourceEventId === id && outbox.notificationId === id && outbox.eventType === event.type;
      return sameNotification && sameOutbox ? { kind: 'duplicate' as const } : { kind: 'conflict' as const };
    }
    tx.create(notificationRef, {
      userId: event.userId,
      orderId: event.orderId,
      sourceEventId: id,
      title: event.title.trim(),
      message: event.message.trim(),
      type: event.type,
      link: path,
      read: false,
      createdAt,
    });
    tx.create(outboxRef, {
      schemaVersion: 1,
      eventType: event.type,
      notificationId: id,
      sourceEventId: id,
      userId: event.userId,
      orderId: event.orderId,
      to: email,
      subject,
      message: emailMessage,
      path,
      state: email ? (isContactEmailConfigured() ? 'queued' : 'not_configured') : 'not_addressable',
      attemptCount: 0,
      createdAt,
      updatedAt: createdAt,
    });
    return { kind: 'created' as const };
  });

  if (recorded.kind === 'conflict') return { ...recorded, notificationId: id };
  let emailState: string | undefined;
  if (email && options.attemptEmail !== false && isContactEmailConfigured()) {
    emailState = await attemptNotificationEmail(id, { db, sendEmail: options.sendEmail });
  } else if (email) {
    emailState = 'not_configured';
  } else {
    emailState = 'not_addressable';
  }
  return { kind: recorded.kind, notificationId: id, emailState };
}

async function attemptNotificationEmail(
  outboxId: string,
  options: { db?: Firestore; sendEmail?: MailSender; retry?: boolean } = {},
) {
  const db = options.db || adminDb;
  const outboxRef = db.collection('notificationEmailOutbox').doc(outboxId);
  if (!isContactEmailConfigured() && !options.sendEmail) {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(outboxRef);
      if (snap.exists && ['queued', 'retryable_failure'].includes(String(snap.data()?.state))) {
        tx.update(outboxRef, { state: 'not_configured', updatedAt: new Date().toISOString() });
      }
    });
    return 'not_configured';
  }
  const claimId = randomUUID();
  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(outboxRef);
    if (!snap.exists) return null;
    const outbox = snap.data()!;
    if (outbox.state === 'sending' && Number.isSafeInteger(outbox.claimExpiresAt) && Number(outbox.claimExpiresAt) <= Date.now()) {
      tx.update(outboxRef, {
        state: 'delivery_unknown', claimId: null, claimExpiresAt: null,
        to: null, subject: null, message: null, path: null, updatedAt: new Date().toISOString(),
      });
      return { kind: 'unknown' as const };
    }
    const allowed = options.retry
      ? ['queued', 'retryable_failure', 'not_configured'].includes(String(outbox.state))
      : ['queued', 'retryable_failure', 'not_configured'].includes(String(outbox.state));
    if (!allowed || !isValidEmail(String(outbox.to || '')) || Number(outbox.attemptCount || 0) >= 5) return null;
    tx.update(outboxRef, {
      state: 'sending', claimId, attemptCount: Number(outbox.attemptCount || 0) + 1,
      claimExpiresAt: Date.now() + EMAIL_DELIVERY_LEASE_MS,
      lastAttemptAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    return { kind: 'claimed' as const, email: {
      to: String(outbox.to), subject: String(outbox.subject), message: String(outbox.message), path: String(outbox.path),
    } };
  });
  if (!claim) return 'not_retryable';
  if (claim.kind === 'unknown') return 'delivery_unknown';

  let state: 'sent' | 'retryable_failure' | 'delivery_unknown' = 'delivery_unknown';
  try {
    const accepted = await (options.sendEmail || sendCustomerLifecycleEmail)(claim.email);
    state = accepted ? 'sent' : 'retryable_failure';
  } catch {
    // SMTP may have accepted the message before a connection was lost; never auto-resend that ambiguity.
    state = 'delivery_unknown';
  }
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(outboxRef);
    if (!snap.exists || snap.data()?.claimId !== claimId || snap.data()?.state !== 'sending') return;
    tx.update(outboxRef, {
      state, ...(state === 'sent' ? { sentAt: new Date().toISOString() } : {}),
      claimId: null, claimExpiresAt: null,
      ...(state === 'sent' || state === 'delivery_unknown' ? { to: null, subject: null, message: null, path: null } : {}),
      updatedAt: new Date().toISOString(),
    });
  });
  return state;
}

export async function retryCustomerNotificationEmail(outboxId: string, db = adminDb) {
  if (!/^[a-f0-9]{64}$/.test(outboxId)) return { kind: 'invalid' as const };
  const state = await attemptNotificationEmail(outboxId, { db, retry: true });
  return { kind: state === 'not_retryable' ? 'not_retryable' as const : 'attempted' as const, state };
}

export async function listCustomerNotificationEmailOutbox(db = adminDb) {
  const collection = db.collection('notificationEmailOutbox');
  const initial = await collection.orderBy('createdAt', 'desc').limit(100).get();
  await Promise.all(initial.docs.map(async (doc) => {
    const value = doc.data();
    if (value.state !== 'sending' || !Number.isSafeInteger(value.claimExpiresAt) || Number(value.claimExpiresAt) > Date.now()) return;
    await db.runTransaction(async (tx) => {
      const current = await tx.get(doc.ref);
      const row = current.data();
      if (!current.exists || row?.state !== 'sending' || !Number.isSafeInteger(row.claimExpiresAt) || Number(row.claimExpiresAt) > Date.now()) return;
      tx.update(doc.ref, {
        state: 'delivery_unknown', claimId: null, claimExpiresAt: null,
        to: null, subject: null, message: null, path: null, updatedAt: new Date().toISOString(),
      });
    });
  }));
  const snapshot = await collection.orderBy('createdAt', 'desc').limit(100).get();
  return snapshot.docs.flatMap((doc) => {
    const value = doc.data();
    if (!['queued', 'not_configured', 'retryable_failure', 'delivery_unknown', 'sending'].includes(String(value.state))) return [];
    return [{
      id: doc.id,
      eventType: typeof value.eventType === 'string' ? value.eventType : 'unknown',
      orderId: typeof value.orderId === 'string' ? value.orderId : null,
      state: String(value.state),
      attemptCount: Number.isSafeInteger(value.attemptCount) ? value.attemptCount : 0,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : null,
    }];
  });
}

async function orderEvent(db: Firestore, orderId: string, event: Omit<CustomerLifecycleEvent, 'link'>, allowReconciliation = false) {
  const orderSnap = await db.collection('orders').doc(orderId).get();
  if (!orderSnap.exists) return { kind: 'missing' as const };
  const order = orderSnap.data()!;
  const userId = typeof order.customerId === 'string' ? order.customerId : '';
  const email = typeof order.customerDetails?.email === 'string' ? order.customerDetails.email : undefined;
  if (!userId || (!allowReconciliation && order.payment?.reconciliationRequired === true)) return { kind: 'blocked' as const };
  return recordCustomerLifecycleNotification({
    ...event, userId, orderId, email, link: `/account/orders/${encodeURIComponent(orderId)}`,
  }, { db });
}

export async function notifyOrderPlaced(orderId: string, db = adminDb) {
  const orderSnap = await db.collection('orders').doc(orderId).get();
  if (!orderSnap.exists) return { kind: 'missing' as const };
  const order = orderSnap.data()!;
  if (order.orderStatus === 'cancelled') return { kind: 'blocked' as const };
  const orderNumber = typeof order.orderNumber === 'string' ? order.orderNumber : orderId;
  const pending = order.payment?.method === 'razorpay' && order.payment?.status !== 'captured';
  return orderEvent(db, orderId, {
    sourceId: `order-placed:${orderId}`, type: 'order', title: 'Order placed',
    message: pending
      ? `Order #${orderNumber} has been placed. Payment is still being verified; we will update you after Razorpay confirms it.`
      : `Order #${orderNumber} has been placed. View the latest order details in your Casaio account.`,
  }, true);
}

export async function notifyPersistedRazorpayEvent(eventKey: string, db = adminDb) {
  const receiptSnap = await db.collection('razorpayWebhookEvents').doc(eventKey).get();
  if (!receiptSnap.exists) return { kind: 'missing' as const };
  const receipt = receiptSnap.data()!;
  if (receipt.schemaVersion !== 2 || !['applied', 'duplicate'].includes(String(receipt.state))) return { kind: 'blocked' as const };
  const payload = receipt.normalizedPayload as Record<string, unknown> | undefined;
  const entityIds = receipt.entityIds as Record<string, unknown> | undefined;
  if (receipt.eventType === 'payment.captured') {
    const payment = payload?.payment as Record<string, unknown> | undefined;
    const paymentId = payment?.id;
    const razorpayOrderId = payment?.order_id;
    if (payment?.status !== 'captured' || typeof paymentId !== 'string' || typeof razorpayOrderId !== 'string' ||
        payment.currency !== 'INR' || !Number.isSafeInteger(payment.amount) || entityIds?.paymentId !== paymentId) return { kind: 'blocked' as const };
    const orders = await db.collection('orders').where('payment.razorpayOrderId', '==', razorpayOrderId).limit(2).get();
    if (orders.size !== 1) return { kind: 'blocked' as const };
    const order = orders.docs[0].data();
    if (order.payment?.method !== 'razorpay' || order.payment.status !== 'captured' || order.payment.razorpayPaymentId !== paymentId ||
        order.payment.reconciliationRequired === true ||
        !Number.isSafeInteger(order.pricing?.totalAmount) || rupeesToPaise(Number(order.pricing.totalAmount)) !== payment.amount) {
      return { kind: 'blocked' as const };
    }
    const orderNumber = typeof order.orderNumber === 'string' ? order.orderNumber : orders.docs[0].id;
    return orderEvent(db, orders.docs[0].id, {
      sourceId: `payment-captured:${orders.docs[0].id}:${paymentId}`, type: 'payment', title: 'Payment confirmed',
      message: `Razorpay confirmed payment for order #${orderNumber}. Your order is now confirmed.`,
    });
  }
  if (receipt.eventType === 'refund.processed') {
    const refund = payload?.refund as Record<string, unknown> | undefined;
    const refundId = refund?.id;
    const paymentId = refund?.payment_id;
    if (!['live', 'test'].includes(String(receipt.mode)) || refund?.status !== 'processed' || typeof refundId !== 'string' || typeof paymentId !== 'string' ||
        refund.currency !== 'INR' || !Number.isSafeInteger(refund.amount) || entityIds?.refundId !== refundId || entityIds?.paymentId !== paymentId) {
      return { kind: 'blocked' as const };
    }
    const orders = await db.collection('orders').where('payment.razorpayPaymentId', '==', paymentId).limit(2).get();
    if (orders.size !== 1) return { kind: 'blocked' as const };
    const order = orders.docs[0].data();
    if (order.payment?.method !== 'razorpay' || order.payment.reconciliationRequired === true ||
        order.payment.status !== 'refunded' || order.payment.refundedAmountPaise !== refund.amount ||
        order.payment.razorpayRefundId !== refundId) return { kind: 'blocked' as const };
    return orderEvent(db, orders.docs[0].id, {
      sourceId: `refund-processed:${orders.docs[0].id}:${receipt.mode}:${paymentId}:${refundId}`, type: 'refund', title: 'Refund status updated',
      message: 'Razorpay has confirmed a refund for this order. This is a provider status update; your bank may take additional time to display the funds.',
    });
  }
  return { kind: 'ignored' as const };
}

export async function notifyManualShipmentRecorded(shipmentId: string, sourceId: string, db = adminDb) {
  const shipmentSnap = await db.collection('shipments').doc(shipmentId).get();
  if (!shipmentSnap.exists) return { kind: 'missing' as const };
  const shipment = shipmentSnap.data()!;
  const historySnap = await db.collection('shipments').doc(shipmentId).collection('history').doc(sourceId).get();
  if (!historySnap.exists) return { kind: 'missing' as const };
  const history = historySnap.data()!;
  const recordedState = history.newState as Record<string, unknown> | undefined;
  if (shipment.manualOperations !== true || shipment.statusSource !== 'manual_admin' || shipment.reconciliationRequired === true ||
      history.action !== 'manual_shipment_updated' ||
      !['awb_assigned', 'in_transit', 'picked_up', 'dispatched', 'shipped', 'out_for_delivery'].includes(String(recordedState?.status)) ||
      String(recordedState?.status) !== String(shipment.status) ||
      typeof recordedState?.awbNumber !== 'string' || !recordedState.awbNumber || recordedState.awbNumber !== shipment.awbNumber ||
      !recordedState.courierName || typeof recordedState.courierName !== 'string' ||
      recordedState.courierName !== shipment.courierName || !recordedState.bookedAt || !shipment.bookedAt) return { kind: 'blocked' as const };
  return orderEvent(db, String(shipment.orderId || ''), {
    sourceId: `manual-shipment:${shipmentId}:${sourceId}`, type: 'fulfillment', title: 'Shipment details recorded',
    message: 'Casaio has recorded shipment and tracking details for your order. Check your account for the latest information; no delivery date is guaranteed.',
  });
}

export async function notifyShiprocketTrackingEvent(shipmentId: string, sourceId: string, db = adminDb) {
  const shipmentRef = db.collection('shipments').doc(shipmentId);
  const eventRef = shipmentRef.collection('events').doc(sourceId);
  const [shipmentSnap, eventSnap] = await Promise.all([shipmentRef.get(), eventRef.get()]);
  if (!shipmentSnap.exists || !eventSnap.exists) return { kind: 'missing' as const };
  const shipment = shipmentSnap.data()!;
  const event = eventSnap.data()!;
  if (event.appliedToShipment !== true || shipment.statusSource !== 'shiprocket' || shipment.reconciliationRequired === true ||
      typeof event.receivedAt !== 'string' || shipment.latestProviderEventAt !== event.receivedAt ||
      shipment.latestProviderStatusId !== (event.shipmentStatusId ?? null) ||
      !['shipped', 'out_for_delivery', 'delivered'].includes(String(shipment.status))) return { kind: 'blocked' as const };
  const text = shipment.status === 'delivered'
    ? 'The carrier has marked your shipment as delivered.'
    : shipment.status === 'out_for_delivery'
      ? 'The carrier has updated your shipment to out for delivery.'
      : 'The carrier has confirmed that your shipment is in transit.';
  return orderEvent(db, String(shipment.orderId || ''), {
    sourceId: `shiprocket:${shipmentId}:${sourceId}`, type: 'fulfillment', title: 'Tracking information updated', message: text,
  });
}

export async function notifyReturnRequest(returnId: string, db = adminDb) {
  const returnSnap = await db.collection('returnRequests').doc(returnId).get();
  if (!returnSnap.exists) return { kind: 'missing' as const };
  const record = returnSnap.data()!;
  const orderId = typeof record.orderId === 'string' ? record.orderId : '';
  const requestEventSnap = await db.collection('returnRequests').doc(returnId).collection('events').doc('v1').get();
  if (!requestEventSnap.exists) return { kind: 'blocked' as const };
  const requestEvent = requestEventSnap.data()!;
  if (requestEvent.actorRole !== 'customer' || requestEvent.nextVersion !== 1 ||
      !['requested', 'evidence_review'].includes(String(requestEvent.nextState))) return { kind: 'blocked' as const };
  const orderSnap = await db.collection('orders').doc(orderId).get();
  if (!orderSnap.exists || orderSnap.data()?.customerId !== record.customerId) return { kind: 'blocked' as const };
  const state = String(requestEvent.nextState);
  const message = state === 'evidence_review'
    ? 'Your return request has been received. We are manually verifying delivery information before confirming eligibility.'
    : 'Your return request has been received and is being reviewed. It has not been approved and no refund has been issued.';
  return orderEvent(db, orderId, {
    sourceId: `return-request:${returnId}`, type: 'return', title: 'Return request received', message,
  }, true);
}

export async function notifyReturnDecision(returnId: string, stateVersion: number, db = adminDb) {
  if (!Number.isSafeInteger(stateVersion) || stateVersion < 1) return { kind: 'invalid' as const };
  const returnRef = db.collection('returnRequests').doc(returnId);
  const [returnSnap, eventSnap] = await Promise.all([
    returnRef.get(), returnRef.collection('events').doc(`v${stateVersion}`).get(),
  ]);
  if (!returnSnap.exists || !eventSnap.exists || returnSnap.data()?.stateVersion !== stateVersion) return { kind: 'missing' as const };
  if (eventSnap.data()?.nextVersion !== stateVersion || eventSnap.data()?.nextState !== returnSnap.data()?.state) return { kind: 'blocked' as const };
  const state = String(returnSnap.data()?.state);
  const message = state === 'approved'
    ? 'Your return request has been approved. This does not mean a refund has been issued.'
    : state === 'rejected'
      ? 'A decision has been recorded for your return request. Review the request details in your account.'
      : state === 'evidence_review'
        ? 'We are manually verifying delivery information before confirming return eligibility.'
        : state === 'closed'
          ? 'Your return request has been closed. Review its latest details in your account.'
          : `Your return request status was updated to ${state.replaceAll('_', ' ')}.`;
  return orderEvent(db, String(returnSnap.data()?.orderId || ''), {
    sourceId: `return-decision:${returnId}:v${stateVersion}`, type: 'return', title: 'Return decision updated', message,
  }, true);
}

export async function notifyVerifiedManualRefundCase(caseId: string, db = adminDb) {
  const caseSnap = await db.collection('manualRefundCases').doc(caseId).get();
  if (!caseSnap.exists) return { kind: 'missing' as const };
  const record = caseSnap.data()!;
  if (record.state !== 'provider_processed_verified' || record.reconciliationRequired === true ||
      typeof record.providerRefundId !== 'string' || typeof record.paymentId !== 'string' ||
      typeof record.verifiedProviderFactId !== 'string' || !Number.isSafeInteger(record.amountPaise) ||
      Number(record.amountPaise) <= 0 || record.currency !== 'INR') return { kind: 'blocked' as const };
  const factSnap = await db.collection('manualRefundProviderFacts').doc(record.verifiedProviderFactId).get();
  if (!factSnap.exists) return { kind: 'blocked' as const };
  const fact = factSnap.data()!;
  if (fact.recordPurpose !== 'provider_evidence_only_no_financial_posting' || fact.provider !== 'razorpay' ||
      !['live', 'test'].includes(String(fact.mode)) || fact.refundId !== record.providerRefundId ||
      fact.paymentId !== record.paymentId || fact.orderId !== record.orderId ||
      fact.amountPaise !== record.amountPaise || fact.currency !== 'INR') return { kind: 'blocked' as const };
  const orderSnap = await db.collection('orders').doc(String(record.orderId || '')).get();
  if (!orderSnap.exists || orderSnap.data()?.payment?.method !== 'razorpay' ||
      orderSnap.data()?.payment?.razorpayPaymentId !== record.paymentId || orderSnap.data()?.payment?.reconciliationRequired === true) {
    return { kind: 'blocked' as const };
  }
  return orderEvent(db, String(record.orderId), {
    sourceId: `refund-processed:${record.orderId}:${fact.mode}:${record.paymentId}:${record.providerRefundId}`, type: 'refund', title: 'Refund status updated',
    message: 'Razorpay refund processing has been verified for this order. Your bank may take additional time to display the funds.',
  });
}

