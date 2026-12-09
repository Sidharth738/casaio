'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import Script from 'next/script';
import {
  ShieldCheck,
  Truck,
  RotateCcw,
  CreditCard,
  Plus,
  ArrowRight,
  CheckCircle2,
  Tag,
  AlertCircle,
  ShoppingBag,
  Loader2,
} from 'lucide-react';
import { useCart } from '@/hooks/useCart';
import { useAuth } from '@/hooks/useAuth';
import type { UserAddress, CouponValidationResult, OrderPricing } from '@/types';
import {
  getUserAddresses,
  saveUserAddress,
  validateCouponCode,
} from '@/lib/firebase/firestore';
import { AddressCard } from '@/components/address/AddressCard';
import { AddressForm } from '@/components/address/AddressForm';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { formatCurrency } from '@/lib/utils';
import { useCurrency } from '@/hooks/useCurrency';
import { getRegionCodeForCountry } from '@/lib/currency';
import { calculateAuthoritativePricing, validateShippingAddress } from '@/lib/orders/checkout-validation';
import { getSafeProductImageSource } from '@/lib/products/image-source';
import { getTaxPresentation } from '@/lib/orders/tax-presentation';
import { isShippingQuoteReady } from '@/lib/shipping/checkout-quote-state';
import { classifyPaymentAttemptRefresh, resolveInactiveAttemptRefresh } from '@/lib/payment/payment-attempt-refresh';
import {
  isPrimaryCheckoutActionDisabled,
  shouldRequirePaymentReviewAfterError,
  shouldRequirePaymentReviewFromStatus,
  UNCERTAIN_CHECKOUT_MESSAGE,
  type CheckoutLaunchRequestState,
} from '@/lib/payment/checkout-review-state';

interface RazorpayInstance {
  open: () => void;
}

const PAYMENT_REQUEST_TIMEOUT_MS = 8_000;
const SHIPPING_QUOTE_TIMEOUT_MS = 120_000;

class PaymentRequestTimeoutError extends Error {
  constructor() {
    super('Payment status request timed out');
    this.name = 'PaymentRequestTimeoutError';
  }
}

function CheckoutItemThumbnail({ imageUrl, title }: { imageUrl: unknown; title: string }) {
  const [failed, setFailed] = useState(false);
  const imageSource = getSafeProductImageSource(imageUrl);

  if (!imageSource || failed) {
    return (
      <div className="w-full h-full flex items-center justify-center text-zinc-300" aria-label={`${title} image unavailable`}>
        <ShoppingBag className="w-4 h-4" aria-hidden="true" />
      </div>
    );
  }

  return (
    <Image
      src={imageSource}
      alt={title}
      fill
      sizes="48px"
      className="object-cover"
      onError={() => setFailed(true)}
    />
  );
}

async function fetchPaymentRequest(input: RequestInfo | URL, init: RequestInit = {}) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), PAYMENT_REQUEST_TIMEOUT_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new PaymentRequestTimeoutError();
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

async function fetchShippingQuoteRequest(input: RequestInfo | URL, init: RequestInit = {}) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), SHIPPING_QUOTE_TIMEOUT_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timeout);
  }
}

interface ActivePaymentAttempt {
  orderId: string;
  orderNumber?: string;
  status: 'pending' | 'authorized' | 'failed' | 'unknown';
  retryAvailable: boolean;
  launchClaimState?: string;
}

interface ShippingQuoteClient {
  quoteId: string;
  currency: 'INR';
  shippingAmount: number;
  requiresAcknowledgement: boolean;
  parcelCount: number;
  expiresAt: string;
  inputFingerprint: string;
}

type CheckoutPaymentState = 'confirmed' | 'pending' | 'reconciliation_required' | 'failed' | 'cancelled';

interface RazorpayOptions {
  key: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  order_id: string;
  handler: (response: {
    razorpay_payment_id: string;
    razorpay_order_id: string;
    razorpay_signature: string;
  }) => void;
  prefill?: {
    name?: string;
    email?: string;
    contact?: string;
  };
  theme?: {
    color?: string;
  };
  modal?: {
    ondismiss?: () => void;
  };
}

declare global {
  interface Window {
    Razorpay?: new (options: RazorpayOptions) => RazorpayInstance;
  }
}

