import { createHash } from 'node:crypto';

export type LedgerEnvironment = 'test' | 'live';
export type LedgerProvider = 'razorpay' | 'fake_test';
export type LedgerCurrency = 'INR';

export interface PaymentScope {
  provider: LedgerProvider;
  merchantAccountNamespace: string;
  environment: LedgerEnvironment;
  paymentId: string;
}

export interface UnitComponent {
  amountPaise: number;
  refundDeltaPaise: number;
}

export const ALLOCATION_COMPONENTS = [
  'merchandiseGross',
  'couponDiscount',
  'outboundShipping',
  'reverseShippingDeduction',
  'taxBreakdown',
  'approvedOther',
] as const;

export type AllocationComponentName = typeof ALLOCATION_COMPONENTS[number];
export type UnitComponents = Partial<Record<AllocationComponentName, UnitComponent>>;

export interface AllocationBundleInput {
  orderItemId: string;
  unitIndex: number;
  components: UnitComponents;
  sourceSnapshotHash: string;
}

export interface AllocationBundle extends AllocationBundleInput {
  schemaVersion: 2;
  allocationId: string;
  allocationKind: 'physical_unit_bundle_v1';
  paymentScopeKey: string;
  paymentId: string;
  casaioOrderId: string;
  operationId: string;
  currency: LedgerCurrency;
  componentSetHash: string;
  authorizedUnitRefundPaise: number;
  allocationStatus: 'ready';
  createdAt: string;
}

export interface CapturedPaymentRecord {
  schemaVersion: 1;
  paymentScopeKey: string;
  provider: LedgerProvider;
  merchantAccountNamespace: string;
  environment: LedgerEnvironment;
  paymentId: string;
  casaioOrderId: string;
  capturedAmountPaise: number;
  currency: LedgerCurrency;
  providerStatus: 'captured';
  evidenceRef: string;
  verifiedAt: unknown;
}

export interface RefundAccountRecord {
  schemaVersion: 1;
  paymentScopeKey: string;
  paymentId: string;
  casaioOrderId: string;
  capturedAmountPaise: number;
  currency: LedgerCurrency;
  reservedAmountPaise: number;
  processedAmountPaise: number;
  version: number;
  reconciliationRequired: boolean;
  refundSubmissionsBlocked: true;
  invariantStatus: string;
  overRefundPaise: number;
}

export interface RefundReservationRecord {
  schemaVersion: 1;
  reservationId: string;
  operationId: string;
  childOrdinal: number;
  paymentScopeKey: string;
  paymentId: string;
  casaioOrderId: string;
  orderItemId: string;
  unitIndex: number;
  guardId: string;
  generationId: string;
  allocationId: string;
  reservationKind: 'unit_child';
  amountPaise: number;
  remainingExposurePaise: number;
  currency: LedgerCurrency;
  state: 'reserved' | 'consumed' | 'released' | 'reconciliation_required';
  version: number;
}

export interface ChildSetRefundOperationRecord {
  schemaVersion: 1;
  operationId: string;
  operationType: 'cancellation_full' | 'return_partial';
  idempotencyIdentity: string;
  inputDigest: string;
  paymentScopeKey: string;
  paymentId: string;
  casaioOrderId: string;
  authorizedAmountPaise: number;
  currency: LedgerCurrency;
  allocationManifestKind: 'unit_allocation_v1';
  allocationManifestId: string;
  reservationMode: 'child_set';
  childReservationCount: number;
  childReservationSetHash: string;
  state: 'reserved' | 'submission_unknown' | 'processed' | 'released' | 'reconciliation_required';
  providerOutcome: 'not_submitted' | 'pending' | 'unknown' | 'failed_observed' | 'processed';
}

/** Aggregate provider attempt. It mirrors the operation amount and never holds funds itself. */
export interface AggregateRefundAttemptRecord {
  schemaVersion: 1;
  attemptId: string;
  operationId: string;
  paymentScopeKey: string;
  paymentId: string;
  provider: LedgerProvider;
  environment: LedgerEnvironment;
  amountPaise: number;
  currency: LedgerCurrency;
  state: 'prepared' | 'submission_started' | 'submission_unknown' | 'provider_accepted' |
    'processed' | 'failed' | 'reconciliation_required';
  childReservationSetHash: string;
  childReservationCount: number;
  reservationId?: never;
}

