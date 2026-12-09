import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import type { DocumentReference } from 'firebase-admin/firestore';
import type {
  Order,
  OrderItem,
  OrderPricing,
  OrderStatus,
  OrderPayment,
  PaymentMethod,
  PaymentStatus,
} from '@/types';
import { requireServerUser } from '@/lib/firebase/server-auth';
import { CURRENT_POLICY_VERSIONS } from '@/lib/auth/policy-acceptance';
import { createPackagingProfileSnapshot, isPackagingProfileId, parsePackagingProfile } from '@/lib/products/packaging-profiles';
import { createShippingAddressFingerprint, createShippingCartFingerprint, createShippingQuoteContextId } from '@/lib/shipping/quote-integrity';
import { isShippingQuoteAcknowledgementValid, isShippingQuoteValidForCheckout } from '@/lib/shipping/quote-validation';
import { createPickupMappingRateSnapshot } from '@/lib/shipments/pickup-mapping';
import type { SupplierPickupMapping } from '@/types/shipment';
import { rupeesToPaise } from '@/lib/orders/money';
import { getActivePaymentAttemptRef, getCheckoutCoordinationRef, isCheckoutCoordinationFresh } from '@/lib/payment/attempts';
import { calculateItemsSubtotal } from '@/lib/orders/money';
import { supplierFinanceSnapshotId, SUPPLIER_EARNINGS_POLICY_VERSION } from '@/lib/suppliers/settlement-model';
import { notifyOrderPlaced } from '@/lib/notifications/customer-lifecycle';
import { normalizeIndianMobileNumber } from '@/lib/address/india-validation';
import { prepareNewOrderItems } from '@/lib/orders/order-items';
import {
  getCouponUserUsageKey,
  getLegacyCouponReservationState,
  MAX_LEGACY_CUSTOMER_ORDERS_FOR_BOOTSTRAP,
} from '@/lib/coupons/user-usage';
import {
  validateShippingAddress,
  validatePurchasableProduct,
  calculateAuthoritativePricing,
  calculateStockUpdates,
  validateFirestoreCoupon,
  type FirestoreCouponRule,
} from '@/lib/orders/checkout-validation';

const CHECKOUT_DEDUPE_WINDOW_MS = 2 * 60 * 1000;

function generateOrderNumber(): string {
  const timestamp = Date.now().toString().slice(-6);
  const randomChars = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `CSO-${timestamp}-${randomChars}`;
}

