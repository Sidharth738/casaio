import { createHash, randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import type { OrderItem, UserAddress } from '@/types';
import type { SupplierPickupMapping } from '@/types/shipment';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerUser } from '@/lib/firebase/server-auth';
import { validatePurchasableProduct, validateShippingAddress } from '@/lib/orders/checkout-validation';
import { rupeesToPaise, paiseToRupees } from '@/lib/orders/money';
import { createPackagingProfileSnapshot, isPackagingProfileId, parsePackagingProfile } from '@/lib/products/packaging-profiles';
import { calculateShippingParcels, groupShippingParcelsBySupplier } from '@/lib/shipping/parcel-calculation';
import { createShippingAddressFingerprint, createShippingCartFingerprint, createShippingQuoteContextId } from '@/lib/shipping/quote-integrity';
import { getShippingQuoteTtlSeconds, MAX_PARCELS_PER_SHIPPING_QUOTE, SHIPPING_RATE_LOOKUP_CONCURRENCY, SHIPPING_QUOTE_DEADLINE_MS, SHIPPING_QUOTE_LEASE_SECONDS } from '@/lib/shipping/quote-config';
import { acquireProductionConcurrencyLease, releaseProductionConcurrencyLease } from '@/lib/security/rate-limit';
import { consumeShippingQuoteRequestLimit, ShippingQuoteLimitError } from '@/lib/shipping/quote-request-control';
import { assertShippingQuoteDeadline, awaitShippingQuoteOperation, ShippingQuoteDeadlineError } from '@/lib/shipping/deadline';
import { selectCheapestPrepaidCourier } from '@/lib/shipping/rate-selection';
import { ShiprocketError, shiprocketClient } from '@/lib/shiprocket/client';

export const runtime = 'nodejs';
export const maxDuration = 120;

const QuoteRequestSchema = z.object({ addressId: z.string().min(1).max(150) }).strict();
const CartLineSchema = z.object({
  productId: z.string().min(1).max(150),
  variantSku: z.string().max(150).optional(),
  quantity: z.number().int().min(1).max(99),
}).strict();

async function mapConcurrent<T, R>(values: T[], concurrency: number, mapper: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= values.length) return;
      results[index] = await mapper(values[index], index);
    }
  });
  const settled = await Promise.allSettled(workers);
  const failure = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results;
}

