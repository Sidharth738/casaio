import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerUser } from '@/lib/firebase/server-auth';
import { rupeesToPaise } from '@/lib/orders/money';
import { createShippingQuoteContextId, createShippingQuoteFingerprint } from '@/lib/shipping/quote-integrity';
import { isShippingQuoteAcknowledgementValid } from '@/lib/shipping/quote-validation';

export const runtime = 'nodejs';

const RequestSchema = z.object({ quoteId: z.string().uuid() }).strict();

function response(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** Records the authenticated customer's explicit confirmation of this exact server quote. */
export async function POST(request: NextRequest) {
  const user = await requireServerUser(request);
  if (!user) return response({ error: 'Authentication required' }, 401);
  let body: unknown;
  try { body = await request.json(); } catch { return response({ error: 'Invalid shipping confirmation request' }, 400); }
  const parsed = RequestSchema.safeParse(body);
  if (!parsed.success) return response({ error: 'A valid shipping quote is required' }, 400);

  const quoteRef = adminDb.collection('shippingQuotes').doc(parsed.data.quoteId);
  try {
    const result = await adminDb.runTransaction(async (transaction) => {
      const initial = await transaction.get(quoteRef);
      const quote = initial.data() as Record<string, unknown> | undefined;
      if (!initial.exists || !quote || quote.id !== parsed.data.quoteId || quote.userId !== user.uid ||
          quote.status !== 'quoted' || typeof quote.addressId !== 'string' || typeof quote.expiresAt !== 'string') {
        return { kind: 'missing' as const };
      }
      const contextRef = adminDb.collection('shippingQuoteContexts')
        .doc(createShippingQuoteContextId(user.uid));
      const consumptionRef = adminDb.collection('shippingQuoteConsumptions').doc(parsed.data.quoteId);
      const [contextSnap, consumptionSnap] = await Promise.all([
        transaction.get(contextRef), transaction.get(consumptionRef),
      ]);
      const context = contextSnap.data();
      if (!contextSnap.exists || context?.userId !== user.uid || context?.latestQuoteId !== parsed.data.quoteId ||
          context?.latestAmountPaise !== rupeesToPaise(typeof quote.totalShippingAmount === 'number' ? quote.totalShippingAmount : NaN) ||
          context?.cartFingerprint !== quote.cartFingerprint || context?.addressFingerprint !== quote.addressFingerprint) {
        return { kind: 'stale' as const };
      }
      if (consumptionSnap.exists) return { kind: 'consumed' as const };
      const nowMs = Date.now();
      const expiresAt = Date.parse(quote.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) return { kind: 'expired' as const };
      if (quote.requiresAcknowledgement !== true) return { kind: 'not_required' as const };
      if (isShippingQuoteAcknowledgementValid(quote, user.uid, nowMs)) return { kind: 'acknowledged' as const };
      if (quote.currency !== 'INR' || typeof quote.totalShippingAmount !== 'number' ||
          !Number.isFinite(quote.totalShippingAmount) || quote.totalShippingAmount <= 0) {
        return { kind: 'invalid' as const };
      }

      transaction.update(quoteRef, {
        shippingAcknowledgement: {
          userId: user.uid,
          quoteId: parsed.data.quoteId,
          amountPaise: rupeesToPaise(quote.totalShippingAmount),
          currency: 'INR',
          quoteFingerprint: createShippingQuoteFingerprint(quote as never),
          acknowledgedAt: new Date(nowMs).toISOString(),
        },
      });
      transaction.update(contextRef, {
        acknowledgementPending: false,
        acknowledgedQuoteId: parsed.data.quoteId,
        updatedAt: new Date(nowMs).toISOString(),
      });
      return { kind: 'acknowledged' as const };
    });

    if (result.kind === 'missing') return response({ error: 'Shipping quote was not found' }, 404);
    if (result.kind === 'stale') return response({ error: 'This shipping estimate has been replaced. Refresh it and review the current amount.' }, 409);
    if (result.kind === 'consumed') return response({ error: 'This shipping estimate has already been used.' }, 409);
    if (result.kind === 'expired') return response({ error: 'This shipping estimate expired. Request a new estimate.' }, 409);
    if (result.kind === 'invalid') return response({ error: 'Shipping estimate could not be confirmed. Request a new estimate.' }, 409);
    return response({ acknowledged: true });
  } catch {
    return response({ error: 'Shipping estimate could not be confirmed. Please retry.' }, 503);
  }
}
