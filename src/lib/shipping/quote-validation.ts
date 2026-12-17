import { rupeesToPaise } from '@/lib/orders/money';
import { createShippingQuoteFingerprint } from '@/lib/shipping/quote-integrity';

export interface ShippingQuoteValidationInput {
  quote: Record<string, unknown> | null | undefined;
  quoteExists: boolean;
  quoteId: string;
  userId: string;
  addressId: string;
  cartFingerprint: string;
  addressFingerprint: string;
  now?: number;
}

export function isShippingQuoteAcknowledgementValid(
  quote: Record<string, unknown>,
  userId: string,
  now = Date.now(),
): boolean {
  if (quote.requiresAcknowledgement !== true) return true;
  const acknowledgement = quote.shippingAcknowledgement as Record<string, unknown> | undefined;
  if (!acknowledgement || typeof quote.id !== 'string' || typeof quote.userId !== 'string' ||
      quote.userId !== userId || quote.currency !== 'INR' || typeof quote.totalShippingAmount !== 'number' ||
      !Number.isFinite(quote.totalShippingAmount) || quote.totalShippingAmount <= 0 ||
      typeof quote.expiresAt !== 'string') return false;
  const expiresAt = Date.parse(quote.expiresAt);
  const acknowledgedAt = typeof acknowledgement.acknowledgedAt === 'string'
    ? Date.parse(acknowledgement.acknowledgedAt)
    : Number.NaN;
  let amountPaise: number;
  try { amountPaise = rupeesToPaise(quote.totalShippingAmount); } catch { return false; }
  let quoteFingerprint: string;
  if (!Array.isArray(quote.supplierGroups) || typeof quote.cartFingerprint !== 'string' ||
      typeof quote.addressFingerprint !== 'string' || typeof quote.destinationPin !== 'string' ||
      typeof quote.addressId !== 'string') return false;
  try { quoteFingerprint = createShippingQuoteFingerprint(quote as never); } catch { return false; }
  return Number.isFinite(expiresAt) && expiresAt > now && Number.isFinite(acknowledgedAt) &&
    acknowledgedAt <= now && acknowledgedAt >= Date.parse(typeof quote.createdAt === 'string' ? quote.createdAt : '') &&
    acknowledgement.userId === userId && acknowledgement.quoteId === quote.id &&
    acknowledgement.amountPaise === amountPaise &&
    acknowledgement.currency === 'INR' && acknowledgement.quoteFingerprint === quoteFingerprint;
}

export function isShippingQuoteValidForCheckout(input: ShippingQuoteValidationInput): boolean {
  const { quote } = input;
  if (!input.quoteExists || !quote || quote.id !== input.quoteId || quote.userId !== input.userId ||
      quote.status !== 'quoted' || quote.currency !== 'INR' || quote.addressId !== input.addressId ||
      quote.cartFingerprint !== input.cartFingerprint || quote.addressFingerprint !== input.addressFingerprint) return false;
  const expiry = typeof quote.expiresAt === 'string' ? Date.parse(quote.expiresAt) : Number.NaN;
  const amount = quote.totalShippingAmount;
  const now = input.now ?? Date.now();
  return Number.isFinite(expiry) && expiry > now && Number.isFinite(amount) && (amount as number) > 0 &&
    Math.abs((amount as number) * 100 - Math.round((amount as number) * 100)) < 0.000001 &&
    typeof quote.destinationPin === 'string' && /^\d{6}$/.test(quote.destinationPin);
}