export async function POST(request: NextRequest) {
  const requestDeadlineAt = Date.now() + SHIPPING_QUOTE_DEADLINE_MS;
  const deadlineSignal = AbortSignal.timeout(SHIPPING_QUOTE_DEADLINE_MS);
  const deadlineExceeded = () => deadlineSignal.aborted || Date.now() >= requestDeadlineAt;
  let user;
  try {
    user = await awaitShippingQuoteOperation(() => requireServerUser(request), requestDeadlineAt);
  } catch {
    return NextResponse.json({ error: 'Shipping estimate request timed out. Please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
  }
  if (!user) return NextResponse.json({ error: 'Please sign in to calculate shipping.' }, { status: 401 });

  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid shipping quote request.' }, { status: 400 }); }
  const parsedRequest = QuoteRequestSchema.safeParse(body);
  if (!parsedRequest.success) return NextResponse.json({ error: 'Select a saved delivery address to calculate shipping.' }, { status: 400 });

  try {
    await awaitShippingQuoteOperation(() => consumeShippingQuoteRequestLimit(user.uid), requestDeadlineAt);
  } catch (error) {
    if (error instanceof ShippingQuoteLimitError) return NextResponse.json({ error: error.message }, { status: error.status, headers: { 'Retry-After': String(error.retryAfterSeconds), 'Cache-Control': 'no-store' } });
    return NextResponse.json({ error: 'Shipping estimates are temporarily unavailable. Please retry later.' }, { status: 503 });
  }

  let cartSnap;
  try {
    cartSnap = await awaitShippingQuoteOperation(() => adminDb.collection('carts').doc(user.uid).get(), requestDeadlineAt);
  } catch {
    return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
  }
  if (deadlineExceeded()) return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
  const rawLines = cartSnap.data()?.items;
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    return NextResponse.json({ error: 'Your saved cart is empty or still syncing. Refresh checkout and try again.' }, { status: 409 });
  }
  const cartLines = rawLines.map((line) => CartLineSchema.safeParse({
    productId: line?.productId,
    ...(typeof line?.variantSku === 'string' ? { variantSku: line.variantSku } : {}),
    quantity: line?.quantity,
  }));
  if (cartLines.some((line) => !line.success)) return NextResponse.json({ error: 'Your saved cart needs to be refreshed before shipping can be estimated.' }, { status: 409 });
  const lines = cartLines.map((line) => (line as { success: true; data: z.infer<typeof CartLineSchema> }).data);
  const lineKeys = lines.map((line) => `${line.productId}::${line.variantSku || ''}`);
  if (new Set(lineKeys).size !== lineKeys.length) return NextResponse.json({ error: 'Your saved cart contains duplicate product variants. Refresh the cart before continuing.' }, { status: 409 });

  const addressId = parsedRequest.data.addressId;
  let addressSnap;
  try {
    addressSnap = await awaitShippingQuoteOperation(() => adminDb.collection('addresses').doc(addressId).get(), requestDeadlineAt);
  } catch {
    return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
  }
  if (deadlineExceeded()) return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
  if (!addressSnap.exists || addressSnap.data()?.userId !== user.uid) {
    return NextResponse.json({ error: 'The selected delivery address is unavailable. Choose a saved address again.' }, { status: 400 });
  }
  const addressRaw = { id: addressSnap.id, ...addressSnap.data() } as UserAddress;
  const addressValidation = validateShippingAddress(addressRaw);
  if (!addressValidation.isValid || !addressValidation.cleanAddress) {
    return NextResponse.json({ error: addressValidation.error || 'Enter a valid delivery address.' }, { status: 400 });
  }
  const address = addressValidation.cleanAddress;

  const verifiedItems: OrderItem[] = [];
  const sellers = new Set<string>();
  for (const line of lines) {
    let productSnap;
    let privateSnap;
    try {
      [productSnap, privateSnap] = await awaitShippingQuoteOperation(() => Promise.all([
        adminDb.collection('products').doc(line.productId).get(),
        adminDb.collection('productPrivate').doc(line.productId).get(),
      ]), requestDeadlineAt);
    } catch {
      return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
    }
    const product = productSnap.data();
    if (deadlineExceeded()) return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
    const privateProduct = privateSnap.data();
    const profileId = privateProduct?.packagingProfileId;
    if (!isPackagingProfileId(profileId)) {
      return NextResponse.json({ error: 'Shipping cannot be estimated because a product has no configured packaging profile.' }, { status: 422 });
    }
    let profileSnap;
    try {
      profileSnap = await awaitShippingQuoteOperation(() => adminDb.collection('packagingProfiles').doc(profileId).get(), requestDeadlineAt);
    } catch {
      return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
    }
    const profile = profileSnap.exists ? parsePackagingProfile(profileId, profileSnap.data()) : null;
    if (!profile?.isActive) {
      return NextResponse.json({ error: 'Shipping cannot be estimated because a product packaging profile is inactive or unconfigured.' }, { status: 422 });
    }
    const snapshot = createPackagingProfileSnapshot(profile, privateProduct?.productWeightKg, new Date().toISOString());
    if (!snapshot) return NextResponse.json({ error: 'A product weight exceeds its configured packaging profile.' }, { status: 422 });
    const trustedProduct = product ? { ...product, packagingProfileSnapshot: snapshot } : undefined;
    const result = validatePurchasableProduct(trustedProduct, line);
    if (!result.isValid || !result.verifiedItem || !result.verifiedItem.packagingProfileSnapshot) {
      return NextResponse.json({ error: result.error || 'A product could not be validated for shipping.' }, { status: 422 });
    }
    verifiedItems.push(result.verifiedItem);
    sellers.add(result.verifiedItem.sellerId);
  }

  const parcelResult = calculateShippingParcels(verifiedItems);
  if (!parcelResult.ok) return NextResponse.json({ error: parcelResult.error }, { status: 422 });
  if (parcelResult.parcels.length > MAX_PARCELS_PER_SHIPPING_QUOTE) {
    return NextResponse.json({ error: `This cart needs more than ${MAX_PARCELS_PER_SHIPPING_QUOTE} separate parcel estimates. Reduce the quantity or contact support.` }, { status: 422 });
  }
  // Shiprocket documents dimensions as integers. Do not invent a rounding policy.
  if (parcelResult.parcels.some((parcel) => ![parcel.lengthCm, parcel.widthCm, parcel.heightCm].every(Number.isSafeInteger))) {
    return NextResponse.json({ error: 'Shipping cannot be estimated until the packaging dimensions use whole centimetres.' }, { status: 422 });
  }

  const mappings = new Map<string, SupplierPickupMapping>();
  for (const sellerId of sellers) {
    let mappingSnap;
    let sellerSnap;
    let userSnap;
    try {
      [mappingSnap, sellerSnap, userSnap] = await awaitShippingQuoteOperation(() => Promise.all([
        adminDb.collection('supplierPickupMappings').doc(sellerId).get(),
        adminDb.collection('sellers').doc(sellerId).get(),
        adminDb.collection('users').doc(sellerId).get(),
      ]), requestDeadlineAt);
    } catch {
      return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
    }
    const mapping = mappingSnap.exists ? { id: mappingSnap.id, ...mappingSnap.data() } as SupplierPickupMapping : null;
    if (deadlineExceeded()) return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
    if (!sellerSnap.exists || sellerSnap.data()?.status !== 'approved' ||
        !userSnap.exists || userSnap.data()?.status !== 'active' || userSnap.data()?.role !== 'seller' || !mapping) {
      return NextResponse.json({ error: 'Shipping cannot be estimated for a supplier that is not active and approved.' }, { status: 422 });
    }
    mappings.set(sellerId, mapping);
  }
  const grouped = groupShippingParcelsBySupplier(parcelResult.parcels, mappings, address.postalCode);
  if (!grouped.ok) return NextResponse.json({ error: grouped.error }, { status: 422 });
  if (deadlineExceeded()) return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });

  const leaseKey = `shiprocket-quote-user:${createHash('sha256').update(user.uid).digest('hex')}`;
  const leaseToken = randomUUID();
  let lease;
  try {
    lease = await awaitShippingQuoteOperation(() => acquireProductionConcurrencyLease(leaseKey, leaseToken, SHIPPING_QUOTE_LEASE_SECONDS), requestDeadlineAt);
  } catch {
    return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
  }
  if (!lease.available) return NextResponse.json({ error: 'Shipping estimates are temporarily unavailable. Please retry later.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  if (!lease.acquired) return NextResponse.json({ error: 'A shipping estimate is already being calculated. Wait for it to finish before retrying.' }, { status: 429, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });

  try {
    const jobs = grouped.groups.flatMap((group) => group.parcels.map((parcel) => ({ group, parcel })));
    const quotedParcels = await mapConcurrent(jobs, SHIPPING_RATE_LOOKUP_CONCURRENCY, async ({ group, parcel }) => {
      assertShippingQuoteDeadline(requestDeadlineAt);
      const response = await shiprocketClient.getCourierServiceability({
        pickup_postcode: group.pickupPin,
        delivery_postcode: group.deliveryPin,
        cod: 0,
        weight: String(parcel.grossWeightKg),
        length: parcel.lengthCm,
        breadth: parcel.widthCm,
        height: parcel.heightCm,
      }, {
        signal: deadlineSignal,
        deadlineAt: requestDeadlineAt,
      });
      const selected = selectCheapestPrepaidCourier(response);
      if (!selected.ok) throw new Error(selected.reason);
      return {
        ...parcel,
        selectedCourierId: selected.courier.courierId,
        selectedCourierName: selected.courier.courierName,
        quotedAmountINR: selected.courier.amountINR,
      };
    });
    const quotedGroups = grouped.groups.map((group) => ({
      ...group,
      parcels: quotedParcels.filter((parcel) => parcel.supplierId === group.supplierId),
    }));
    const totalPaise = quotedGroups.flatMap((group) => group.parcels)
      .reduce((sum, parcel) => sum + rupeesToPaise(parcel.quotedAmountINR), 0);
    if (!Number.isSafeInteger(totalPaise) || totalPaise <= 0) {
      return NextResponse.json({ error: 'No valid prepaid shipping estimate is available for this cart.' }, { status: 422 });
    }

    const createdAt = new Date();
    const quoteId = randomUUID();
    if (deadlineExceeded()) throw new Error('shipping_quote_deadline');
    const contextId = createShippingQuoteContextId(user.uid);
    const quoteRef = adminDb.collection('shippingQuotes').doc(quoteId);
    const contextRef = adminDb.collection('shippingQuoteContexts').doc(contextId);
    const cartFingerprint = createShippingCartFingerprint(verifiedItems);
    const addressFingerprint = createShippingAddressFingerprint(address);
    const quote = {
      id: quoteId,
      userId: user.uid,
      addressId,
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + getShippingQuoteTtlSeconds() * 1000).toISOString(),
      currency: 'INR' as const,
      totalShippingAmount: paiseToRupees(totalPaise),
      supplierGroups: quotedGroups,
      cartFingerprint,
      addressFingerprint,
      destinationPin: address.postalCode,
      status: 'quoted' as const,
      contextId,
      requiresAcknowledgement: false,
    };
    await adminDb.runTransaction(async (transaction) => {
      assertShippingQuoteDeadline(requestDeadlineAt);
      const contextSnap = await transaction.get(contextRef);
      // Firestore transactions cannot be cancelled. If their read runs past the
      // deadline, abort before scheduling any writes in the transaction.
      assertShippingQuoteDeadline(requestDeadlineAt);
      const previous = contextSnap.data();
      const sameCustomerContext = contextSnap.exists && previous?.userId === user.uid;
      const changedPrice = sameCustomerContext && typeof previous?.latestAmountPaise === 'number' && previous.latestAmountPaise !== totalPaise;
      const acknowledgementPending = Boolean(sameCustomerContext && previous?.acknowledgementPending === true) || Boolean(changedPrice);
      const finalizedQuote = {
        ...quote,
        requiresAcknowledgement: acknowledgementPending,
        ...(changedPrice && typeof previous?.latestQuoteId === 'string' ? { comparedToQuoteId: previous.latestQuoteId } : {}),
      };
      transaction.create(quoteRef, finalizedQuote);
      transaction.set(contextRef, {
        userId: user.uid,
        addressId,
        latestQuoteId: quoteId,
        latestAmountPaise: totalPaise,
        cartFingerprint,
        addressFingerprint,
        acknowledgementPending,
        ...(acknowledgementPending ? {} : { acknowledgedQuoteId: quoteId }),
        updatedAt: createdAt.toISOString(),
      });
      Object.assign(quote, finalizedQuote);
    });
    if (deadlineExceeded()) throw new ShippingQuoteDeadlineError();
    return NextResponse.json({
      quoteId,
      currency: quote.currency,
      shippingAmount: quote.totalShippingAmount,
      parcelCount: parcelResult.parcels.length,
      expiresAt: quote.expiresAt,
      requiresAcknowledgement: quote.requiresAcknowledgement,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof ShippingQuoteLimitError) return NextResponse.json({ error: error.message }, { status: error.status, headers: { 'Retry-After': String(error.retryAfterSeconds), 'Cache-Control': 'no-store' } });
    if (deadlineExceeded() || error instanceof ShippingQuoteDeadlineError) return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
    if (error instanceof ShiprocketError && error.code === 'rate_lookup_disabled') {
      return NextResponse.json({ error: 'Shipping estimates are not available yet. Please try again later.' }, { status: 503 });
    }
    if (error instanceof Error && error.message === 'no_serviceable_courier') {
      return NextResponse.json({ error: 'A prepaid courier is not available for one or more parcels at this address.' }, { status: 422 });
    }
    return NextResponse.json({ error: 'Shipping rates could not be confirmed. Please try again later.' }, { status: 503 });
  } finally {
    await releaseProductionConcurrencyLease(leaseKey, leaseToken);
  }
}