export default function CheckoutPage() {
  const checkoutRequest = useRef({ fingerprint: '', id: '' });
  const router = useRouter();
  const { user, isAuthenticated, isLoading: authLoading } = useAuth();
  const { items, itemCount, subtotal, clearCart } = useCart();
  const { formatPrice, currency, rateDate, isRateLoading, isRateAvailable, setRegion } = useCurrency();

  // Address state
  const [addresses, setAddresses] = useState<UserAddress[]>([]);
  const [selectedAddress, setSelectedAddress] = useState<UserAddress | null>(null);
  const [isAddingAddress, setIsAddingAddress] = useState(false);
  const checkoutAddresses = addresses.filter((address) => validateShippingAddress(address).isValid);
  const hasValidSelectedAddress = Boolean(selectedAddress && validateShippingAddress(selectedAddress).isValid);
  const [addressLoading, setAddressLoading] = useState(true);

  // Payment state
  const paymentMethod = 'razorpay' as const;
  const [termsAcknowledged, setTermsAcknowledged] = useState(false);

  // Coupon state
  const [couponCode, setCouponCode] = useState('');
  const [couponResult, setCouponResult] = useState<CouponValidationResult | null>(null);
  const [serverPricing, setServerPricing] = useState<OrderPricing | null>(null);
  const [validatingCoupon, setValidatingCoupon] = useState(false);
  const [shippingQuote, setShippingQuote] = useState<ShippingQuoteClient | null>(null);
  const [shippingQuoteLoading, setShippingQuoteLoading] = useState(false);
  const [shippingQuoteNeedsReview, setShippingQuoteNeedsReview] = useState(false);
  const [shippingQuoteReviewed, setShippingQuoteReviewed] = useState(false);
  const shippingQuoteRef = useRef<ShippingQuoteClient | null>(null);
  const shippingQuoteRequestGeneration = useRef(0);

  // Submission state
  const [isProcessing, setIsProcessing] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [paymentNeedsReview, setPaymentNeedsReview] = useState(false);
  const [activePaymentAttempt, setActivePaymentAttempt] = useState<ActivePaymentAttempt | null>(null);
  const [attemptLoading, setAttemptLoading] = useState(false);

  const recoverPersistedOrder = useCallback(async (orderId: string): Promise<CheckoutPaymentState | null> => {
    try {
      const response = await fetchPaymentRequest(`/api/orders/${encodeURIComponent(orderId)}/payment-status`, { cache: 'no-store' });
      if (!response.ok) return null;
      const data = await response.json();
      const state = data?.confirmationState as CheckoutPaymentState | undefined;
      const validStates: CheckoutPaymentState[] = ['confirmed', 'pending', 'reconciliation_required', 'failed', 'cancelled'];
      if (!state || !validStates.includes(state)) return null;

      if (state === 'confirmed') {
        clearCart();
        router.push(`/order-confirmation/${encodeURIComponent(orderId)}`);
      } else if (state === 'reconciliation_required') {
        setPaymentNeedsReview(true);
        setCheckoutError(data.paymentStatus === 'captured'
          ? 'Payment was captured, but this order needs a review before it can be confirmed. Do not pay again.'
          : 'This order needs a payment review before it can be confirmed. Do not pay again.');
      } else if (state === 'pending') {
        setPaymentNeedsReview(true);
        setCheckoutError('Payment is still pending confirmation. Do not pay again while we check the order.');
      } else if (state === 'failed') {
        setActivePaymentAttempt(null);
        setPaymentNeedsReview(false);
        setCheckoutError('The saved payment status is failed. No payment was confirmed; you may place a new order when ready.');
      } else {
        setActivePaymentAttempt(null);
        setPaymentNeedsReview(false);
        setCheckoutError('This order was cancelled. You may return to checkout to place a new order.');
      }
      return state;
    } catch {
      return null;
    }
  }, [clearCart, router, setCheckoutError]);

  const refreshActivePaymentAttempt = useCallback(async (silent = false) => {
    if (!silent) setAttemptLoading(true);
    try {
      const response = await fetchPaymentRequest('/api/payment/attempt', { cache: 'no-store' });
      const data = await response.json().catch(() => null);
      const refreshResult = classifyPaymentAttemptRefresh(response.ok, response.status, data);
      if (refreshResult.kind === 'unavailable') {
        setPaymentNeedsReview(true);
        setCheckoutError('Payment status could not be checked. Do not pay again. Refresh status; contact support if it remains unresolved.');
        return;
      }

      if (refreshResult.kind === 'inactive') {
        const knownOrderId = activePaymentAttempt?.orderId;
        if (knownOrderId) {
          const recoveredState = await recoverPersistedOrder(knownOrderId);
          const recoveryResult = resolveInactiveAttemptRefresh(knownOrderId, recoveredState);
          if (recoveryResult === 'recovered') return;
          if (recoveryResult === 'unavailable') {
            setPaymentNeedsReview(true);
            setCheckoutError('Payment status could not be checked. Do not pay again. Refresh status; contact support if it remains unresolved.');
            return;
          }
        }
        setActivePaymentAttempt(null);
        setPaymentNeedsReview(false);
        if (data.status === 'failed') {
          setPaymentNeedsReview(true);
          setCheckoutError('The payment is not confirmed yet. We’re checking for a late payment update. Do not pay again yet.');
        } else {
          setCheckoutError(null);
        }
        return;
      }

      if (refreshResult.kind === 'captured') {
        const recoveredState = await recoverPersistedOrder(refreshResult.orderId);
        if (recoveredState) return;
        setPaymentNeedsReview(true);
        setCheckoutError('Payment was captured, but the saved order status could not be checked. Do not pay again.');
        return;
      }

      const attempt: ActivePaymentAttempt = refreshResult.attempt;
      setActivePaymentAttempt(attempt);
      // The checkout only supports prepaid Razorpay payments.
      setPaymentNeedsReview(shouldRequirePaymentReviewFromStatus(attempt.retryAvailable));
      setCheckoutError(attempt.launchClaimState === 'launch_authorized'
        ? 'Checkout was closed or its response was interrupted. Payment remains pending reconciliation. Do not pay again. Refresh status; contact support if it remains unresolved.'
        : attempt.status === 'failed' && attempt.retryAvailable
        ? 'The previous payment attempt failed. You may retry using the same Razorpay order.'
        : attempt.retryAvailable
          ? 'No payment is currently in progress. You can resume the existing Razorpay order.'
          : attempt.status === 'authorized'
            ? 'The payment is authorized and still being confirmed. Do not pay again. Contact support if status remains unresolved.'
            : 'The payment outcome is still being checked. Do not pay again yet.');
    } catch (error) {
      setPaymentNeedsReview(true);
      setCheckoutError(error instanceof PaymentRequestTimeoutError
        ? 'Payment status check timed out. Do not pay again. Refresh status; contact support if it remains unresolved.'
        : 'Payment status could not be reached. Do not pay again. Refresh status; contact support if it remains unresolved.');
    } finally {
      if (!silent) setAttemptLoading(false);
    }
  }, [activePaymentAttempt, recoverPersistedOrder, setCheckoutError]);

  useEffect(() => {
    if (authLoading) return;
    if (!isAuthenticated) return;
    const statusCheck = window.setTimeout(() => void refreshActivePaymentAttempt(), 0);
    return () => window.clearTimeout(statusCheck);
  }, [authLoading, isAuthenticated, refreshActivePaymentAttempt]);

  useEffect(() => {
    if (!isAuthenticated || (!paymentNeedsReview && !activePaymentAttempt)) return;
    const interval = window.setInterval(() => void refreshActivePaymentAttempt(true), 15_000);
    return () => window.clearInterval(interval);
  }, [isAuthenticated, paymentNeedsReview, activePaymentAttempt, refreshActivePaymentAttempt]);

  // Load user addresses
  useEffect(() => {
    async function loadAddresses() {
      if (!user) {
        setAddressLoading(false);
        return;
      }
      try {
        setAddressLoading(true);
        const list = await getUserAddresses(user.uid);
        setAddresses(list);
        const eligible = list.filter((address) => validateShippingAddress(address).isValid);
        const defaultAddr = eligible.find((a) => a.isDefault) || eligible[0] || null;
        setSelectedAddress(defaultAddr);
        setIsAddingAddress(eligible.length === 0);
      } catch {
        // Fallback
      } finally {
        setAddressLoading(false);
      }
    }

    if (!authLoading) {
      loadAddresses();
    }
  }, [user, authLoading]);

  const localCartFingerprint = JSON.stringify(items.map((item) => [item.productId, item.variantSku || '', item.quantity]));
  const refreshShippingQuote = useCallback(async () => {
    if (!user || !selectedAddress?.id || paymentNeedsReview || activePaymentAttempt) return false;
    const generation = ++shippingQuoteRequestGeneration.current;
    setShippingQuoteLoading(true);
    setShippingQuote(null);
    setServerPricing(null);
    setCheckoutError(null);
    try {
      const response = await fetchShippingQuoteRequest('/api/shipping/quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ addressId: selectedAddress.id }),
      });
      const data = await response.json().catch(() => null);
      if (generation !== shippingQuoteRequestGeneration.current) return false;
      if (!response.ok || typeof data?.quoteId !== 'string' || typeof data?.shippingAmount !== 'number' || typeof data?.expiresAt !== 'string') {
        setCheckoutError(typeof data?.error === 'string' ? data.error : 'Shipping could not be estimated. You cannot place an order until a valid estimate is available.');
        return false;
      }
      const nextQuote: ShippingQuoteClient = {
        quoteId: data.quoteId,
        currency: 'INR',
        shippingAmount: data.shippingAmount,
        requiresAcknowledgement: data.requiresAcknowledgement === true,
        parcelCount: Number.isSafeInteger(data.parcelCount) && data.parcelCount > 0 ? data.parcelCount : 1,
        expiresAt: data.expiresAt,
        inputFingerprint: JSON.stringify([user.uid, selectedAddress.id, localCartFingerprint]),
      };
      shippingQuoteRef.current = nextQuote;
      setShippingQuote(nextQuote);
      setShippingQuoteNeedsReview(nextQuote.requiresAcknowledgement);
      setShippingQuoteReviewed(!nextQuote.requiresAcknowledgement);
      if (nextQuote.requiresAcknowledgement) setCheckoutError('The shipping estimate changed. Review the updated shipping charge and order total before continuing.');
      return true;
    } catch {
      if (generation !== shippingQuoteRequestGeneration.current) return false;
      setCheckoutError('Shipping rates could not be confirmed. Please try again before placing your order.');
      return false;
    } finally {
      if (generation === shippingQuoteRequestGeneration.current) setShippingQuoteLoading(false);
    }
  }, [user, selectedAddress, localCartFingerprint, paymentNeedsReview, activePaymentAttempt, setShippingQuoteReviewed, setCheckoutError]);

  useEffect(() => {
    if (activePaymentAttempt || paymentNeedsReview || authLoading || !isAuthenticated || !user || items.length === 0 || !selectedAddress?.id || !hasValidSelectedAddress) {
      shippingQuoteRequestGeneration.current += 1;
      if (!activePaymentAttempt) shippingQuoteRef.current = null;
      return;
    }
    const quoteRequest = window.setTimeout(() => void refreshShippingQuote(), 0);
    return () => window.clearTimeout(quoteRequest);
  // localCartFingerprint intentionally triggers a fresh server quote when line quantities or variants change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePaymentAttempt, paymentNeedsReview, authLoading, isAuthenticated, user?.uid, selectedAddress?.id, hasValidSelectedAddress, localCartFingerprint, refreshShippingQuote]);

  useEffect(() => {
    if (!shippingQuote || activePaymentAttempt || paymentNeedsReview) return;
    const delay = Math.max(0, Date.parse(shippingQuote.expiresAt) - Date.now());
    const refreshTimer = window.setTimeout(() => void refreshShippingQuote(), delay);
    return () => window.clearTimeout(refreshTimer);
  }, [shippingQuote, activePaymentAttempt, paymentNeedsReview, refreshShippingQuote]);

  useEffect(() => {
    if (selectedAddress?.country) {
      setRegion(getRegionCodeForCountry(selectedAddress.country));
    } else {
      setRegion('IN');
    }
  }, [selectedAddress?.country, setRegion]);

  // Calculations
  const shippingInputsFingerprint = JSON.stringify([user?.uid || '', selectedAddress?.id || '', localCartFingerprint]);
  const currentShippingQuote = activePaymentAttempt || paymentNeedsReview || !isAuthenticated || !user || items.length === 0 ||
    !selectedAddress?.id || !hasValidSelectedAddress || shippingQuote?.inputFingerprint !== shippingInputsFingerprint
      ? null
      : shippingQuote;
  const pricingPreview = calculateAuthoritativePricing(
    subtotal,
    couponResult?.isValid ? couponResult.coupon : null,
    currentShippingQuote?.shippingAmount || 0,
  ).pricing;
  const displayedPricing = serverPricing || pricingPreview;
  const discountAmount = displayedPricing.discountAmount;
  const grandTotal = displayedPricing.totalAmount;
  const taxPresentation = getTaxPresentation(selectedAddress?.country);

  // Coupon handling
  const handleApplyCoupon = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!couponCode.trim()) return;
    setValidatingCoupon(true);
    setCheckoutError(null);
    try {
      const res = await validateCouponCode(couponCode, subtotal);
      setCouponResult(res);
      if (!res.isValid && res.message) {
        setCheckoutError(res.message);
      }
    } finally {
      setValidatingCoupon(false);
    }
  };

  const handleRemoveCoupon = () => {
    setCouponCode('');
    setCouponResult(null);
  };

  // Address creation from checkout
  const handleSaveNewAddress = async (
    data: Omit<UserAddress, 'id' | 'userId' | 'createdAt'>
  ) => {
    if (!user) return;
    try {
      setAddressLoading(true);
      const newId = await saveUserAddress(user.uid, { ...data, isDefault: true });
      const freshList = await getUserAddresses(user.uid);
      setAddresses(freshList);
      const eligible = freshList.filter((address) => validateShippingAddress(address).isValid);
      const created = eligible.find((a) => a.id === newId) || eligible[0] || null;
      setSelectedAddress(created);
      setIsAddingAddress(!created);
    } catch (error) {
      console.error('Checkout address save failed:', error);
      setCheckoutError('Failed to save delivery address.');
    } finally {
      setAddressLoading(false);
    }
  };

  // Main Checkout Submission
  const handlePlaceOrder = async () => {
    setCheckoutError(null);
    const isResumingPayment = Boolean(activePaymentAttempt?.retryAvailable);

    if (!isAuthenticated || !user) {
      router.push('/login?redirect=/checkout');
      return;
    }

    if (paymentNeedsReview && !isResumingPayment) return;

    if (!isResumingPayment && !termsAcknowledged) {
      setCheckoutError('Please review and acknowledge the Terms of Service before placing your order.');
      return;
    }

    if (!isResumingPayment && !selectedAddress) {
      setCheckoutError('Please select or add a delivery address to continue.');
      return;
    }
    if (!isResumingPayment && selectedAddress && !validateShippingAddress(selectedAddress).isValid) {
      setCheckoutError('This saved address cannot be used for a new order. Add an Indian address with a valid mobile number and 6-digit PIN code.');
      return;
    }

    if (!isResumingPayment && items.length === 0) {
      setCheckoutError('Your shopping bag is empty.');
      return;
    }

    setIsProcessing(true);
    let launchRequestState: CheckoutLaunchRequestState = 'not_started';

    try {
      let orderAlreadyCaptured = false;
      let orderId: string;
      let orderNumber: string;
      if (isResumingPayment && activePaymentAttempt) {
        orderId = activePaymentAttempt.orderId;
        orderNumber = activePaymentAttempt.orderNumber || 'Existing order';
      } else {
        const checkoutFingerprint = JSON.stringify({
          paymentMethod,
          items: items.map((item) => [item.productId, item.variantSku || '', item.quantity]),
          addressId: selectedAddress!.id,
          couponCode: couponResult?.isValid ? couponResult.coupon?.code : '',
          shippingQuoteId: currentShippingQuote?.quoteId || '',
        });
        if (!isShippingQuoteReady(currentShippingQuote, shippingQuoteLoading, shippingQuoteNeedsReview, shippingQuoteReviewed)) {
          if (shippingQuoteNeedsReview && !shippingQuoteReviewed) {
            setCheckoutError('Review and confirm the updated shipping charge before placing your order.');
            setIsProcessing(false);
            return;
          }
          setCheckoutError('A current shipping estimate is required before placing your order.');
          setIsProcessing(false);
          return;
        }
        if (checkoutRequest.current.fingerprint !== checkoutFingerprint) {
          checkoutRequest.current = { fingerprint: checkoutFingerprint, id: crypto.randomUUID() };
        }
        const createRes = await fetchPaymentRequest('/api/orders/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            checkoutRequestId: checkoutRequest.current.id,
            customerId: user.uid,
            customerDetails: {
              name: user.displayName || selectedAddress!.fullName,
              email: user.email,
              phone: selectedAddress!.phoneNumber,
            },
            shippingAddress: selectedAddress,
            items,
            paymentMethod,
            termsAcknowledged,
            couponCode: couponResult?.isValid ? couponResult.coupon?.code : undefined,
            shippingQuoteId: currentShippingQuote!.quoteId,
          }),
        });

        const orderData = await createRes.json();
        if (!createRes.ok || !orderData.orderId) {
          if (createRes.status === 409 || createRes.status >= 500) {
            await refreshActivePaymentAttempt();
            if (createRes.status === 409 && typeof orderData.error === 'string') {
              setCheckoutError(orderData.error);
            }
            setIsProcessing(false);
            return;
          }
          throw new Error(orderData.error || 'Failed to place order.');
        }

        orderId = orderData.orderId;
        orderNumber = orderData.orderNumber;
        orderAlreadyCaptured = orderData.paymentStatus === 'captured';
      }

      if (!isResumingPayment && !activePaymentAttempt && paymentMethod === 'razorpay') {
        setActivePaymentAttempt({ orderId, orderNumber, status: 'pending', retryAvailable: false });
        setPaymentNeedsReview(false);
      }

      // Existing requests can return a completed order; never create a new charge for it.
      if (orderAlreadyCaptured) {
        const recoveredState = await recoverPersistedOrder(orderId);
        if (!recoveredState) {
          setPaymentNeedsReview(true);
          setCheckoutError('The saved payment status could not be checked. Do not pay again until the order is confirmed.');
        }
        setIsProcessing(false);
        return;
      }

      // Start or resume the existing Razorpay order.
      launchRequestState = 'request_pending';
      const paymentRes = await fetchPaymentRequest('/api/payment/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId,
        }),
      });

      const rzpOrder = await paymentRes.json();
      if (!paymentRes.ok) {
        launchRequestState = 'rejected';
        if (paymentRes.status === 409) {
          setPaymentNeedsReview(true);
          setCheckoutError(typeof rzpOrder.error === 'string'
            ? rzpOrder.error
            : 'Checkout is already active or payment status is unresolved. Refresh status before trying again.');
        }
        await refreshActivePaymentAttempt();
        setIsProcessing(false);
        return;
      }
      // A successful response means the server committed launch authorization,
      // even if the rest of the payload or browser SDK is unusable.
      launchRequestState = 'authorized';
      if (!rzpOrder.id) {
        setPaymentNeedsReview(true);
        setCheckoutError(UNCERTAIN_CHECKOUT_MESSAGE);
        await refreshActivePaymentAttempt();
        setIsProcessing(false);
        return;
      }
      if (typeof rzpOrder.claimId !== 'string') {
        setPaymentNeedsReview(true);
        setCheckoutError(UNCERTAIN_CHECKOUT_MESSAGE);
        setIsProcessing(false);
        return;
      }
      if (rzpOrder.pricing && typeof rzpOrder.pricing.totalAmount === 'number') {
        setServerPricing(rzpOrder.pricing as OrderPricing);
      }

      // If in dev simulation mode
      if (rzpOrder.isSimulation) {
        // Automatically verify simulated payment for smooth development
        const verifyRes = await fetchPaymentRequest('/api/payment/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            orderId,
            razorpayOrderId: rzpOrder.id,
            razorpayPaymentId: `pay_sim_${Date.now()}`,
            razorpaySignature: 'simulated_signature_valid',
          }),
        });

        if (verifyRes.ok) {
          const verification = await verifyRes.json();
          if (verification.confirmationState === 'confirmed') {
            clearCart();
            router.push(`/order-confirmation/${orderId}`);
          } else if (verification.confirmationState === 'reconciliation_required') {
            setPaymentNeedsReview(true);
            setCheckoutError('Payment was captured, but this order needs a review before it can be confirmed. Do not pay again.');
          } else {
            await recoverPersistedOrder(orderId);
          }
          return;
        }
        await refreshActivePaymentAttempt();
        setIsProcessing(false);
        return;
      }

      if (typeof rzpOrder.keyId !== 'string' || !/^rzp_(test|live)_/.test(rzpOrder.keyId)) {
        throw new Error('Payment configuration could not be confirmed. Please try again later.');
      }

      // Production Razorpay Checkout Modal
      let paymentCallbackStarted = false;
      const options = {
        key: rzpOrder.keyId,
        amount: rzpOrder.amount,
        currency: rzpOrder.currency || 'INR',
        name: 'Casaio Platform',
        description: `Order ${orderNumber}`,
        order_id: rzpOrder.id,
        handler: async function (response: {
          razorpay_payment_id: string;
          razorpay_order_id: string;
          razorpay_signature: string;
        }) {
          paymentCallbackStarted = true;
          const showUnconfirmedStatus = (status: Exclude<CheckoutPaymentState, 'confirmed'> | 'other' | 'unknown') => {
            if (status === 'failed') {
              setPaymentNeedsReview(true);
              setCheckoutError('The payment is not confirmed yet. We’re checking for a late payment update. Do not pay again yet.');
              return;
            }
            if (status === 'cancelled') {
              setPaymentNeedsReview(false);
              setActivePaymentAttempt(null);
              setCheckoutError('This order was cancelled. You may return to checkout to place a new order.');
              return;
            }
            setPaymentNeedsReview(true);
            setCheckoutError(status === 'reconciliation_required'
              ? 'Payment was captured, but this order needs a review before it can be confirmed. Do not pay again.'
              : status === 'pending'
                ? 'Your payment is still being confirmed. Do not pay again. Check your orders shortly or contact concierge support.'
                : status === 'other'
                  ? 'We could not match this payment to the current order. Do not pay again; check your orders or contact concierge support.'
                  : 'We could not confirm the payment status. Do not pay again; check your orders or contact concierge support.');
          };

          const checkAuthoritativeStatus = async (): Promise<CheckoutPaymentState | 'other' | 'unknown'> => {
            try {
              const params = new URLSearchParams({
                orderId,
                razorpayOrderId: response.razorpay_order_id,
                razorpayPaymentId: response.razorpay_payment_id,
              });
              const statusRes = await fetchPaymentRequest(`/api/payment/verify?${params.toString()}`, { cache: 'no-store' });
              if (statusRes.ok) {
                const verificationData = await statusRes.json();
                if (verificationData?.paymentStatus === 'captured' && !verificationData.matchesAttempt) return 'other';
                if (verificationData?.confirmationState && verificationData.confirmationState !== 'pending') {
                  return verificationData.confirmationState;
                }
                if (verificationData?.paymentStatus === 'pending') return 'pending';
              }
            } catch {
              // Continue with the owner-scoped persisted order lookup.
            }

            try {
              const persistedRes = await fetchPaymentRequest(`/api/orders/${encodeURIComponent(orderId)}/payment-status`, { cache: 'no-store' });
              if (persistedRes.ok) {
                const persisted = await persistedRes.json();
                if (['confirmed', 'pending', 'reconciliation_required', 'failed', 'cancelled'].includes(persisted.confirmationState)) {
                  return persisted.confirmationState;
                }
              } else if (persistedRes.status === 404) {
                return 'other';
              }
            } catch {
              // A timeout remains uncertain; continue to the existing payment-attempt check.
            }

            try {
              const activeRes = await fetchPaymentRequest('/api/payment/attempt', { cache: 'no-store' });
              const activeData = await activeRes.json();
              // The attempt endpoint's captured result is insufficient to establish
              // normal confirmation if the owner-scoped order read was unavailable.
              if (activeData.status === 'captured') return 'unknown';
              if (activeData.status === 'failed') return 'failed';
              return activeData.active ? 'pending' : 'unknown';
            } catch {
              return 'unknown';
            }
          };

          const confirmOrder = async () => {
            const state = await recoverPersistedOrder(orderId);
            if (state !== 'confirmed') showUnconfirmedStatus(state || 'unknown');
          };

          try {
            const verifyRes = await fetchPaymentRequest('/api/payment/verify', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                orderId,
                razorpayOrderId: response.razorpay_order_id,
                razorpayPaymentId: response.razorpay_payment_id,
                razorpaySignature: response.razorpay_signature,
              }),
            });

            if (verifyRes.ok) {
              const verification = await verifyRes.json();
              if (verification.confirmationState === 'reconciliation_required') {
                showUnconfirmedStatus('reconciliation_required');
              } else if (verification.confirmationState === 'confirmed') {
                await confirmOrder();
              } else {
                const status = await checkAuthoritativeStatus();
                if (status === 'confirmed') await confirmOrder();
                else showUnconfirmedStatus(status);
              }
            } else {
              const status = await checkAuthoritativeStatus();
              if (status === 'confirmed') await confirmOrder();
              else showUnconfirmedStatus(status);
            }
          } catch {
            const status = await checkAuthoritativeStatus();
            if (status === 'confirmed') await confirmOrder();
            else showUnconfirmedStatus(status);
          } finally {
            setIsProcessing(false);
          }
        },
        prefill: {
          name: selectedAddress?.fullName || user.displayName || undefined,
          email: user.email,
          contact: selectedAddress?.phoneNumber,
        },
        theme: {
          color: '#18181b', // zinc-900 brand charcoal
        },
        modal: {
          ondismiss: function () {
            if (paymentCallbackStarted) {
              setIsProcessing(false);
              return;
            }
            void (async () => {
              setPaymentNeedsReview(true);
              setCheckoutError('Checkout was closed. Payment remains pending reconciliation. Do not pay again. Refresh status; contact support if it remains unresolved.');
              try {
                await fetchPaymentRequest('/api/payment/launch-claim/dismiss', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ orderId, claimId: rzpOrder.claimId }),
                });
              } catch {
                // Dismissal acknowledgement is best-effort and never releases
                // the claim. Always reconcile through the status endpoint.
              }
              try {
                await refreshActivePaymentAttempt();
              } catch {
                setPaymentNeedsReview(true);
                setCheckoutError('Checkout was closed, but status remains unresolved. Do not pay again; contact support if it stays unresolved.');
              } finally {
                setIsProcessing(false);
              }
            })();
          },
        },
      };

      if (window.Razorpay) {
        const razorpayInstance = new window.Razorpay(options);
        razorpayInstance.open();
      } else {
        throw new Error('Razorpay Checkout could not be loaded. Please refresh payment status before trying again.');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'An unexpected error occurred during checkout.';
      if (shouldRequirePaymentReviewAfterError(paymentMethod, launchRequestState)) {
        setPaymentNeedsReview(true);
        setCheckoutError(UNCERTAIN_CHECKOUT_MESSAGE);
      } else if (err instanceof PaymentRequestTimeoutError || err instanceof TypeError) {
        setPaymentNeedsReview(true);
        setCheckoutError(`${UNCERTAIN_CHECKOUT_MESSAGE} Checking the existing attempt.`);
        await refreshActivePaymentAttempt();
      } else {
        setCheckoutError(msg);
      }
      setIsProcessing(false);
    }
  };

  // If bag is empty
  if (items.length === 0 && !isProcessing && !authLoading && !attemptLoading && !activePaymentAttempt && !paymentNeedsReview) {
    return (
      <div className="py-20 bg-[#FAFAF8] min-h-[75vh] flex items-center justify-center">
        <div className="text-center max-w-md px-4 space-y-4">
          <div className="w-16 h-16 rounded-full bg-zinc-100 mx-auto flex items-center justify-center text-zinc-400">
            <ShoppingBag className="w-8 h-8" />
          </div>
          <h2 className="font-serif text-2xl font-bold text-zinc-950">Your Bag is Empty</h2>
          <p className="text-xs text-zinc-500">
            Select handcrafted furnishings or home decor before proceeding to checkout.
          </p>
          <Link href="/products" className="inline-block pt-2">
            <Button variant="primary" size="md" rightIcon={<ArrowRight className="w-4 h-4" />}>
              Explore Catalog
            </Button>
          </Link>
        </div>
      </div>
    );
  }

  if (items.length === 0 && !isProcessing && !authLoading) {
    return (
      <div className="py-20 bg-[#FAFAF8] min-h-[75vh] flex items-center justify-center">
        <Script src="https://checkout.razorpay.com/v1/checkout.js" />
        <div className="w-full max-w-lg mx-4 rounded-2xl border border-zinc-200 bg-white p-8 text-center shadow-sm">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-orange-50 text-orange-700">
            {attemptLoading ? <Loader2 className="h-6 w-6 animate-spin" /> : <AlertCircle className="h-6 w-6" />}
          </div>
          <h1 className="font-serif text-2xl font-bold text-zinc-950">
            {attemptLoading ? 'Checking payment status' : 'Payment status needs attention'}
          </h1>
          <p className="mt-3 text-sm text-zinc-600">
            {checkoutError || 'We are checking the existing payment attempt. Do not pay again while its outcome is unknown.'}
          </p>
          {activePaymentAttempt?.orderNumber && (
            <p className="mt-2 text-xs text-zinc-500">Order {activePaymentAttempt.orderNumber}</p>
          )}
          <div className="mt-6 flex flex-col justify-center gap-3 sm:flex-row">
            <Button type="button" variant="secondary" onClick={() => void refreshActivePaymentAttempt()} disabled={attemptLoading}>
              Refresh payment status
            </Button>
            {activePaymentAttempt?.retryAvailable && (
              <Button type="button" variant="primary" onClick={handlePlaceOrder} disabled={isProcessing || paymentNeedsReview || !isAuthenticated} isLoading={isProcessing}>
                Resume existing payment
              </Button>
            )}
          </div>
          <Link href="/account/orders" className="mt-5 inline-block text-sm font-medium underline underline-offset-2">
            View your orders
          </Link>
        </div>
      </div>
    );
  }

  return (
    <>
      <Script src="https://checkout.razorpay.com/v1/checkout.js" />

      <div className="py-10 bg-[#FAFAF8] min-h-screen">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          {/* Checkout Header */}
          <div className="mb-8 border-b border-zinc-200/80 pb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h1 className="font-serif text-2xl sm:text-3xl font-bold text-zinc-950">
                Secure Checkout
              </h1>
              <p className="text-xs text-zinc-500 mt-1">
                256-bit encrypted checkout. International delivery arrangements depend on your destination.
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs text-zinc-600 bg-white px-3.5 py-1.5 rounded-full border border-zinc-200/80 shadow-2xs self-start sm:self-auto">
              <ShieldCheck className="w-4 h-4 text-emerald-600" />
              <span>Casaio Buyer Protection Guarantee</span>
            </div>
          </div>

          {/* Checkout Error notification */}
          {checkoutError && (
            <div className="mb-6 p-4 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-3">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div className="flex-1">
                <span className="font-semibold">Checkout notice: </span>
                {checkoutError}
                {paymentNeedsReview && (
                  <div className="mt-2">
                    <button type="button" className="mr-4 font-semibold underline underline-offset-2" onClick={() => void refreshActivePaymentAttempt()} disabled={attemptLoading}>
                      Refresh payment status
                    </button>
                    <Link href="/account/orders" className="font-semibold underline underline-offset-2">
                      View your orders
                    </Link>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Checkout Layout: 2 Columns */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
            {/* Left Steps Column (7 cols) */}
            <div className="lg:col-span-7 space-y-6">
              {/* Step 1: Delivery Address */}
              <div className="bg-white rounded-2xl border border-zinc-200/80 shadow-xs p-6">
                <div className="flex items-center justify-between pb-4 mb-4 border-b border-zinc-100">
                  <div className="flex items-center gap-3">
                    <span className="w-7 h-7 rounded-full bg-zinc-950 text-white text-xs font-bold flex items-center justify-center">
                      1
                    </span>
                    <h2 className="font-serif font-bold text-lg text-zinc-950">
                      Delivery Address
                    </h2>
                  </div>

                  {!isAddingAddress && checkoutAddresses.length > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-xs"
                      leftIcon={<Plus className="w-3.5 h-3.5" />}
                      onClick={() => setIsAddingAddress(true)}
                    >
                      New Address
                    </Button>
                  )}
                </div>

                {/* Unauthenticated Prompt */}
                {!isAuthenticated && (
                  <div className="p-4 rounded-xl bg-orange-50/60 border border-orange-200 text-xs text-orange-900 mb-4 flex items-center justify-between gap-4">
                    <div>
                      <p className="font-medium">Have a Casaio account?</p>
                      <p className="text-zinc-600 mt-0.5">
                        Sign in to access your saved addresses and tracked orders.
                      </p>
                    </div>
                    <Link href="/login?redirect=/checkout">
                      <Button size="sm" variant="secondary">
                        Sign In
                      </Button>
                    </Link>
                  </div>
                )}

                {/* Address Form or List */}
                {isAddingAddress ? (
                  <div className="mt-2 pt-2">
                    <div className="mb-4 flex items-center justify-between">
                      <h4 className="font-medium text-xs text-zinc-900">
                        Add New Delivery Address
                      </h4>
                      {checkoutAddresses.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setIsAddingAddress(false)}
                          className="text-xs text-zinc-500 hover:text-zinc-900 underline"
                        >
                          Choose from saved
                        </button>
                      )}
                    </div>
                    <AddressForm
                      onSubmit={handleSaveNewAddress}
                      onCancel={checkoutAddresses.length > 0 ? () => setIsAddingAddress(false) : undefined}
                      isLoading={addressLoading}
                    />
                  </div>
                ) : addressLoading ? (
                  <div className="py-8 flex items-center justify-center text-zinc-400">
                    <Loader2 className="w-6 h-6 animate-spin mr-2" />
                    <span className="text-xs">Loading saved addresses...</span>
                  </div>
                ) : checkoutAddresses.length === 0 ? (
                  <div className="text-center py-6">
                    <p className="text-xs text-zinc-500 mb-3">
                      {addresses.length > 0
                        ? 'Your saved addresses remain in your account, but new orders require a valid Indian address. Add one to continue.'
                        : 'Please enter your Indian shipping address to continue.'}
                    </p>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => setIsAddingAddress(true)}
                      leftIcon={<Plus className="w-3.5 h-3.5" />}
                    >
                      Add Address
                    </Button>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    {checkoutAddresses.map((addr) => (
                      <AddressCard
                        key={addr.id}
                        address={addr}
                        isSelectable
                        isSelected={selectedAddress?.id === addr.id}
                        onSelect={(a) => setSelectedAddress(a)}
                      />
                    ))}
                  </div>
                )}
                {addresses.length > checkoutAddresses.length && checkoutAddresses.length > 0 && (
                  <p className="mt-3 text-xs leading-5 text-zinc-500">
                    Some saved addresses are not available for new orders because checkout currently accepts valid Indian addresses only. They remain saved in your account and order history.
                  </p>
                )}
              </div>

              {/* Step 2: Shipping information */}
              <div className="bg-white rounded-2xl border border-zinc-200/80 shadow-xs p-6">
                <div className="flex items-center gap-3 pb-4 mb-4 border-b border-zinc-100">
                  <span className="w-7 h-7 rounded-full bg-zinc-950 text-white text-xs font-bold flex items-center justify-center">
                    2
                  </span>
                  <h2 className="font-serif font-bold text-lg text-zinc-950">
                    Shipping Method
                  </h2>
                </div>

                <div className="p-4 rounded-xl border border-zinc-200 bg-zinc-50 flex items-start gap-4">
                  <div className="w-9 h-9 rounded-full bg-white flex items-center justify-center text-zinc-700 shrink-0">
                    <Truck className="w-4 h-4" />
                  </div>
                  <div className="flex-1">
                    <div className="flex items-start justify-between gap-3">
                      <h4 className="font-medium text-xs text-zinc-900">Estimated shipping charge</h4>
                      <span className="text-xs font-bold text-zinc-900">
                        {shippingQuoteLoading ? 'Calculating…' : currentShippingQuote ? formatPrice(currentShippingQuote.shippingAmount) : 'Unavailable'}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-600 mt-1 leading-relaxed">
                      {shippingQuoteLoading
                        ? 'Checking available prepaid courier rates for your address.'
                        : currentShippingQuote
                          ? `Estimate for ${currentShippingQuote.parcelCount} separately rated parcel${currentShippingQuote.parcelCount === 1 ? '' : 's'}. Delivery timing depends on the shipping service.`
                          : 'A shipping estimate is required before you can place this order.'}
                    </p>
                    {currentShippingQuote && <p className="mt-1 text-[11px] text-zinc-500">Estimate expires {new Date(currentShippingQuote.expiresAt).toLocaleTimeString()}.</p>}
                    {!activePaymentAttempt && !shippingQuoteLoading && hasValidSelectedAddress && (
                      <button type="button" onClick={() => void refreshShippingQuote()} className="mt-2 text-xs font-semibold underline underline-offset-2" disabled={shippingQuoteLoading}>
                        Refresh shipping estimate
                      </button>
                    )}
                    {shippingQuoteNeedsReview && shippingQuote && (
                      <label className="mt-3 flex items-start gap-2 text-xs leading-5 text-zinc-700">
                        <input type="checkbox" checked={shippingQuoteReviewed} onChange={(event) => {
                          if (!event.target.checked || !shippingQuote) {
                            setShippingQuoteReviewed(false);
                            return;
                          }
                          void fetch('/api/shipping/quote/acknowledge', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ quoteId: shippingQuote.quoteId }),
                          }).then(async (response) => {
                            const result = await response.json().catch(() => ({}));
                            if (!response.ok || result?.acknowledged !== true) throw new Error(result?.error || 'Could not confirm the updated shipping estimate.');
                            setShippingQuoteReviewed(true);
                            setCheckoutError(null);
                          }).catch((error: unknown) => {
                            setShippingQuoteReviewed(false);
                            setCheckoutError(error instanceof Error ? error.message : 'Could not confirm the updated shipping estimate. Please retry.');
                          });
                        }} className="mt-1" />
                        <span>I have reviewed the updated shipping charge and order total.</span>
                      </label>
                    )}
                  </div>
                </div>
              </div>

              {/* Step 3: Payment Method */}
              <div className="bg-white rounded-2xl border border-zinc-200/80 shadow-xs p-6">
                <div className="flex items-center gap-3 pb-4 mb-4 border-b border-zinc-100">
                  <span className="w-7 h-7 rounded-full bg-zinc-950 text-white text-xs font-bold flex items-center justify-center">
                    3
                  </span>
                  <h2 className="font-serif font-bold text-lg text-zinc-950">
                    Payment Method
                  </h2>
                </div>

                <div className="space-y-3">
                  {/* Razorpay Option */}
                  <label
                    className={`block p-4 rounded-xl border cursor-pointer transition-all ${
                      paymentMethod === 'razorpay'
                        ? 'border-zinc-950 bg-zinc-50/60 shadow-xs ring-2 ring-zinc-950/5'
                        : 'border-zinc-200 hover:border-zinc-300 bg-white'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <div
                          className={`w-4 h-4 rounded-full border flex items-center justify-center ${
                            paymentMethod === 'razorpay'
                              ? 'border-zinc-950 bg-zinc-950'
                              : 'border-zinc-300'
                          }`}
                        >
                          {paymentMethod === 'razorpay' && (
                            <div className="w-1.5 h-1.5 rounded-full bg-white" />
                          )}
                        </div>
                        <CreditCard className="w-4 h-4 text-zinc-700" />
                        <div>
                          <p className="font-serif font-bold text-sm text-zinc-950">
                            Online Payment (Razorpay)
                          </p>
                          <p className="text-xs text-zinc-500">
                            UPI, cards, net banking, and other methods enabled for this Razorpay account
                          </p>
                        </div>
                      </div>
                      <span className="text-[11px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">
                        Secure online payment
                      </span>
                    </div>
                  </label>

                </div>
              </div>
            </div>

            {/* Right Summary Column (5 cols) */}
            <div className="lg:col-span-5 space-y-6 lg:sticky lg:top-24">
              <div className="bg-white rounded-2xl border border-zinc-200/80 shadow-xs p-6 space-y-6">
                <h3 className="font-serif font-bold text-lg text-zinc-950 pb-4 border-b border-zinc-100">
                  Order Summary ({itemCount} {itemCount === 1 ? 'item' : 'items'})
                </h3>

                {/* Items List Preview */}
                <div className="max-h-60 overflow-y-auto space-y-3.5 pr-1 divide-y divide-zinc-100">
                  {items.map((item) => (
                    <div
                      key={item.variantSku ? `${item.productId}-${item.variantSku}` : item.productId}
                      className="pt-3.5 first:pt-0 flex items-center gap-3"
                    >
                      <div className="relative w-12 h-12 rounded-lg bg-zinc-100 overflow-hidden shrink-0 border border-zinc-200">
                        <CheckoutItemThumbnail imageUrl={item.imageUrl} title={item.title} />
                        <span className="absolute bottom-0 right-0 bg-zinc-900 text-white text-[10px] font-bold w-4 h-4 flex items-center justify-center rounded-tl">
                          {item.quantity}
                        </span>
                      </div>

                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-bold text-zinc-900 truncate">
                          {item.title}
                        </p>
                        <p className="text-[11px] text-zinc-400">
                          {item.sellerStoreName}
                        </p>
                      </div>

                      <span className="font-mono text-xs font-bold text-zinc-900 shrink-0">
                        {formatPrice(item.unitPrice * item.quantity)}
                      </span>
                    </div>
                  ))}
                </div>

                {/* Coupon Code Section */}
                <div className="pt-4 border-t border-zinc-100">
                  {couponResult?.isValid ? (
                    <div className="p-3 rounded-xl bg-orange-50/70 border border-orange-200 flex items-center justify-between text-xs text-orange-900">
                      <div className="flex items-center gap-2">
                        <Tag className="w-4 h-4 text-orange-600" />
                        <div>
                          <span className="font-bold">{couponResult.coupon?.code}</span>
                          <span className="text-zinc-600 ml-1.5">
                            (-{formatPrice(discountAmount)})
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={handleRemoveCoupon}
                        className="text-[11px] font-medium text-rose-600 hover:text-rose-700 underline"
                      >
                        Remove
                      </button>
                    </div>
                  ) : (
                    <form onSubmit={handleApplyCoupon} className="flex gap-2">
                      <Input
                        placeholder="Enter coupon code"
                        value={couponCode}
                        onChange={(e) => setCouponCode(e.target.value.toUpperCase())}
                        className="text-xs uppercase h-9"
                      />
                      <Button
                        type="submit"
                        variant="secondary"
                        size="sm"
                        disabled={validatingCoupon || !couponCode.trim()}
                        isLoading={validatingCoupon}
                      >
                        Apply
                      </Button>
                    </form>
                  )}
                </div>

                {/* Pricing Line Items */}
                <div className="pt-4 border-t border-zinc-100 space-y-2.5 text-xs">
                  <div className="flex justify-between text-zinc-600">
                    <span>{taxPresentation.itemsSubtotalLabel}</span>
                    <span className="font-mono font-medium text-zinc-900">
                      {formatPrice(displayedPricing.subtotal)}
                    </span>
                  </div>

                  {discountAmount > 0 && (
                    <div className="flex justify-between text-emerald-700 font-medium">
                      <span>Artisanal Discount</span>
                      <span className="font-mono">-{formatPrice(discountAmount)}</span>
                    </div>
                  )}

                  <div className="flex justify-between text-zinc-600">
                    <span>Shipping charge</span>
                    <span className="font-mono font-medium text-zinc-900">
                      {shippingQuoteLoading ? 'Calculating…' : currentShippingQuote ? formatPrice(currentShippingQuote.shippingAmount) : 'Estimate unavailable'}
                    </span>
                  </div>

                  <div className="flex justify-between text-zinc-400 text-[11px]">
                    <span>{taxPresentation.taxLabel}</span>
                    <span className="font-mono">
                      {formatPrice(displayedPricing.taxAmount)}
                    </span>
                  </div>

                  <div className="pt-3 border-t border-zinc-200/80 flex justify-between items-baseline">
                    <span className="font-serif font-bold text-base text-zinc-950">
                      Grand Total
                    </span>
                    <span className="font-serif font-bold text-xl text-zinc-950">
                      {formatPrice(grandTotal)}
                    </span>
                  </div>
                </div>

                {currency !== 'INR' && isRateAvailable && (
                  <p className="rounded-lg bg-amber-50 px-3 py-2 text-[11px] leading-4 text-amber-900">
                    Prices are shown in your selected currency for reference. {rateDate
                      ? `The exchange rate was last updated ${new Date(rateDate).toLocaleString('en-GB', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' })} UTC and may be cached.`
                      : 'The exchange rate update time is unavailable.'} Razorpay will charge the exact INR total of {formatCurrency(grandTotal)} at checkout.
                  </p>
                )}
                {currency !== 'INR' && !isRateAvailable && (
                  <p className="rounded-lg bg-amber-50 px-3 py-2 text-[11px] leading-4 text-amber-900">
                    {isRateLoading ? 'Exchange rate is loading. ' : 'Exchange rate is unavailable. '}Prices are shown in INR until conversion is available. Razorpay charges the exact INR total of {formatCurrency(grandTotal)} at checkout. Please review the INR amount before continuing.
                  </p>
                )}

                {!activePaymentAttempt?.retryAvailable && (
                  <div className="flex items-start gap-2 rounded-lg border border-zinc-200 bg-white p-3 text-xs leading-5 text-zinc-600">
                    <input
                      id="checkout-terms-acknowledgement"
                      type="checkbox"
                      checked={termsAcknowledged}
                      onChange={(event) => setTermsAcknowledged(event.target.checked)}
                      aria-required="true"
                      className="mt-1 rounded border-zinc-300 text-orange-600 focus:ring-orange-500"
                    />
                    <label htmlFor="checkout-terms-acknowledgement">
                      I agree to the <Link className="font-semibold text-zinc-900 underline" href="/terms">Terms of Service</Link> and have reviewed the <Link className="font-semibold text-zinc-900 underline" href="/shipping-policy">Shipping &amp; Delivery</Link> and <Link className="font-semibold text-zinc-900 underline" href="/returns-refunds">Returns &amp; Refunds</Link> information.
                    </label>
                  </div>
                )}

                {/* Primary CTA Button */}
                <Button
                  variant="primary"
                  size="lg"
                  className="w-full text-sm font-semibold tracking-wide py-3.5"
                  onClick={handlePlaceOrder}
                  disabled={isPrimaryCheckoutActionDisabled(
                    isProcessing,
                    paymentNeedsReview,
                    ((!selectedAddress || !hasValidSelectedAddress) && !activePaymentAttempt?.retryAvailable) ||
                      (!activePaymentAttempt?.retryAvailable && !termsAcknowledged) ||
                      (!activePaymentAttempt?.retryAvailable && !isShippingQuoteReady(currentShippingQuote, shippingQuoteLoading, shippingQuoteNeedsReview, shippingQuoteReviewed)),
                  )}
                  isLoading={isProcessing}
                  rightIcon={!isProcessing ? <ArrowRight className="w-4 h-4" /> : undefined}
                >
                  {paymentNeedsReview
                      ? 'Payment Status Needs Review'
                      : activePaymentAttempt?.retryAvailable
                        ? 'Resume Existing Payment'
                        : `Pay ${formatPrice(grandTotal)} Securely`}
                </Button>

                {/* Security and policy information */}
                <div className="pt-4 border-t border-zinc-100 space-y-2.5 text-[11px] text-zinc-500">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-3.5 h-3.5 text-zinc-700 shrink-0" />
                    <span>Razorpay bank-grade 256-bit encryption</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <RotateCcw className="w-3.5 h-3.5 text-zinc-700 shrink-0" />
                    <span>Return eligibility and arrangements are not fully specified yet. See <Link className="underline" href="/returns-refunds">Returns &amp; Refunds</Link>.</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-zinc-700 shrink-0" />
                    <span>Order status updates are available in your account. Shipment tracking availability depends on the shipping service.</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
