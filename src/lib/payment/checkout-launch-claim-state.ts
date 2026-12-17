export const CHECKOUT_LAUNCH_PREPARING_LEASE_MS = 30_000;

export type CheckoutLaunchClaimState =
  | 'preparing'
  | 'launch_authorized'
  | 'released_unattempted'
  | 'payment_observed'
  | 'blocked';

export interface CheckoutLaunchClaim {
  userId: string;
  orderId: string;
  claimId: string;
  generation: number;
  state: CheckoutLaunchClaimState;
  createdAt: string;
  leaseUntil?: string;
  razorpayOrderId?: string;
  authorizedAt?: string;
  releasedAt?: string;
  releaseReason?: string;
  observedPaymentId?: string;
}

export type CheckoutLaunchClaimDecision =
  | { kind: 'acquired'; claim: CheckoutLaunchClaim }
  | { kind: 'conflict'; state: CheckoutLaunchClaimState }
  | { kind: 'legacy_untracked' };

export function isCheckoutLaunchPreparingLeaseActive(
  claim: Partial<CheckoutLaunchClaim> | undefined,
  now = Date.now(),
): boolean {
  if (claim?.state !== 'preparing' || typeof claim.leaseUntil !== 'string') return false;
  const expiresAt = Date.parse(claim.leaseUntil);
  return Number.isFinite(expiresAt) && expiresAt > now;
}

export function isCheckoutLaunchBlocking(
  claim: Partial<CheckoutLaunchClaim> | undefined,
  now = Date.now(),
): boolean {
  if (!claim) return false;
  if (claim.state === 'preparing') return isCheckoutLaunchPreparingLeaseActive(claim, now);
  if (claim.state === 'released_unattempted' &&
      claim.releaseReason === 'checkout_dismissed_provider_order_unattempted') return true;
  return claim.state !== 'released_unattempted';
}

export function decideCheckoutLaunchClaim(
  current: Partial<CheckoutLaunchClaim> | undefined,
  orderHasRazorpayOrderId: boolean,
  input: { userId: string; orderId: string; claimId: string; now?: number },
): CheckoutLaunchClaimDecision {
  const now = input.now ?? Date.now();
  if (!current && orderHasRazorpayOrderId) return { kind: 'legacy_untracked' };
  // Claims released by the previous dismissal flow may have relied on a
  // non-atomic provider snapshot. Keep those historical claims blocked.
  if (current?.state === 'released_unattempted' &&
      current.releaseReason === 'checkout_dismissed_provider_order_unattempted') {
    return { kind: 'conflict', state: 'blocked' };
  }
  if (current && isCheckoutLaunchBlocking(current, now)) {
    return { kind: 'conflict', state: current.state || 'blocked' };
  }

  const currentGeneration = typeof current?.generation === 'number' ? current.generation : 0;
  const previousGeneration = Number.isSafeInteger(currentGeneration) && currentGeneration > 0
    ? currentGeneration
    : 0;
  const claim: CheckoutLaunchClaim = {
    userId: input.userId,
    orderId: input.orderId,
    claimId: input.claimId,
    generation: previousGeneration + 1,
    state: 'preparing',
    createdAt: new Date(now).toISOString(),
    leaseUntil: new Date(now + CHECKOUT_LAUNCH_PREPARING_LEASE_MS).toISOString(),
    ...(typeof current?.razorpayOrderId === 'string' ? { razorpayOrderId: current.razorpayOrderId } : {}),
  };
  return { kind: 'acquired', claim };
}

export function buildPaymentObservedClaimUpdate(
  value: unknown,
  razorpayOrderId: string,
  paymentId: string,
  now = new Date().toISOString(),
): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const claim = value as Partial<CheckoutLaunchClaim>;
  if (claim.razorpayOrderId && claim.razorpayOrderId !== razorpayOrderId) return undefined;
  return {
    state: 'payment_observed',
    razorpayOrderId,
    observedPaymentId: paymentId,
    updatedAt: now,
    leaseUntil: null,
  };
}