export async function POST(req: NextRequest) {
  try {
    const authenticatedUser = await requireServerUser(req);
    if (!authenticatedUser) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    const body = await req.json();
    const {
      customerDetails,
      shippingAddress,
      items,
      checkoutRequestId,
      paymentMethod = 'razorpay',
      couponCode,
      termsAcknowledged,
      shippingQuoteId,
    } = body;
    const customerId = authenticatedUser.uid;

    if (paymentMethod !== 'razorpay') {
      return NextResponse.json({ error: 'Only prepaid Razorpay payments are supported.' }, { status: 400 });
    }

    if (typeof checkoutRequestId !== 'string' || !/^[A-Za-z0-9_-]{16,80}$/.test(checkoutRequestId)) {
      return NextResponse.json({ error: 'Valid checkout request ID is required' }, { status: 400 });
    }
    const checkoutRequestRef = adminDb.collection('checkoutRequests').doc(`${customerId}_${checkoutRequestId}`);
    const activeAttemptRef = getActivePaymentAttemptRef(customerId);
    const checkoutCoordinationRef = getCheckoutCoordinationRef(customerId);
    if (checkoutRequestRef.path === activeAttemptRef.path) {
      return NextResponse.json({ error: 'Invalid checkout request ID' }, { status: 400 });
    }

    const priorRequest = await checkoutRequestRef.get();
    if (priorRequest.exists) {
      const prior = priorRequest.data()!;
      const priorOrderRef = adminDb.collection('orders').doc(prior.orderId);
      const priorOrderSnap = await priorOrderRef.get();
      const priorOrder = priorOrderSnap.data();
      if (priorOrder?.payment?.method === 'razorpay' &&
          (priorOrder.payment.status === 'pending' || priorOrder.payment.status === 'authorized')) {
        const lockResult = await adminDb.runTransaction(async (transaction) => {
          const [lockSnap, orderSnap] = await Promise.all([
            transaction.get(activeAttemptRef),
            transaction.get(priorOrderRef),
          ]);
          const current = orderSnap.data();
          if (lockSnap.exists && lockSnap.data()?.orderId !== prior.orderId) return false;
          if (!lockSnap.exists && current?.customerId === customerId &&
              (current.payment?.status === 'pending' || current.payment?.status === 'authorized')) {
            transaction.set(activeAttemptRef, {
              userId: customerId,
              orderId: prior.orderId,
              orderNumber: prior.orderNumber,
              createdAt: current.createdAt || new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            });
          }
          return true;
        });
        if (!lockResult) {
          return NextResponse.json({ error: 'Another payment attempt needs a status check.' }, { status: 409 });
        }
      }
      return NextResponse.json({
        success: true,
        orderId: prior.orderId,
        orderNumber: prior.orderNumber,
        totalAmount: prior.totalAmount,
        currency: 'INR',
        paymentMethod: prior.paymentMethod,
        paymentStatus: priorOrder?.payment?.status || prior.paymentStatus,
      });
    }

    // Heal unresolved orders created before the active-attempt lock was introduced.
    const existingOrders = await adminDb.collection('orders').where('customerId', '==', customerId).get();
    const legacyUnresolved = existingOrders.docs.find((doc) => {
      const existing = doc.data();
      return existing.payment?.method === 'razorpay' &&
        (existing.payment?.status === 'pending' || existing.payment?.status === 'authorized' ||
          (Boolean(existing.payment?.failureFinalizedAt) && existing.payment?.status !== 'captured'));
    });
    if (legacyUnresolved) {
      const order = legacyUnresolved.data();
      await adminDb.runTransaction(async (transaction) => {
        const [lockSnap, orderSnap] = await Promise.all([
          transaction.get(activeAttemptRef),
          transaction.get(legacyUnresolved.ref),
        ]);
        const current = orderSnap.data();
        if (!lockSnap.exists && current?.customerId === customerId &&
            (current.payment?.status === 'pending' || current.payment?.status === 'authorized' ||
              (Boolean(current.payment?.failureFinalizedAt) && current.payment?.status !== 'captured'))) {
          transaction.set(activeAttemptRef, {
            userId: customerId,
            orderId: legacyUnresolved.id,
            orderNumber: current.orderNumber,
            createdAt: current.createdAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
      });
      return NextResponse.json({
        error: 'An earlier online payment needs a status check before starting another checkout.',
        activeOrderId: legacyUnresolved.id,
        activeOrderNumber: order.orderNumber,
      }, { status: 409 });
    }

    const activeAttemptSnap = await activeAttemptRef.get();
    if (activeAttemptSnap.exists) {
      const activeOrderId = activeAttemptSnap.data()?.orderId;
      const activeOrderSnap = typeof activeOrderId === 'string'
        ? await adminDb.collection('orders').doc(activeOrderId).get()
        : null;
      const activeOrder = activeOrderSnap?.data();
      if (activeOrder?.customerId === customerId && activeOrder.payment?.status === 'captured') {
        return NextResponse.json({
          success: true,
          orderId: activeOrderId,
          orderNumber: activeOrder.orderNumber,
          totalAmount: activeOrder.pricing?.totalAmount,
          currency: 'INR',
          paymentMethod: 'razorpay',
          paymentStatus: 'captured',
        });
      }
      return NextResponse.json({
        error: 'An earlier online payment needs a status check before starting another checkout.',
        activeOrderId: activeOrderId || null,
        activeOrderNumber: activeOrder?.orderNumber || null,
      }, { status: 409 });
    }

    if (termsAcknowledged !== true) {
      return NextResponse.json({ error: 'Please review and acknowledge the Terms of Service before placing your order.' }, { status: 400 });
    }

    // 1. Basic validation
    if (!customerId || !customerDetails?.email || !customerDetails?.name) {
      return NextResponse.json(
        { error: 'Customer information is required' },
        { status: 400 }
      );
    }

    const addressValidation = validateShippingAddress(shippingAddress);
    if (!addressValidation.isValid || !addressValidation.cleanAddress) {
      return NextResponse.json(
        { error: addressValidation.error || 'Valid shipping address is required' },
        { status: 400 }
      );
    }
    const cleanShippingAddress = addressValidation.cleanAddress;
    const customerPhone = typeof customerDetails.phone === 'string' && customerDetails.phone.trim()
      ? normalizeIndianMobileNumber(customerDetails.phone)
      : cleanShippingAddress.phoneNumber;
    if (!customerPhone) {
      return NextResponse.json({ error: 'Enter a valid Indian customer mobile number.' }, { status: 400 });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return NextResponse.json(
        { error: 'Cannot create order with an empty cart' },
        { status: 400 }
      );
    }

    // 2. Fetch fresh product details to ensure authentic price, variant integrity & stock availability
    const verifiedOrderItems: OrderItem[] = [];
    const sellerIdsSet = new Set<string>();
    const seenItemKeys = new Set<string>();

    for (const item of items) {
      if (!item?.productId || typeof item.productId !== 'string') {
        return NextResponse.json({ error: 'Valid product ID is required for each cart item.' }, { status: 400 });
      }

      const cleanVariantSku = typeof item.variantSku === 'string' ? item.variantSku.trim() : '';
      const itemKey = cleanVariantSku ? `${item.productId}:${cleanVariantSku}` : item.productId;
      if (seenItemKeys.has(itemKey)) {
        return NextResponse.json({ error: 'Each product variant must appear once in the cart.' }, { status: 400 });
      }
      seenItemKeys.add(itemKey);

      const productRef = adminDb.collection('products').doc(item.productId);
      const [productSnap, privateProductSnap] = await Promise.all([
        productRef.get(),
        adminDb.collection('productPrivate').doc(item.productId).get(),
      ]);
      const productData = productSnap.data();
      const privateProduct = privateProductSnap.data();
      const privatePackageDimensions = privateProduct?.packageDimensions;
      const trustedProductData = productData ? { ...productData } : undefined;
      if (trustedProductData) {
        // Package measurements are authoritative only from the protected productPrivate record.
        delete trustedProductData.packageDimensions;
        if (privatePackageDimensions !== undefined) trustedProductData.packageDimensions = privatePackageDimensions;
        const assignedProfileId = privateProduct?.packagingProfileId;
        if (typeof assignedProfileId === 'string') {
          // An explicit profile assignment supersedes legacy dimensions. Invalid or inactive
          // profiles are omitted so the paid historical order remains readable but shipment
          // readiness will require an admin to correct the product before a new order uses it.
          delete trustedProductData.packageDimensions;
          const profileSnap = await adminDb.collection('packagingProfiles').doc(assignedProfileId).get();
          const profile = profileSnap.exists ? parsePackagingProfile(assignedProfileId, profileSnap.data()) : null;
          if (profile?.isActive) {
            const profileSnapshot = createPackagingProfileSnapshot(profile, privateProduct?.productWeightKg, new Date().toISOString());
            if (profileSnapshot) trustedProductData.packagingProfileSnapshot = profileSnapshot;
          }
        }
      }

      const validationRes = validatePurchasableProduct(trustedProductData, item);
      if (!validationRes.isValid || !validationRes.verifiedItem) {
        return NextResponse.json(
          { error: validationRes.error || 'Product validation failed.' },
          { status: 400 }
        );
      }
      if (!validationRes.verifiedItem.packagingProfileSnapshot) {
        return NextResponse.json({ error: 'Every product needs a valid packaging profile before checkout.' }, { status: 422 });
      }

      const verified = validationRes.verifiedItem;
      sellerIdsSet.add(verified.sellerId);
      verifiedOrderItems.push(verified);
    }
    // Stable identifiers are server-generated only after authoritative product validation.
    const orderItemsWithIds = prepareNewOrderItems(verifiedOrderItems);
    if (typeof shippingQuoteId !== 'string' || !/^[0-9a-f-]{36}$/i.test(shippingQuoteId)) {
      return NextResponse.json({ error: 'A valid shipping estimate is required before payment.' }, { status: 400 });
    }
    const shippingQuoteRef = adminDb.collection('shippingQuotes').doc(shippingQuoteId);
    const shippingQuoteConsumptionRef = adminDb.collection('shippingQuoteConsumptions').doc(shippingQuoteId);
    const shippingQuoteContextRef = adminDb.collection('shippingQuoteContexts')
      .doc(createShippingQuoteContextId(customerId));
    const supplierIds = Array.from(new Set(verifiedOrderItems.map((item) => item.sellerId)));
    const pickupMappingRefs = supplierIds.map((id) => adminDb.collection('supplierPickupMappings').doc(id));
    const supplierRefs = supplierIds.map((id) => adminDb.collection('sellers').doc(id));
    const supplierUserRefs = supplierIds.map((id) => adminDb.collection('users').doc(id));

    // 3. Resolve the unique normalized Firestore definition. Its authoritative
    // terms and usage counter are re-read and validated in the order transaction.
    let couponRef: DocumentReference | null = null;
    if (couponCode !== undefined && couponCode !== null && typeof couponCode !== 'string') {
      return NextResponse.json({ error: 'Invalid coupon code.' }, { status: 400 });
    }
    const cleanCouponCode = typeof couponCode === 'string' ? couponCode.trim().toUpperCase() : '';
    if (cleanCouponCode) {
      const codeReservationId = createHash('sha256').update(cleanCouponCode).digest('hex');
      const codeReservation = await adminDb.collection('couponCodes').doc(codeReservationId).get();
      if (codeReservation.exists) {
        const reservedCouponId = codeReservation.data()?.couponId;
        if (typeof reservedCouponId !== 'string' || !reservedCouponId) {
          return NextResponse.json({ error: 'Coupon code is unavailable.' }, { status: 409 });
        }
        couponRef = adminDb.collection('coupons').doc(reservedCouponId);
      } else {
        // Compatibility path for existing coupons created before the permanent
        // code registry. Fail closed if normalized legacy records are ambiguous.
        const allCoupons = await adminDb.collection('coupons').get();
        const matchingCoupons = allCoupons.docs.filter((snapshot) => {
          const storedCode = snapshot.data().code;
          return typeof storedCode === 'string' && storedCode.trim().toUpperCase() === cleanCouponCode;
        });
        if (matchingCoupons.length === 0) {
          return NextResponse.json({ error: 'Invalid or expired coupon code.' }, { status: 400 });
        }
        if (matchingCoupons.length > 1) {
          return NextResponse.json({ error: 'Coupon code is ambiguous. Please contact support.' }, { status: 409 });
        }
        couponRef = adminDb.collection('coupons').doc(matchingCoupons[0].id);
      }
    }

    // 4. Determine initial statuses based on payment method
    const orderStatus: OrderStatus = 'pending';
    const paymentStatus: PaymentStatus = 'pending';

    const orderNumber = generateOrderNumber();
    const now = new Date().toISOString();

    const payment: OrderPayment = {
      method: paymentMethod as PaymentMethod,
      status: paymentStatus,
    };

    const initialTimeline = [
      {
        status: 'pending',
        timestamp: now,
        note: 'Order placed, awaiting verified Razorpay payment.',
        updatedBy: customerId,
      },
    ];

    const orderDocRef = adminDb.collection('orders').doc();
    const checkoutFingerprint = createHash('sha256').update(JSON.stringify({
      shippingQuoteId,
      items: verifiedOrderItems.map((item) => [item.productId, item.variantSku || '', item.quantity]),
      address: {
        addressLine1: cleanShippingAddress.addressLine1,
        addressLine2: cleanShippingAddress.addressLine2 || '',
        city: cleanShippingAddress.city,
        state: cleanShippingAddress.state,
        postalCode: cleanShippingAddress.postalCode,
        country: cleanShippingAddress.country,
        phoneNumber: cleanShippingAddress.phoneNumber || '',
      },
      couponCode: cleanCouponCode,
    })).digest('hex');

    // 5. Batch write: save order, atomically verify and deduct stock, and empty user's cart
    const cartRef = adminDb.collection('carts').doc(customerId);
    const transactionResult = await adminDb.runTransaction(async (transaction) => {
      const [existingRequest, activeAttempt, checkoutCoordination, shippingQuoteSnap, quoteConsumptionSnap, shippingQuoteContextSnap, pickupMappingSnaps, supplierSnaps, supplierUserSnaps] = await Promise.all([
        transaction.get(checkoutRequestRef),
        transaction.get(activeAttemptRef),
        transaction.get(checkoutCoordinationRef),
        transaction.get(shippingQuoteRef),
        transaction.get(shippingQuoteConsumptionRef),
        transaction.get(shippingQuoteContextRef),
        Promise.all(pickupMappingRefs.map((ref) => transaction.get(ref))),
        Promise.all(supplierRefs.map((ref) => transaction.get(ref))),
        Promise.all(supplierUserRefs.map((ref) => transaction.get(ref))),
      ]);
      if (existingRequest.exists) {
        const prior = existingRequest.data() as {
          orderId: string; orderNumber: string; totalAmount: number; paymentMethod: string; paymentStatus: string;
        };
        const priorOrderRef = adminDb.collection('orders').doc(prior.orderId);
        const priorOrderSnap = await transaction.get(priorOrderRef);
        const priorOrder = priorOrderSnap.data();
        if (priorOrder?.payment?.method === 'razorpay' &&
            (priorOrder.payment.status === 'pending' || priorOrder.payment.status === 'authorized')) {
          if (activeAttempt.exists && activeAttempt.data()?.orderId !== prior.orderId) {
            return { blocked: true, orderId: activeAttempt.data()?.orderId as string | undefined };
          }
          if (!activeAttempt.exists) {
            transaction.set(activeAttemptRef, {
              userId: customerId,
              orderId: prior.orderId,
              orderNumber: prior.orderNumber,
              createdAt: priorOrder.createdAt || now,
              updatedAt: now,
            });
          }
        }
        return { duplicate: true, ...prior };
      }
      const coordinated = checkoutCoordination.data();
      if (coordinated?.fingerprint === checkoutFingerprint &&
          isCheckoutCoordinationFresh(coordinated.createdAt, Date.now(), CHECKOUT_DEDUPE_WINDOW_MS) &&
          typeof coordinated.orderId === 'string') {
        if (quoteConsumptionSnap.exists) {
          return { blocked: true, orderId: coordinated.orderId as string };
        }
        const coordinatedOrderRef = adminDb.collection('orders').doc(coordinated.orderId);
        const coordinatedOrderSnap = await transaction.get(coordinatedOrderRef);
        const coordinatedOrder = coordinatedOrderSnap.data();
        if (coordinatedOrderSnap.exists && coordinatedOrder?.customerId === customerId) {
          if (coordinatedOrder.payment?.method !== paymentMethod) {
            return {
              blocked: true,
              orderId: coordinatedOrderRef.id,
              paymentMethod: coordinatedOrder.payment?.method,
            };
          }
          return {
            duplicate: true,
            orderId: coordinatedOrderRef.id,
            orderNumber: coordinatedOrder.orderNumber,
            totalAmount: coordinatedOrder.pricing?.totalAmount,
            paymentMethod: coordinatedOrder.payment?.method,
            paymentStatus: coordinatedOrder.payment?.status,
          };
        }
        return { blocked: true, orderId: coordinated.orderId as string };
      }
      if (activeAttempt.exists) {
        const activeOrderId = activeAttempt.data()?.orderId;
        const activeOrderRef = typeof activeOrderId === 'string'
          ? adminDb.collection('orders').doc(activeOrderId)
          : null;
        const activeOrderSnap = activeOrderRef ? await transaction.get(activeOrderRef) : null;
        const activeOrder = activeOrderSnap?.data();
        return activeOrder?.payment?.status === 'captured'
          ? { paid: true, orderId: activeOrderId as string, orderNumber: activeOrder.orderNumber, totalAmount: activeOrder.pricing?.totalAmount }
          : { blocked: true, orderId: typeof activeOrderId === 'string' ? activeOrderId : undefined };
      }

      const quote = shippingQuoteSnap.data() as Record<string, unknown> | undefined;
      if (!isShippingQuoteValidForCheckout({
        quote,
        quoteExists: shippingQuoteSnap.exists,
        quoteId: shippingQuoteId,
        userId: customerId,
        addressId: cleanShippingAddress.id,
        cartFingerprint: createShippingCartFingerprint(verifiedOrderItems),
        addressFingerprint: createShippingAddressFingerprint(cleanShippingAddress),
      })) {
        return { failed: true, error: 'The shipping estimate expired or no longer matches your cart or address. Request a new estimate and review the updated total.', status: 409 };
      }
      const validQuote = quote as Record<string, unknown>;
      const shippingFee = validQuote.totalShippingAmount as number;
      const quoteContext = shippingQuoteContextSnap.data();
      if (!shippingQuoteContextSnap.exists || quoteContext?.userId !== customerId ||
          quoteContext?.addressId !== cleanShippingAddress.id || quoteContext?.latestQuoteId !== shippingQuoteId ||
          quoteContext?.cartFingerprint !== validQuote.cartFingerprint ||
          quoteContext?.addressFingerprint !== validQuote.addressFingerprint ||
          quoteContext?.latestAmountPaise !== rupeesToPaise(shippingFee)) {
        return { failed: true, error: 'This shipping estimate has been replaced or is no longer current. Request and review a fresh estimate.', status: 409 };
      }
      if (quoteContext?.acknowledgementPending === true && quoteContext?.acknowledgedQuoteId !== shippingQuoteId) {
        return { failed: true, error: 'Please acknowledge the current shipping estimate before placing the order.', status: 409 };
      }
      if (!isShippingQuoteAcknowledgementValid(validQuote, customerId)) {
        return { failed: true, error: 'Please acknowledge the current shipping estimate before placing the order.', status: 409 };
      }
      const supplierGroups = Array.isArray(validQuote.supplierGroups) ? validQuote.supplierGroups as Array<Record<string, unknown>> : [];
      for (let index = 0; index < supplierIds.length; index += 1) {
        const mappingSnap = pickupMappingSnaps[index];
        const sellerSnap = supplierSnaps[index];
        const supplierUserSnap = supplierUserSnaps[index];
        const mapping = mappingSnap.exists ? { id: mappingSnap.id, ...mappingSnap.data() } as SupplierPickupMapping : null;
        const group = supplierGroups.find((entry) => entry.supplierId === supplierIds[index]);
        if (!sellerSnap.exists || sellerSnap.data()?.status !== 'approved' ||
            !supplierUserSnap.exists || supplierUserSnap.data()?.status !== 'active' || supplierUserSnap.data()?.role !== 'seller' ||
            !mapping || mapping.status !== 'active' || !mapping.shiprocketVerifiedAt || !group ||
            group.pickupMappingId !== mapping.id || group.pickupMappingVersion !== createPickupMappingRateSnapshot(mapping).configurationVersion ||
            group.pickupMappingUpdatedAt !== mapping.updatedAt ||
            group.pickupMappingFingerprint !== createPickupMappingRateSnapshot(mapping).fingerprint ||
            group.pickupLocationId !== mapping.pickupLocationId || group.pickupLocationName !== mapping.pickupLocationName ||
            group.pickupPin !== mapping.addressSnapshot.postalCode) {
          return { failed: true, error: 'A supplier pickup configuration changed or is no longer approved. Request a fresh shipping estimate.', status: 409 };
        }
      }
      if (quoteConsumptionSnap.exists) {
        return { failed: true, error: 'This shipping estimate has already been used. Request a new estimate before placing another order.', status: 409 };
      }
      const acceptedShippingQuoteSnapshot = {
        quoteId: shippingQuoteId,
        currency: 'INR' as const,
        totalShippingAmount: shippingFee as number,
        createdAt: validQuote.createdAt as string,
        expiresAt: validQuote.expiresAt as string,
        acceptedAt: now,
        destinationPin: validQuote.destinationPin as string,
        cartFingerprint: validQuote.cartFingerprint as string,
        addressFingerprint: validQuote.addressFingerprint as string,
      };

      // Group items by productId so multiple items for the same product (e.g. variants) are verified & updated safely
      const itemsByProductId = new Map<string, Array<{ variantSku?: string; quantity: number }>>();
      for (const item of verifiedOrderItems) {
        const list = itemsByProductId.get(item.productId) || [];
        list.push({ variantSku: item.variantSku, quantity: item.quantity });
        itemsByProductId.set(item.productId, list);
      }

      const uniqueProductIds = Array.from(itemsByProductId.keys());
      const productRefs = uniqueProductIds.map((id) => adminDb.collection('products').doc(id));
      const productSnaps = await Promise.all(productRefs.map((ref) => transaction.get(ref)));
      const privateProductRefs = uniqueProductIds.map((id) => adminDb.collection('productPrivate').doc(id));
      const privateProductSnaps = await Promise.all(privateProductRefs.map((ref) => transaction.get(ref)));
      const profileIds = privateProductSnaps.map((snapshot) => snapshot.data()?.packagingProfileId);
      if (profileIds.some((id) => !isPackagingProfileId(id))) {
        return { failed: true, error: 'A product packaging assignment changed. Request a new shipping estimate before checkout.', status: 409 };
      }
      const profileRefs = profileIds.map((id) => adminDb.collection('packagingProfiles').doc(id as string));
      const profileSnaps = await Promise.all(profileRefs.map((ref) => transaction.get(ref)));
      const productIndex = new Map(uniqueProductIds.map((id, index) => [id, index]));
      const preparedItems = new Map(orderItemsWithIds.map((item) => [`${item.productId}::${item.variantSku || ''}`, item]));
      const transactionVerifiedItems: OrderItem[] = [];
      for (const item of verifiedOrderItems) {
        const index = productIndex.get(item.productId);
        if (index === undefined || !productSnaps[index].exists || !profileSnaps[index].exists) {
          return { failed: true, error: 'A product or packaging profile changed. Request a new shipping estimate before checkout.', status: 409 };
        }
        const privateProduct = privateProductSnaps[index].data();
        const profileId = profileIds[index] as string;
        const profile = parsePackagingProfile(profileId, profileSnaps[index].data());
        if (!profile?.isActive) {
          return { failed: true, error: 'A product packaging profile is inactive or unconfigured. Request a new shipping estimate after it is corrected.', status: 409 };
        }
        const profileSnapshot = createPackagingProfileSnapshot(profile, privateProduct?.productWeightKg, now);
        if (!profileSnapshot) {
          return { failed: true, error: 'Product package information changed. Request a new shipping estimate before checkout.', status: 409 };
        }
        const currentProduct = { ...productSnaps[index].data(), packagingProfileSnapshot: profileSnapshot };
        const validation = validatePurchasableProduct(currentProduct, {
          productId: item.productId,
          variantSku: item.variantSku,
          quantity: item.quantity,
        });
        if (!validation.isValid || !validation.verifiedItem) {
          const message = validation.error || 'A product changed. Refresh checkout before placing your order.';
          const status = /insufficient stock|currently unavailable/i.test(message) ? 400 : 409;
          return { failed: true, error: message, status };
        }
        const preparedItem = preparedItems.get(`${item.productId}::${item.variantSku || ''}`);
        if (!preparedItem) return { failed: true, error: 'Order items changed during checkout. Refresh and try again.', status: 409 };
        transactionVerifiedItems.push({
          ...validation.verifiedItem,
          itemId: preparedItem.itemId,
          fulfillmentStatus: preparedItem.fulfillmentStatus,
        });
      }
      if (validQuote.cartFingerprint !== createShippingCartFingerprint(transactionVerifiedItems)) {
        return { failed: true, error: 'Product price or packaging changed after the shipping estimate. Request and review a new estimate.', status: 409 };
      }
      let transactionSubtotal: number;
      try {
        transactionSubtotal = calculateItemsSubtotal(transactionVerifiedItems);
      } catch {
        return { failed: true, error: 'The order total exceeds the supported currency precision.', status: 400 };
      }
      const couponSnap = couponRef ? await transaction.get(couponRef) : null;

      const pendingStockUpdates: Array<{ ref: DocumentReference; payload: Record<string, unknown> }> = [];

      for (let index = 0; index < uniqueProductIds.length; index++) {
        const pId = uniqueProductIds[index];
        const snap = productSnaps[index];
        const reqItems = itemsByProductId.get(pId)!;

        if (!snap.exists) {
          return { failed: true, error: 'A product in your cart is no longer available in the catalogue.', status: 400 };
        }

        const productData = snap.data();
        const stockResult = calculateStockUpdates(productData, reqItems);
        if (!stockResult.isValid || !stockResult.updatePayload) {
          return { failed: true, error: stockResult.error || 'Insufficient stock for one or more items.', status: 400 };
        }

        pendingStockUpdates.push({ ref: productRefs[index], payload: stockResult.updatePayload });
      }

      let currentCouponRule: FirestoreCouponRule | null = null;
      if (couponRef) {
        if (!couponSnap?.exists) {
          return { failed: true, error: 'Coupon is no longer available.', status: 400 };
        }
        const couponValidation = validateFirestoreCoupon(couponSnap.data());
        if (!couponValidation.isValid || !couponValidation.couponRule) {
          return { failed: true, error: couponValidation.error || 'Coupon is invalid.', status: 400 };
        }
        if (couponValidation.couponRule.code !== cleanCouponCode) {
          return { failed: true, error: 'Coupon definition does not match the requested code.', status: 400 };
        }
        currentCouponRule = couponValidation.couponRule;
      }

      let pricing: OrderPricing;
      let appliedCoupon: { code: string; discountValue: number } | undefined;
      try {
        ({ pricing, appliedCoupon } = calculateAuthoritativePricing(transactionSubtotal, currentCouponRule, shippingFee as number));
      } catch {
        return { failed: true, error: 'The shipping estimate could not be applied to this order total.', status: 400 };
      }
      const totalAmount = pricing.totalAmount;
      let couponUsageRef: DocumentReference | null = null;
      let couponReservationRef: DocumentReference | null = null;
      let couponUsageState: Record<string, unknown> | null = null;
      let couponReservationState: Record<string, unknown> | null = null;
      let legacyReservationWrites: Array<{ ref: DocumentReference; state: string }> = [];
      let legacyUsageCount = 0;
      let legacyOrderCount = 0;

      if (couponRef && currentCouponRule && appliedCoupon) {
        const usageKey = getCouponUserUsageKey(couponRef.id, customerId);
        couponUsageRef = adminDb.collection('couponUserUsage').doc(usageKey);
        couponReservationRef = couponUsageRef.collection('reservations').doc(orderDocRef.id);
        const [usageSnap, reservationSnap] = await Promise.all([
          transaction.get(couponUsageRef),
          transaction.get(couponReservationRef),
        ]);
        couponUsageState = usageSnap.exists ? usageSnap.data() as Record<string, unknown> : null;
        couponReservationState = reservationSnap.exists ? reservationSnap.data() as Record<string, unknown> : null;

        if (couponUsageState && (couponUsageState.state !== 'ready' ||
            couponUsageState.couponId !== couponRef.id || couponUsageState.customerId !== customerId ||
            !Number.isSafeInteger(couponUsageState.occupiedCount) || (couponUsageState.occupiedCount as number) < 0)) {
          return { blocked: true, reason: 'coupon-usage-ledger-unavailable' };
        }
        if (couponReservationState) {
          return { blocked: true, reason: 'coupon-order-reservation-already-exists' };
        }

        if (!couponUsageState) {
          // A limit+1 query is complete for customer histories at or below the
          // bound and proves overflow without an unbounded transactional scan.
          const legacyOrders = await transaction.get(
            adminDb.collection('orders')
              .where('customerId', '==', customerId)
              .limit(MAX_LEGACY_CUSTOMER_ORDERS_FOR_BOOTSTRAP + 1)
          );
          if (legacyOrders.docs.length > MAX_LEGACY_CUSTOMER_ORDERS_FOR_BOOTSTRAP) {
            transaction.set(couponUsageRef, {
              state: 'blocked',
              couponId: couponRef.id,
              customerId,
              reason: 'legacy-history-exceeds-bootstrap-bound',
              updatedAt: now,
            });
            return { blocked: true, reason: 'coupon-usage-history-requires-reconciliation' };
          }
          legacyOrderCount = legacyOrders.docs.length;

          const legacyStates = legacyOrders.docs.map((legacyOrder) => ({
            id: legacyOrder.id,
            state: getLegacyCouponReservationState(
              legacyOrder.data(), couponRef!.id, currentCouponRule!.code
            ),
          }));
          if (legacyStates.some(({ state }) => state === 'ambiguous')) {
            transaction.set(couponUsageRef, {
              state: 'blocked',
              couponId: couponRef.id,
              customerId,
              reason: 'ambiguous-legacy-coupon-history',
              updatedAt: now,
            });
            return { blocked: true, reason: 'coupon-usage-history-requires-reconciliation' };
          }

          legacyUsageCount = legacyStates.filter(({ state }) => state && state !== 'released').length;
          legacyReservationWrites = legacyStates
            .filter(({ state }) => state && state !== 'released')
            .map(({ id, state }) => ({
              ref: couponUsageRef!.collection('reservations').doc(id),
              state: state!,
            }));
        } else {
          legacyUsageCount = couponUsageState.occupiedCount as number;
        }

        if (legacyUsageCount >= currentCouponRule.perUserLimit) {
          if (!couponUsageState) {
            transaction.set(couponUsageRef, {
              state: 'ready', couponId: couponRef.id, customerId,
              occupiedCount: legacyUsageCount, legacyOrderCount,
              initializedAt: now, updatedAt: now,
            });
            for (const legacy of legacyReservationWrites) {
              transaction.set(legacy.ref, {
                orderId: legacy.ref.id, couponId: couponRef.id, customerId,
                state: legacy.state, source: 'legacy-bootstrap', createdAt: now, updatedAt: now,
              });
            }
          }
          return { failed: true, error: 'This coupon has reached its per-customer usage limit.', status: 409 };
        }
      }
      const orderRecord: Omit<Order, 'id'> = {
        orderNumber,
        supplierEarningsPolicyVersion: SUPPLIER_EARNINGS_POLICY_VERSION,
        customerId,
        customerDetails: {
          name: customerDetails.name,
          email: customerDetails.email,
          phone: customerPhone,
        },
        shippingAddress: cleanShippingAddress,
        items: transactionVerifiedItems,
        sellerIds: Array.from(sellerIdsSet),
        pricing,
        shippingQuoteSnapshot: acceptedShippingQuoteSnapshot,
        ...(appliedCoupon && couponRef && currentCouponRule ? {
          couponApplied: {
            couponId: couponRef.id,
            code: currentCouponRule.code,
            termsSnapshot: {
              version: 1 as const,
              discountType: currentCouponRule.discountType,
              discountValue: currentCouponRule.discountValue,
              minOrderValue: currentCouponRule.minOrderValue,
              ...(currentCouponRule.maxDiscountAmount !== undefined
                ? { maxDiscountAmount: currentCouponRule.maxDiscountAmount }
                : {}),
              validFrom: currentCouponRule.validFrom,
              validUntil: currentCouponRule.validUntil,
              usageLimit: currentCouponRule.usageLimit,
              perUserLimit: currentCouponRule.perUserLimit,
            },
            discountAmount: appliedCoupon.discountValue,
            // Keep the former applied-discount field for readers of the old order shape.
            discountValue: appliedCoupon.discountValue,
          },
        } : {}),
        payment,
        checkoutAcknowledgement: {
          termsVersion: CURRENT_POLICY_VERSIONS.terms,
          acceptedAt: FieldValue.serverTimestamp(),
        },
        orderStatus,
        statusTimeline: initialTimeline,
        createdAt: now,
        updatedAt: now,
      };

      transaction.set(orderDocRef, orderRecord);
      for (const item of transactionVerifiedItems) {
        const productIndexForFinance = productIndex.get(item.productId);
        const privateProduct = productIndexForFinance === undefined ? undefined : privateProductSnaps[productIndexForFinance].data();
        let wholesaleUnitAmountPaise: number | null = null;
        let reviewReason = 'order_time_wholesale_amount_missing';
        if (typeof privateProduct?.costPerItem === 'number' && Number.isFinite(privateProduct.costPerItem) && privateProduct.costPerItem > 0) {
          try {
            const amount = rupeesToPaise(privateProduct.costPerItem);
            if (Number.isSafeInteger(amount) && amount > 0) {
              wholesaleUnitAmountPaise = amount;
              reviewReason = 'commission_and_accounting_amount_requires_manual_review';
            }
          } catch {
            reviewReason = 'order_time_wholesale_amount_invalid';
          }
        }
        const financeSnapshotId = supplierFinanceSnapshotId(orderDocRef.id, item.itemId!);
        transaction.create(adminDb.collection('orderItemFinanceSnapshots').doc(financeSnapshotId), {
          schemaVersion: 1,
          orderId: orderDocRef.id,
          itemId: item.itemId,
          productId: item.productId,
          variantSku: item.variantSku || null,
          supplierId: item.sellerId,
          quantity: item.quantity,
          currency: 'INR',
          wholesaleUnitAmountPaise,
          state: wholesaleUnitAmountPaise === null ? 'financial_review_required' : 'source_snapshot_recorded',
          reviewReason,
          createdAt: FieldValue.serverTimestamp(),
        });
      }
      transaction.create(shippingQuoteConsumptionRef, {
        quoteId: shippingQuoteId,
        userId: customerId,
        orderId: orderDocRef.id,
        orderNumber,
        consumedAt: now,
      });
      transaction.set(activeAttemptRef, {
        userId: customerId,
        orderId: orderDocRef.id,
        orderNumber,
        createdAt: now,
        updatedAt: now,
      });
      transaction.set(checkoutRequestRef, {
        orderId: orderDocRef.id,
        orderNumber,
        totalAmount,
        paymentMethod,
        paymentStatus: paymentStatus,
        createdAt: now,
      });
      transaction.set(checkoutCoordinationRef, {
        userId: customerId,
        orderId: orderDocRef.id,
        fingerprint: checkoutFingerprint,
        paymentMethod,
        createdAt: now,
      });

      if (couponRef && appliedCoupon) {
        transaction.update(couponRef, {
          usageCount: (currentCouponRule?.usageCount ?? 0) + 1,
          updatedAt: now,
        });
        const usageKey = getCouponUserUsageKey(couponRef.id, customerId);
        const usageRef = couponUsageRef || adminDb.collection('couponUserUsage').doc(usageKey);
        const usagePayload = {
          state: 'ready',
          couponId: couponRef.id,
          customerId,
          occupiedCount: legacyUsageCount + 1,
          legacyOrderCount: couponUsageState ? couponUsageState.legacyOrderCount ?? 0 : legacyOrderCount,
          updatedAt: now,
        };
        if (couponUsageState) transaction.update(usageRef, usagePayload);
        else transaction.set(usageRef, { ...usagePayload, initializedAt: now });
        const reservationRef = couponReservationRef || usageRef.collection('reservations').doc(orderDocRef.id);
        transaction.set(reservationRef, {
          orderId: orderDocRef.id,
          couponId: couponRef.id,
          customerId,
          paymentMethod: 'razorpay',
          state: 'reserved',
          createdAt: now,
          updatedAt: now,
        });
        for (const legacy of legacyReservationWrites) {
          transaction.set(legacy.ref, {
            orderId: legacy.ref.id,
            couponId: couponRef.id,
            customerId,
            state: legacy.state,
            source: 'legacy-bootstrap',
            createdAt: now,
            updatedAt: now,
          });
        }
      }

      for (const update of pendingStockUpdates) {
        transaction.update(update.ref, update.payload);
      }

      transaction.set(cartRef, { userId: customerId, items: [], updatedAt: now });
      return { duplicate: false, orderId: orderDocRef.id, orderNumber, totalAmount, paymentMethod, paymentStatus };
    });

    if ('failed' in transactionResult && transactionResult.failed) {
      return NextResponse.json(
        { error: transactionResult.error || 'Checkout validation failed' },
        { status: transactionResult.status || 400 }
      );
    }
      if ('blocked' in transactionResult && transactionResult.blocked) {
        if (transactionResult.reason === 'coupon-usage-history-requires-reconciliation') {
          return NextResponse.json({ error: 'Coupon usage history requires reconciliation before this coupon can be used.' }, { status: 503 });
        }
        if (transactionResult.reason === 'coupon-usage-ledger-unavailable' ||
            transactionResult.reason === 'coupon-order-reservation-already-exists') {
          return NextResponse.json({ error: 'Coupon usage could not be verified. Please retry or contact support.' }, { status: 503 });
        }
      return NextResponse.json({
        error: 'An earlier online payment needs a status check before starting another checkout.',
        activeOrderId: transactionResult.orderId || null,
      }, { status: 409 });
    }
    if ('paid' in transactionResult && transactionResult.paid) {
      return NextResponse.json({
        success: true,
        orderId: transactionResult.orderId,
        orderNumber: transactionResult.orderNumber,
        totalAmount: transactionResult.totalAmount,
        currency: 'INR',
        paymentMethod: 'razorpay',
        paymentStatus: 'captured',
      });
    }

    if (transactionResult.duplicate) {
      const existingOrder = await adminDb.collection('orders').doc(transactionResult.orderId).get();
      try { await notifyOrderPlaced(transactionResult.orderId); } catch { /* Order state remains authoritative if notification storage is unavailable. */ }
      return NextResponse.json({
        success: true,
        orderId: transactionResult.orderId,
        orderNumber: transactionResult.orderNumber,
        totalAmount: transactionResult.totalAmount,
        currency: 'INR',
        paymentMethod: transactionResult.paymentMethod,
        paymentStatus: existingOrder.data()?.payment?.status || transactionResult.paymentStatus,
      });
    }

    // The persisted order is the source of truth; notification/outbox IDs are deterministic.
    try { await notifyOrderPlaced(orderDocRef.id); } catch { /* Do not fail a committed order because notification delivery is unavailable. */ }

    return NextResponse.json({
      success: true,
      orderId: orderDocRef.id,
      orderNumber,
      totalAmount: transactionResult.totalAmount,
      currency: 'INR',
      paymentMethod,
      paymentStatus,
    });
  } catch (error: unknown) {
    console.error('Order creation error:', error);
    const msg = error instanceof Error ? error.message : 'Failed to place order';
    return NextResponse.json(
      { error: msg },
      { status: 500 }
    );
  }
}
