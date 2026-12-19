import { createHash, randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import type { OrderItem, UserAddress } from '@/types';
import type { SupplierPickupMapping } from '@/types/shipment';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerUser } from '@/lib/firebase/server-auth';
import { validatePurchasableProduct, validateShippingAddress } from '@/lib/orders/checkout-validation';
import { rupeesToPaise, paiseToRupees } from '@/lib/orders/money';
import { parseProductPackageDimensions } from '@/lib/products/package-dimensions';
import { getSupplierShippingEligibilityIssues } from '@/lib/shipping/product-readiness';
import { calculateShippingParcels, groupShippingParcelsBySupplier } from '@/lib/shipping/parcel-calculation';
import { createShippingAddressFingerprint, createShippingCartFingerprint, createShippingQuoteContextId } from '@/lib/shipping/quote-integrity';
import { getShippingQuoteTtlSeconds, MAX_PARCELS_PER_SHIPPING_QUOTE, SHIPPING_RATE_LOOKUP_CONCURRENCY, SHIPPING_QUOTE_DEADLINE_MS, SHIPPING_QUOTE_LEASE_SECONDS } from '@/lib/shipping/quote-config';
import { acquireProductionConcurrencyLease, releaseProductionConcurrencyLease, type DistributedFailureDiagnostic } from '@/lib/security/rate-limit';
import { consumeShippingQuoteRequestLimit, ShippingQuoteLimitError } from '@/lib/shipping/quote-request-control';
import { assertShippingQuoteDeadline, awaitShippingQuoteOperation, ShippingQuoteDeadlineError } from '@/lib/shipping/deadline';
import { selectCheapestPrepaidCourier } from '@/lib/shipping/rate-selection';
import { ShiprocketError, shiprocketClient } from '@/lib/shiprocket/client';

export const runtime = 'nodejs';
export const maxDuration = 120;

const QuoteRequestSchema = z.object({ addressId: z.string().min(1).max(150) }).strict();
const LOCAL_TEST_SHIPPING_FEE_INR = 5;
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

type ShippingQuoteDiagnosticStage =
  | 'auth_session'
  | 'per_user_rate_limit'
  | 'cart_lookup'
  | 'address_lookup'
  | 'product_lookup'
  | 'packaging_profile_lookup'
  | 'supplier_lookup'
  | 'per_user_concurrency_lease'
  | 'global_provider_rate_limit'
  | 'shiprocket_serviceability'
  | 'quote_persistence';

function safeDiagnosticCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && /^[A-Za-z0-9_/-]{1,40}$/.test(code)) return code;
  if (error instanceof Error && /^[A-Za-z0-9_]{1,40}$/.test(error.name)) return error.name;
  return null;
}

function logShippingQuote503(input: {
  requestId: string;
  stage: ShippingQuoteDiagnosticStage;
  errorCategory: string;
  providerHttpStatus?: number | null;
  errorCode?: string | null;
  reachedShiprocketServiceability: boolean;
  shiprocketHttpCallAttempted: boolean;
  diagnostic?: DistributedFailureDiagnostic;
  parcelCount?: number | null;
}) {
  console.error(JSON.stringify({
    event: 'shipping_quote_503',
    requestId: input.requestId,
    stage: input.stage,
    httpResponseStatus: 503,
    errorCategory: input.diagnostic?.errorCategory ?? input.errorCategory,
    providerHttpStatus: input.diagnostic?.httpStatus ?? input.providerHttpStatus ?? null,
    errorCode: input.diagnostic?.errorCode ?? input.errorCode ?? null,
    reachedShiprocketServiceability: input.reachedShiprocketServiceability,
    shiprocketHttpCallAttempted: input.shiprocketHttpCallAttempted,
    ...(input.diagnostic ? {
      hasUpstashUrl: input.diagnostic.hasUrl,
      hasUpstashToken: input.diagnostic.hasToken,
      requireDistributed: input.diagnostic.requireDistributed,
    } : {}),
    ...(input.parcelCount !== undefined ? { parcelCount: input.parcelCount } : {}),
  }));
}

