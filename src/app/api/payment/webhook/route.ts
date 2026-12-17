import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { getRazorpayWebhookConfiguration } from '@/lib/payment/razorpay-config';
import { RazorpayConfigurationError } from '@/lib/payment/razorpay-config-core';
import { isValidRazorpayWebhookEventId, isValidRazorpayWebhookEventType, persistRazorpayWebhookInboxEvent } from '@/lib/payment/razorpay-webhook-inbox';
import { digest, processInboxEvent } from '@/lib/payment/razorpay-webhook-processing';

export const runtime = 'nodejs';
const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

async function readBoundedRawBody(request: NextRequest) {
  const reader = request.body?.getReader();
  if (!reader) return Buffer.from(await request.text(), 'utf8');
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_WEBHOOK_BODY_BYTES) {
        await reader.cancel();
        throw new RangeError('webhook_body_too_large');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

function safeEntity(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  return Object.fromEntries(keys.flatMap((key) => {
    const item = source[key];
    if (key === 'amount') return Number.isSafeInteger(item) ? [[key, item]] : [];
    return typeof item === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(item) ? [[key, item]] : [];
  }));
}

function normalizeWebhookEvent(event: unknown) {
  const source = event && typeof event === 'object' && !Array.isArray(event)
    ? event as Record<string, unknown>
    : {};
  const payload = source.payload && typeof source.payload === 'object' && !Array.isArray(source.payload)
    ? source.payload as Record<string, unknown>
    : {};
  const payment = (payload.payment as { entity?: unknown } | undefined)?.entity;
  const refund = (payload.refund as { entity?: unknown } | undefined)?.entity;
  const order = (payload.order as { entity?: unknown } | undefined)?.entity;
  const dispute = (payload.dispute as { entity?: unknown } | undefined)?.entity;
  const paymentSafe = safeEntity(payment, ['id', 'order_id', 'amount', 'currency', 'status']);
  const refundSafe = safeEntity(refund, ['id', 'payment_id', 'amount', 'currency', 'status', 'speed', 'speed_requested', 'speed_processed']);
  const associations: Record<string, string> = {};
  let invalidAssociation = false;
  if (refund && typeof refund === 'object') {
    const { receipt, notes } = refund as { receipt?: unknown; notes?: { orderId?: unknown } };
    if (notes != null && (typeof notes !== 'object' || (Array.isArray(notes) && notes.length > 0))) invalidAssociation = true;
    for (const [name, value] of [['receiptHash', receipt], ['orderNoteHash', notes?.orderId]] as const) {
      if (value == null) continue;
      if (typeof value !== 'string' || !value.length || value.length > 256) invalidAssociation = true;
      else associations[name] = digest(value);
    }
  }
  const orderSafe = safeEntity(order, ['id']);
  const disputeSafe = safeEntity(dispute, ['id', 'payment_id']);
  const eventType = isValidRazorpayWebhookEventType(source.event) ? source.event : 'invalid_payload';
  const refundType = ['refund.created', 'refund.processed', 'refund.failed', 'refund.speed_changed'].includes(eventType);
  const paymentType = ['payment.authorized', 'payment.captured', 'payment.failed'].includes(eventType);
  let validationError: string | undefined;
  if (!isValidRazorpayWebhookEventType(source.event)) validationError = 'invalid_event_type';
  else if (refundType && invalidAssociation) validationError = 'invalid_association';
  else if (refundType && (typeof refundSafe.id !== 'string' || typeof refundSafe.payment_id !== 'string' ||
      !Number.isSafeInteger(refundSafe.amount) || Number(refundSafe.amount) <= 0 ||
      typeof refundSafe.currency !== 'string' || !/^[A-Z]{3}$/.test(refundSafe.currency) ||
      !['pending', 'processed', 'failed'].includes(String(refundSafe.status)))) validationError = 'invalid_refund_payload';
  else if (paymentType && (typeof paymentSafe.id !== 'string' || typeof paymentSafe.order_id !== 'string' ||
      !Number.isSafeInteger(paymentSafe.amount) || Number(paymentSafe.amount) <= 0 ||
      typeof paymentSafe.currency !== 'string' || !/^[A-Z]{3}$/.test(paymentSafe.currency) ||
      !['authorized', 'captured', 'failed'].includes(String(paymentSafe.status)))) validationError = 'invalid_payment_payload';
  else if (!source.payload || typeof source.payload !== 'object' || Array.isArray(source.payload)) validationError = 'unsupported_payload_shape';

  return {
    eventType,
    validationError,
    entityIds: {
      ...(typeof refundSafe.payment_id === 'string' ? { paymentId: refundSafe.payment_id } : {}),
      ...(typeof paymentSafe.id === 'string' ? { paymentId: paymentSafe.id } : {}),
      ...(typeof paymentSafe.order_id === 'string' ? { razorpayOrderId: paymentSafe.order_id } : {}),
      ...(typeof refundSafe.id === 'string' ? { refundId: refundSafe.id } : {}),
      ...(typeof disputeSafe.id === 'string' ? { disputeId: disputeSafe.id } : {}),
    },
    normalizedPayload: {
      ...(Object.keys(paymentSafe).length ? { payment: paymentSafe } : {}),
      ...(Object.keys(refundSafe).length ? { refund: { ...refundSafe, ...associations } } : {}),
      ...(Object.keys(orderSafe).length ? { order: orderSafe } : {}),
      ...(Object.keys(disputeSafe).length ? { dispute: disputeSafe } : {}),
    },
  };
}

/** Authenticated webhook ingress: durable receipt first, then one fenced processing claim. */
export async function POST(request: NextRequest) {
  let configuration: ReturnType<typeof getRazorpayWebhookConfiguration>;
  try {
    configuration = getRazorpayWebhookConfiguration();
  } catch (error: unknown) {
    return error instanceof RazorpayConfigurationError
      ? NextResponse.json({ error: 'Payment webhook configuration is invalid' }, { status: 503 })
      : NextResponse.json({ error: 'Payment webhook is not configured' }, { status: 503 });
  }

  const eventId = request.headers.get('x-razorpay-event-id') || '';
  if (!isValidRazorpayWebhookEventId(eventId)) {
    return NextResponse.json({ error: 'Missing or invalid Razorpay event ID' }, { status: 400 });
  }
  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BODY_BYTES) {
    return NextResponse.json({ error: 'Webhook payload is too large' }, { status: 413 });
  }

  let rawBody: Buffer;
  try {
    rawBody = await readBoundedRawBody(request);
  } catch (error) {
    if (error instanceof RangeError && error.message === 'webhook_body_too_large') {
      return NextResponse.json({ error: 'Webhook payload is too large' }, { status: 413 });
    }
    return NextResponse.json({ error: 'Webhook payload could not be read' }, { status: 400 });
  }
  if (rawBody.byteLength > MAX_WEBHOOK_BODY_BYTES) {
    return NextResponse.json({ error: 'Webhook payload is too large' }, { status: 413 });
  }
  const providedSignature = request.headers.get('x-razorpay-signature') || '';
  const expectedSignature = createHmac('sha256', configuration.secret).update(rawBody).digest('hex');
  const expectedBytes = Buffer.from(expectedSignature);
  const providedBytes = Buffer.from(providedSignature);
  if (expectedBytes.length !== providedBytes.length || !timingSafeEqual(expectedBytes, providedBytes)) {
    return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 400 });
  }

  let parsedEvent: unknown;
  let parseError: string | undefined;
  try {
    parsedEvent = JSON.parse(rawBody.toString('utf8'));
  } catch {
    parseError = 'invalid_payload';
  }
  const normalized = normalizeWebhookEvent(parsedEvent);
  const payloadHash = createHash('sha256').update(rawBody).digest('hex');
  let receipt: Awaited<ReturnType<typeof persistRazorpayWebhookInboxEvent>>;
  try {
    receipt = await persistRazorpayWebhookInboxEvent(adminDb, {
      mode: configuration.mode,
      eventId,
      eventType: parseError ? 'invalid_payload' : normalized.eventType,
      payloadHash,
      entityIds: normalized.entityIds,
      normalizedPayload: normalized.normalizedPayload,
      validationError: parseError || normalized.validationError,
    });
  } catch {
    console.error('Razorpay webhook receipt persistence failed');
    return NextResponse.json({ error: 'Webhook receipt could not be stored' }, { status: 503 });
  }

  if (receipt.kind === 'invalid_event_id' || receipt.kind === 'invalid_payload_hash') {
    return NextResponse.json({ error: 'Webhook event identity is invalid' }, { status: 400 });
  }
  if (receipt.kind === 'conflict') {
    return NextResponse.json({ received: true, manualReview: true });
  }
  if (receipt.kind === 'duplicate' && ['processed', 'applied', 'duplicate', 'conflicting', 'ignored', 'manual_review'].includes(receipt.state)) {
    return NextResponse.json({
      received: true, duplicate: true,
      outcome: receipt.state === 'processed' ? 'legacy_unverified' : receipt.state,
      manualReview: ['manual_review', 'conflicting'].includes(receipt.state),
    });
  }
  if (receipt.state === 'manual_review' || receipt.state === 'conflicting') {
    return NextResponse.json({ received: true, outcome: receipt.state, manualReview: true });
  }

  try {
    const decision = await processInboxEvent(receipt.eventKey);
    return NextResponse.json({ received: true, outcome: decision.outcome }, { status: decision.status });
  } catch {
    return NextResponse.json({ error: 'Webhook processing unavailable' }, { status: 503 });
  }
}