export interface RefundUnitGuardRecord {
  schemaVersion: 1;
  guardId: string;
  paymentScopeKey: string;
  casaioOrderId: string;
  orderItemId: string;
  unitIndex: number;
  generationCounter: number;
  currentGenerationId: string;
  activeGenerationId: string | null;
  currentOperationId: string;
  currentReservationId: string;
}

/** Order-wide exclusion between a full cancellation and partial return claims. */
export interface RefundOrderCancellationGuardRecord {
  schemaVersion: 1;
  guardId: string;
  orderId: string;
  paymentScopeKey: string;
  state: 'open' | 'partial_active' | 'partial_processed' | 'cancellation_active' | 'cancellation_processed' | 'released' | 'reconciliation_required';
  activePartialClaimCount: number;
  hasProcessedPartialClaim: boolean;
  activeFullCancellationOperationId: string | null;
  version: number;
  lastTransitionEventId: string;
}

export interface RefundUnitGenerationRecord {
  schemaVersion: 1;
  generationId: string;
  generation: number;
  guardId: string;
  paymentScopeKey: string;
  paymentId: string;
  casaioOrderId: string;
  operationId: string;
  allocationId: string;
  reservationId: string;
  orderItemId: string;
  unitIndex: number;
}

export interface RefundFinancialEventRecord {
  schemaVersion: 1;
  eventId: string;
  eventType: string;
  paymentScopeKey: string;
  paymentId?: string;
  casaioOrderId?: string;
  operationId?: string;
  reservationId?: string;
  generationId?: string;
  providerRefundKey?: string | null;
  refundId?: string | null;
  amountPaise?: number | null;
  currency: LedgerCurrency;
  source: 'fake_test_fixture' | 'provider_evidence' | 'operator_evidence';
  createdAt: unknown;
}

/** Payment-level verified provider money that cannot yet be mapped to a Casaio refund allocation. */
export interface UnallocatedProviderRefundRecord {
  schemaVersion: 1;
  providerRefundKey: string;
  provider: LedgerProvider;
  merchantAccountNamespace: string;
  environment: LedgerEnvironment;
  paymentScopeKey: string;
  paymentId: string;
  casaioOrderId: string;
  refundId: string;
  providerStatus: 'processed';
  amountPaise: number;
  currency: LedgerCurrency;
  allocationStatus: 'unallocated';
  reconciliationState: 'open';
  sourceEventId: string;
  source: 'fake_test_fixture';
  createdAt: unknown;
  updatedAt: unknown;
}

export interface ChildIdentity {
  childOrdinal: number;
  orderItemId: string;
  unitIndex: number;
  allocationId: string;
  componentSetHash: string;
  guardId: string;
  generationId: string;
  reservationId: string;
  amountPaise: number;
  currency: LedgerCurrency;
}

export interface LedgerAuthorizationContext {
  /** Constructed from a server-verified principal; never accept this shape from a request body. */
  actorId: string;
  role: 'customer' | 'support' | 'seller' | 'admin' | 'finance_maker' | 'finance_reviewer' | 'ledger_test';
  active: boolean;
  capabilities: readonly string[];
  approval?: { approvalId: string; approvedBy: string; scopeDigest: string };
}

export type LedgerAction = 'seed_test_capture' | 'reserve_test' | 'test_provider_outcome' |
  'create_operation' | 'approve' | 'submit' | 'release' | 'retry' | 'reconcile' | 'import_legacy';

export class LedgerValidationError extends Error {
  readonly code: string;

  constructor(code: string, message = code) {
    super(message);
    this.name = 'LedgerValidationError';
    this.code = code;
  }
}

export function assertSafePaise(value: unknown, allowZero = false): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < (allowZero ? 0 : 1)) {
    throw new LedgerValidationError('INVALID_INR_PAISE');
  }
}

function nonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new LedgerValidationError(`INVALID_${field.toUpperCase()}`);
  }
}