function deadline503Response(
  requestId: string,
  stage: ShippingQuoteDiagnosticStage,
  error?: unknown,
  parcelCount?: number | null,
) {
  logShippingQuote503({
    requestId,
    stage,
    errorCategory: error instanceof ShippingQuoteDeadlineError || error === undefined
      ? 'request_deadline_exceeded'
      : 'unexpected_error',
    errorCode: error ? safeDiagnosticCode(error) : 'ShippingQuoteDeadlineError',
    reachedShiprocketServiceability: false,
    shiprocketHttpCallAttempted: false,
    ...(parcelCount !== undefined ? { parcelCount } : {}),
  });
  return NextResponse.json(
    { error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' },
    { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } },
  );
}

export async function POST(request: NextRequest) {
  const requestId = randomUUID().slice(0, 8);
  const requestDeadlineAt = Date.now() + SHIPPING_QUOTE_DEADLINE_MS;
  const deadlineSignal = AbortSignal.timeout(SHIPPING_QUOTE_DEADLINE_MS);
  const deadlineExceeded = () => deadlineSignal.aborted || Date.now() >= requestDeadlineAt;
  let user;
  try {
    user = await awaitShippingQuoteOperation(() => requireServerUser(request), requestDeadlineAt);
  } catch (error) {
    logShippingQuote503({
      requestId,
      stage: 'auth_session',
      errorCategory: error instanceof ShippingQuoteDeadlineError ? 'request_deadline_exceeded' : 'unexpected_error',
      errorCode: safeDiagnosticCode(error),
      reachedShiprocketServiceability: false,
      shiprocketHttpCallAttempted: false,
    });
    return NextResponse.json({ error: 'Shipping estimate request timed out. Please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
  }
  if (!user) return NextResponse.json({ error: 'Please sign in to calculate shipping.' }, { status: 401 });

  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid shipping quote request.' }, { status: 400 }); }
  const parsedRequest = QuoteRequestSchema.safeParse(body);
  if (!parsedRequest.success) return NextResponse.json({ error: 'Select a saved delivery address to calculate shipping.' }, { status: 400 });

  // This server-only opt-in is available exclusively in `next dev`. It returns
  // no persisted quote and is never read from request parameters, headers or cookies.
  if (process.env.NODE_ENV === 'development' && process.env.CASAIO_LOCAL_TEST_SHIPPING_QUOTE === 'true') {
    return NextResponse.json({
      quoteId: 'local-test-quote-not-persisted',
      currency: 'INR',
      shippingAmount: LOCAL_TEST_SHIPPING_FEE_INR,
      parcelCount: 1,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      requiresAcknowledgement: false,
      testEstimate: true,
    }, { headers: { 'Cache-Control': 'no-store' } });
  }

  try {
    await awaitShippingQuoteOperation(() => consumeShippingQuoteRequestLimit(user.uid), requestDeadlineAt);
  } catch (error) {
    if (error instanceof ShippingQuoteLimitError) {
      if (error.status === 503) {
        logShippingQuote503({
          requestId,
          stage: 'per_user_rate_limit',
          errorCategory: 'unexpected_error',
          errorCode: safeDiagnosticCode(error),
          reachedShiprocketServiceability: false,
          shiprocketHttpCallAttempted: false,
          diagnostic: error.diagnostic,
        });
      }
      return NextResponse.json({ error: error.message }, { status: error.status, headers: { 'Retry-After': String(error.retryAfterSeconds), 'Cache-Control': 'no-store' } });
    }
    logShippingQuote503({
      requestId,
      stage: 'per_user_rate_limit',
      errorCategory: error instanceof ShippingQuoteDeadlineError ? 'request_deadline_exceeded' : 'unexpected_error',
      errorCode: safeDiagnosticCode(error),
      reachedShiprocketServiceability: false,
      shiprocketHttpCallAttempted: false,
    });
    return NextResponse.json({ error: 'Shipping estimates are temporarily unavailable. Please retry later.' }, { status: 503 });
  }

  let cartSnap;
  try {
    cartSnap = await awaitShippingQuoteOperation(() => adminDb.collection('carts').doc(user.uid).get(), requestDeadlineAt);
  } catch (error) {
    return deadline503Response(requestId, 'cart_lookup', error);
  }
  if (deadlineExceeded()) return deadline503Response(requestId, 'cart_lookup');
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
  } catch (error) {
    return deadline503Response(requestId, 'address_lookup', error);
  }
  if (deadlineExceeded()) return deadline503Response(requestId, 'address_lookup');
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
    } catch (error) {
      return deadline503Response(requestId, 'product_lookup', error);
    }
    const product = productSnap.data();
    if (deadlineExceeded()) return deadline503Response(requestId, 'product_lookup');
    const privateProduct = privateSnap.data();
    const packageDimensions = parseProductPackageDimensions(privateProduct?.packageDimensions);
    const packageDetailsUpdatedAt = typeof privateProduct?.packageDetailsUpdatedAt === 'string'
      ? privateProduct.packageDetailsUpdatedAt
      : null;
    if (!packageDimensions || !packageDetailsUpdatedAt || !Number.isFinite(Date.parse(packageDetailsUpdatedAt))) {
      return NextResponse.json({ error: 'Shipping cannot be estimated because this product is missing valid package details. Please contact the seller.' }, { status: 422 });
    }
    const trustedProduct = product ? {
      ...product,
      packageDimensions,
      packageDetailsUpdatedAt,
    } : undefined;
    const result = validatePurchasableProduct(trustedProduct, line);
    if (!result.isValid || !result.verifiedItem || !result.verifiedItem.packageDimensions) {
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
    } catch (error) {
      return deadline503Response(requestId, 'supplier_lookup', error);
    }
    const mapping = mappingSnap.exists ? { id: mappingSnap.id, ...mappingSnap.data() } as SupplierPickupMapping : null;
    if (deadlineExceeded()) return deadline503Response(requestId, 'supplier_lookup');
    const eligibilityIssues = getSupplierShippingEligibilityIssues(
      sellerId,
      sellerSnap.exists ? sellerSnap.data() : null,
      userSnap.exists ? userSnap.data() : null,
      mappingSnap.exists ? mappingSnap.id : null,
      mapping,
    );
    if (eligibilityIssues.length > 0) {
      const sellerAccountIssue = eligibilityIssues.some((issue) =>
        issue === 'seller_record_missing' || issue === 'seller_not_approved' ||
        issue === 'user_record_missing' || issue === 'user_not_active' || issue === 'user_role_not_seller'
      );
      return NextResponse.json({
        error: sellerAccountIssue
          ? 'Shipping is temporarily unavailable for this supplier. Please contact Casaio support.'
          : 'This supplier pickup location is not ready for shipping estimates. Please contact Casaio support.',
      }, { status: 422 });
    }
    if (!mapping) {
      return NextResponse.json({ error: 'This supplier pickup location is not ready for shipping estimates. Please contact Casaio support.' }, { status: 422 });
    }
    mappings.set(sellerId, mapping);
  }
  const grouped = groupShippingParcelsBySupplier(parcelResult.parcels, mappings, address.postalCode);
  if (!grouped.ok) return NextResponse.json({ error: grouped.error }, { status: 422 });
  if (deadlineExceeded()) return deadline503Response(requestId, 'supplier_lookup', undefined, parcelResult.parcels.length);

  const leaseKey = `shiprocket-quote-user:${createHash('sha256').update(user.uid).digest('hex')}`;
  const leaseToken = randomUUID();
  let lease;
  let leaseDiagnostic: DistributedFailureDiagnostic | undefined;
  try {
    lease = await awaitShippingQuoteOperation(
      () => acquireProductionConcurrencyLease(
        leaseKey,
        leaseToken,
        SHIPPING_QUOTE_LEASE_SECONDS,
        process.env,
        fetch,
        { onFailure: (diagnostic) => { leaseDiagnostic = diagnostic; } },
      ),
      requestDeadlineAt,
    );
  } catch (error) {
    logShippingQuote503({
      requestId,
      stage: 'per_user_concurrency_lease',
      errorCategory: error instanceof ShippingQuoteDeadlineError ? 'request_deadline_exceeded' : 'unexpected_error',
      errorCode: safeDiagnosticCode(error),
      reachedShiprocketServiceability: false,
      shiprocketHttpCallAttempted: false,
      parcelCount: parcelResult.parcels.length,
    });
    return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
  }
  if (!lease.available) {
    logShippingQuote503({
      requestId,
      stage: 'per_user_concurrency_lease',
      errorCategory: 'unexpected_error',
      reachedShiprocketServiceability: false,
      shiprocketHttpCallAttempted: false,
      diagnostic: leaseDiagnostic,
      parcelCount: parcelResult.parcels.length,
    });
    return NextResponse.json({ error: 'Shipping estimates are temporarily unavailable. Please retry later.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
  if (!lease.acquired) return NextResponse.json({ error: 'A shipping estimate is already being calculated. Wait for it to finish before retrying.' }, { status: 429, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });

  let currentStage: 'shiprocket_serviceability' | 'quote_persistence' = 'shiprocket_serviceability';
  let reachedShiprocketServiceability = false;
  let shiprocketHttpCallAttempted = false;
  try {
    const jobs = grouped.groups.flatMap((group) => group.parcels.map((parcel) => ({ group, parcel })));
    const quotedParcels = await mapConcurrent(jobs, SHIPPING_RATE_LOOKUP_CONCURRENCY, async ({ group, parcel }) => {
      assertShippingQuoteDeadline(requestDeadlineAt);
      reachedShiprocketServiceability = true;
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
        onProviderHttpRequest: () => { shiprocketHttpCallAttempted = true; },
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
    currentStage = 'quote_persistence';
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
    if (error instanceof ShippingQuoteLimitError) {
      if (error.status === 503) {
        logShippingQuote503({
          requestId,
          stage: 'global_provider_rate_limit',
          errorCategory: 'unexpected_error',
          errorCode: safeDiagnosticCode(error),
          reachedShiprocketServiceability,
          shiprocketHttpCallAttempted,
          diagnostic: error.diagnostic,
          parcelCount: parcelResult.parcels.length,
        });
      }
      return NextResponse.json({ error: error.message }, { status: error.status, headers: { 'Retry-After': String(error.retryAfterSeconds), 'Cache-Control': 'no-store' } });
    }
    if (deadlineExceeded() || error instanceof ShippingQuoteDeadlineError) {
      logShippingQuote503({
        requestId,
        stage: currentStage,
        errorCategory: 'request_deadline_exceeded',
        errorCode: safeDiagnosticCode(error),
        reachedShiprocketServiceability,
        shiprocketHttpCallAttempted,
        parcelCount: parcelResult.parcels.length,
      });
      return NextResponse.json({ error: 'Shipping rates took too long to confirm. No shipping amount was applied; please retry.' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
    }
    if (error instanceof ShiprocketError && error.code === 'rate_lookup_disabled') {
      logShippingQuote503({
        requestId,
        stage: 'shiprocket_serviceability',
        errorCategory: 'rate_lookup_disabled',
        providerHttpStatus: error.status ?? null,
        errorCode: error.code,
        reachedShiprocketServiceability,
        shiprocketHttpCallAttempted,
        parcelCount: parcelResult.parcels.length,
      });
      return NextResponse.json({ error: 'Shipping estimates are not available yet. Please try again later.' }, { status: 503 });
    }
    if (error instanceof Error && error.message === 'no_serviceable_courier') {
      return NextResponse.json({ error: 'A prepaid courier is not available for one or more parcels at this address.' }, { status: 422 });
    }
    logShippingQuote503({
      requestId,
      stage: currentStage,
      errorCategory: error instanceof ShiprocketError ? error.code : 'unexpected_error',
      providerHttpStatus: error instanceof ShiprocketError ? (error.status ?? null) : null,
      errorCode: error instanceof ShiprocketError ? error.code : safeDiagnosticCode(error),
      reachedShiprocketServiceability,
      shiprocketHttpCallAttempted,
      parcelCount: parcelResult.parcels.length,
    });
    return NextResponse.json({ error: 'Shipping rates could not be confirmed. Please try again later.' }, { status: 503 });
  } finally {
    await releaseProductionConcurrencyLease(leaseKey, leaseToken);
  }
}