export function canonicalJson(value: readonly unknown[]): string {
  // All persisted identities use fixed-position JSON tuples of primitive strings/numbers.
  // Reject unsupported values so JS omission/coercion cannot change an identity silently.
  const validate = (entry: unknown): void => {
    if (Array.isArray(entry)) {
      entry.forEach(validate);
      return;
    }
    if (typeof entry !== 'string' && typeof entry !== 'number') {
      throw new LedgerValidationError('NON_CANONICAL_IDENTITY_VALUE');
    }
    if (typeof entry === 'number' && !Number.isSafeInteger(entry)) {
      throw new LedgerValidationError('NON_CANONICAL_IDENTITY_NUMBER');
    }
  };
  validate(value);
  return JSON.stringify(value);
}

export function sha256Canonical(tuple: readonly unknown[]): string {
  return createHash('sha256').update(canonicalJson(tuple), 'utf8').digest('hex');
}

export function validatePaymentScope(scope: PaymentScope): void {
  if (!scope || (scope.provider !== 'razorpay' && scope.provider !== 'fake_test') ||
      (scope.environment !== 'test' && scope.environment !== 'live')) {
    throw new LedgerValidationError('INVALID_PAYMENT_SCOPE');
  }
  nonEmpty(scope.merchantAccountNamespace, 'merchant_namespace');
  nonEmpty(scope.paymentId, 'payment_id');
  if (scope.provider === 'fake_test' && (scope.environment !== 'test' ||
      !scope.merchantAccountNamespace.startsWith('casaio_fake_') || !scope.paymentId.startsWith('fake_pay_'))) {
    throw new LedgerValidationError('INVALID_FAKE_PROVIDER_IDENTITY');
  }
}

export function paymentScopeKey(scope: PaymentScope): string {
  validatePaymentScope(scope);
  return sha256Canonical([
    'casaio-captured-payment-v1', scope.provider, scope.merchantAccountNamespace,
    scope.environment, scope.paymentId,
  ]);
}

export function providerRefundKey(scope: PaymentScope, refundId: string): string {
  validatePaymentScope(scope);
  nonEmpty(refundId, 'refund_id');
  if (scope.provider === 'fake_test' && !refundId.startsWith('fake_rfnd_')) {
    throw new LedgerValidationError('INVALID_FAKE_REFUND_IDENTITY');
  }
  return sha256Canonical([
    'casaio-provider-refund-v2', scope.provider, scope.merchantAccountNamespace,
    scope.environment, scope.paymentId, refundId,
  ]);
}

export function webhookDeliveryKey(
  provider: LedgerProvider,
  merchantAccountNamespace: string,
  environment: LedgerEnvironment,
  eventId: string,
): string {
  nonEmpty(merchantAccountNamespace, 'merchant_namespace');
  nonEmpty(eventId, 'provider_event_id');
  return sha256Canonical(['casaio-webhook-event-v1', provider, merchantAccountNamespace, environment, eventId]);
}

export function operationIdentity(paymentKey: string, orderId: string, idempotencyIdentity: string): string {
  nonEmpty(orderId, 'order_id');
  nonEmpty(idempotencyIdentity, 'idempotency_identity');
  return sha256Canonical(['casaio-refund-operation-v1', paymentKey, orderId, idempotencyIdentity]);
}

export function unitGuardId(orderId: string, orderItemId: string, unitIndex: number): string {
  nonEmpty(orderId, 'order_id');
  nonEmpty(orderItemId, 'order_item_id');
  if (!Number.isSafeInteger(unitIndex) || unitIndex < 0) throw new LedgerValidationError('INVALID_UNIT_INDEX');
  return sha256Canonical(['casaio-refund-unit-guard-v1', orderId, orderItemId, unitIndex]);
}

export function orderCancellationGuardId(orderId: string): string {
  nonEmpty(orderId, 'order_id');
  return sha256Canonical(['casaio-refund-order-cancellation-guard-v1', orderId]);
}

export function orderAllocationManifestId(orderId: string): string {
  nonEmpty(orderId, 'order_id');
  return sha256Canonical(['casaio-refund-order-allocation-manifest-v1', orderId]);
}

export function unitGenerationId(guardId: string, generation: number): string {
  if (!Number.isSafeInteger(generation) || generation < 1) throw new LedgerValidationError('INVALID_GENERATION');
  return sha256Canonical(['casaio-refund-unit-generation-v1', guardId, generation]);
}

export function childReservationId(operationId: string, childOrdinal: number): string {
  if (!Number.isSafeInteger(childOrdinal) || childOrdinal < 0) throw new LedgerValidationError('INVALID_CHILD_ORDINAL');
  return sha256Canonical(['casaio-refund-child-reservation-v1', operationId, childOrdinal]);
}

export function allocationBundleId(
  paymentKey: string,
  orderId: string,
  operationId: string,
  orderItemId: string,
  unitIndex: number,
): string {
  nonEmpty(orderId, 'order_id');
  nonEmpty(orderItemId, 'order_item_id');
  if (!Number.isSafeInteger(unitIndex) || unitIndex < 0) throw new LedgerValidationError('INVALID_UNIT_INDEX');
  return sha256Canonical([
    'casaio-refund-unit-allocation-v1', paymentKey, orderId, operationId, orderItemId, unitIndex,
  ]);
}

export function validateComponents(components: UnitComponents): number {
  if (!components || typeof components !== 'object' || Array.isArray(components)) {
    throw new LedgerValidationError('INVALID_COMPONENT_MAP');
  }
  const keys = Object.keys(components);
  if (keys.some((key) => !ALLOCATION_COMPONENTS.includes(key as AllocationComponentName))) {
    throw new LedgerValidationError('UNKNOWN_ALLOCATION_COMPONENT');
  }
  const canonicalKeys = ALLOCATION_COMPONENTS.filter((key) => Object.hasOwn(components, key));
  if (keys.some((key, index) => key !== canonicalKeys[index])) {
    throw new LedgerValidationError('NON_CANONICAL_COMPONENT_ORDER');
  }
  if (!components.merchandiseGross || !components.couponDiscount) {
    throw new LedgerValidationError('REQUIRED_ALLOCATION_COMPONENT_MISSING');
  }

  let total = 0;
  for (const key of keys as AllocationComponentName[]) {
    const component = components[key];
    if (!component || typeof component !== 'object') throw new LedgerValidationError('INVALID_ALLOCATION_COMPONENT');
    assertSafePaise(component.amountPaise, true);
    if (!Number.isSafeInteger(component.refundDeltaPaise)) throw new LedgerValidationError('INVALID_COMPONENT_DELTA');
    if (component.refundDeltaPaise < 0 && key !== 'couponDiscount' && key !== 'reverseShippingDeduction') {
      throw new LedgerValidationError('INVALID_NEGATIVE_COMPONENT_DELTA');
    }
    if (component.refundDeltaPaise > 0 && key === 'reverseShippingDeduction') {
      throw new LedgerValidationError('REVERSE_SHIPPING_MUST_NOT_INCREASE_REFUND');
    }
    if (key === 'taxBreakdown' && component.refundDeltaPaise !== 0) {
      throw new LedgerValidationError('TAX_BREAKDOWN_CANNOT_ADD_REFUND');
    }
    if (key === 'taxBreakdown' && component.amountPaise !== 0) {
      throw new LedgerValidationError('TAX_POLICY_NOT_APPROVED');
    }
    if (key === 'approvedOther' && component.amountPaise !== 0) {
      throw new LedgerValidationError('OTHER_COMPONENT_POLICY_NOT_APPROVED');
    }
    if (key === 'merchandiseGross' && (component.refundDeltaPaise <= 0 || component.refundDeltaPaise !== component.amountPaise)) {
      throw new LedgerValidationError('MERCHANDISE_REFUND_MUST_MATCH_COMPONENT');
    }
    if (key === 'couponDiscount' && component.refundDeltaPaise !== -component.amountPaise) {
      throw new LedgerValidationError('COUPON_DELTA_MUST_MATCH_COMPONENT');
    }
    if (key === 'outboundShipping' && component.refundDeltaPaise !== 0 && component.refundDeltaPaise !== component.amountPaise) {
      throw new LedgerValidationError('SHIPPING_DELTA_MUST_MATCH_COMPONENT');
    }
    if (key === 'reverseShippingDeduction' && component.refundDeltaPaise !== 0 && component.refundDeltaPaise !== -component.amountPaise) {
      throw new LedgerValidationError('REVERSE_SHIPPING_DEDUCTION_MUST_MATCH_COMPONENT');
    }
    if (key === 'approvedOther' && component.refundDeltaPaise !== 0 && component.refundDeltaPaise !== component.amountPaise) {
      throw new LedgerValidationError('APPROVED_OTHER_DELTA_MUST_MATCH_COMPONENT');
    }
    total += component.refundDeltaPaise;
    if (!Number.isSafeInteger(total)) throw new LedgerValidationError('ALLOCATION_SUM_OVERFLOW');
  }
  assertSafePaise(total);
  if (components.merchandiseGross.amountPaise + components.couponDiscount.refundDeltaPaise < 0) {
    throw new LedgerValidationError('DISCOUNT_EXCEEDS_MERCHANDISE');
  }
  return total;
}

export function buildChildSet(children: readonly Omit<ChildIdentity, 'childOrdinal'>[]): {
  childReservationCount: number;
  childReservationSetHash: string;
  amountPaise: number;
  ordered: ChildIdentity[];
} {
  if (children.length < 1 || children.length > 60) throw new LedgerValidationError('CHILD_SET_OUTSIDE_FOUNDATION_BOUND');
  const sorted = [...children].sort((a, b) => a.orderItemId.localeCompare(b.orderItemId) || a.unitIndex - b.unitIndex);
  let amountPaise = 0;
  const ordered = sorted.map((child, childOrdinal) => {
    assertSafePaise(child.amountPaise);
    if (child.currency !== 'INR') throw new LedgerValidationError('UNSUPPORTED_CURRENCY');
    amountPaise += child.amountPaise;
    if (!Number.isSafeInteger(amountPaise)) throw new LedgerValidationError('CHILD_SET_SUM_OVERFLOW');
    return { ...child, childOrdinal };
  });
  const distinctUnits = new Set(ordered.map((child) => child.allocationId));
  if (distinctUnits.size !== ordered.length) throw new LedgerValidationError('DUPLICATE_CHILD_ALLOCATION');
  const unitKeys = new Set(ordered.map((child) => `${child.orderItemId}\0${child.unitIndex}`));
  if (unitKeys.size !== ordered.length) throw new LedgerValidationError('DUPLICATE_PHYSICAL_UNIT');
  for (const [field, values] of [
    ['guard', ordered.map((child) => child.guardId)],
    ['generation', ordered.map((child) => child.generationId)],
    ['reservation', ordered.map((child) => child.reservationId)],
  ] as const) {
    if (new Set(values).size !== values.length) throw new LedgerValidationError(`DUPLICATE_CHILD_${field.toUpperCase()}`);
  }
  const tuples = ordered.map((child) => [
    child.childOrdinal, child.allocationId, child.componentSetHash, child.guardId,
    child.generationId, child.reservationId, child.amountPaise, child.currency,
  ]);
  return {
    childReservationCount: ordered.length,
    childReservationSetHash: sha256Canonical(['casaio-refund-child-set-v1', tuples]),
    amountPaise,
    ordered,
  };
}

export function authorizeLedgerAction(
  actor: LedgerAuthorizationContext | null | undefined,
  action: LedgerAction,
  scope: PaymentScope,
  expectedScopeDigest?: string,
): boolean {
  // No finance-role assignment or trusted server-auth adapter has been approved yet.
  // Keep every production action denied until that adapter is implemented separately.
  void actor;
  void action;
  void scope;
  void expectedScopeDigest;
  return false;
}

export function assertFakeTestScope(scope: PaymentScope): void {
  validatePaymentScope(scope);
  if (scope.provider !== 'fake_test' || scope.environment !== 'test') {
    throw new LedgerValidationError('PROVIDER_DISABLED_IN_FOUNDATION');
  }
}

