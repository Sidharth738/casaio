import 'server-only';

import { FieldValue, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { assertRefundLedgerEmulatorDb } from './ledger-emulator-db';
import {
  allocationBundleId,
  assertFakeTestScope,
  assertSafePaise,
  buildChildSet,
  childReservationId,
  operationIdentity,
  orderAllocationManifestId,
  orderCancellationGuardId,
  paymentScopeKey,
  providerRefundKey,
  sha256Canonical,
  unitGenerationId,
  unitGuardId,
  validateComponents,
  type AllocationBundle,
  type AllocationBundleInput,
  type LedgerAuthorizationContext,
  type PaymentScope,
} from './ledger-model';

type LedgerDb = Pick<Firestore, 'collection' | 'runTransaction'>;
type LedgerTx = Transaction;

const MAX_FOUNDATION_CHILDREN = 60;
const TEST_NAMESPACE_PREFIX = 'casaio_fake_';

export type LedgerMetrics = {
  reads: number;
  writes: number;
  transactionAttempts: number;
  writePayloadBytesEstimate: number;
};
type MutableLedgerMetrics = LedgerMetrics & { testOnlyFailAfterQueuedWrites?: number };

export interface FakeCaptureInput {
  scope: PaymentScope;
  casaioOrderId: string;
  amountPaise: number;
  evidenceRef: string;
  actor: LedgerAuthorizationContext;
}

export interface FakeReserveInput {
  scope: PaymentScope;
  casaioOrderId: string;
  idempotencyIdentity: string;
  operationType?: 'cancellation_full' | 'return_partial';
  units: readonly AllocationBundleInput[];
  /** Complete synthetic order-time allocation snapshot used only by the emulator foundation. */
  orderUnits: readonly AllocationBundleInput[];
  orderLevelTotals: { couponDiscountPaise: number; outboundShippingPaise: number };
  /** Failure injection for transaction atomicity tests; accepted only for ledger_test actors. */
  testOnlyFailAfterQueuedWrites?: number;
  /** Test-only rendezvous after the transaction has completed its read set. */
  testOnlyAfterTransactionReads?: (attempt: number) => Promise<void>;
  actor: LedgerAuthorizationContext;
}

export type FakeProviderOutcome = {
  scope: PaymentScope;
  casaioOrderId: string;
  operationId: string;
  eventId: string;
  outcome: 'pending' | 'unknown' | 'failed' | 'processed';
  refundId?: string;
  amountPaise?: number;
  currency?: 'INR';
  terminalNoFundsMoved?: boolean;
  completeHistory?: boolean;
  /** Failure injection for transaction atomicity tests; accepted only for ledger_test actors. */
  testOnlyFailAfterQueuedWrites?: number;
  /** Test-only rendezvous after the transaction has completed its read set. */
  testOnlyAfterTransactionReads?: (attempt: number) => Promise<void>;
  actor: LedgerAuthorizationContext;
};

function ensureTestActor(actor: LedgerAuthorizationContext, capability: string): void {
  if (actor.role !== 'ledger_test' || actor.active !== true ||
      !actor.actorId.startsWith('test_harness_') || !actor.capabilities.includes(capability)) {
    throw new Error('LEDGER_TEST_AUTHORIZATION_DENIED');
  }
}

async function runTestOnlyReadBarrier(
  actor: LedgerAuthorizationContext,
  barrier: ((attempt: number) => Promise<void>) | undefined,
  attempt: number,
): Promise<void> {
  if (!barrier) return;
  if (actor.role !== 'ledger_test' || actor.active !== true || !actor.actorId.startsWith('test_harness_')) {
    throw new Error('LEDGER_TEST_AUTHORIZATION_DENIED');
  }
  await barrier(attempt);
}

function ensureFakePaymentScope(scope: PaymentScope): string {
  assertFakeTestScope(scope);
  if (!scope.merchantAccountNamespace.startsWith(TEST_NAMESPACE_PREFIX)) {
    throw new Error('FAKE_PROVIDER_NAMESPACE_REQUIRED');
  }
  return paymentScopeKey(scope);
}

function ref(db: LedgerDb, collection: string, id: string) {
  return db.collection(collection).doc(id);
}

function childTimestamp() {
  return FieldValue.serverTimestamp();
}

function read(tx: LedgerTx, document: ReturnType<typeof ref>, metrics: MutableLedgerMetrics) {
  metrics.reads++;
  return tx.get(document);
}

function maybeInjectWriteFailure(metrics: MutableLedgerMetrics) {
  if (metrics.testOnlyFailAfterQueuedWrites === metrics.writes) {
    throw new Error('INJECTED_TEST_TRANSACTION_FAILURE');
  }
}

function create(tx: LedgerTx, document: ReturnType<typeof ref>, data: Record<string, unknown>, metrics: MutableLedgerMetrics) {
  metrics.writes++;
  metrics.writePayloadBytesEstimate += Buffer.byteLength(JSON.stringify(data), 'utf8');
  tx.create(document, data);
  maybeInjectWriteFailure(metrics);
}

function update(tx: LedgerTx, document: ReturnType<typeof ref>, data: Record<string, unknown>, metrics: MutableLedgerMetrics) {
  metrics.writes++;
  metrics.writePayloadBytesEstimate += Buffer.byteLength(JSON.stringify(data), 'utf8');
  tx.update(document, data);
  maybeInjectWriteFailure(metrics);
}

function fakeActorForEvent(actor: LedgerAuthorizationContext, scope: PaymentScope) {
  ensureTestActor(actor, 'ledger:test-provider-outcome');
  ensureFakePaymentScope(scope);
}

export async function seedFakeCapturedPayment(input: FakeCaptureInput, db: LedgerDb) {
  assertRefundLedgerEmulatorDb(db);
  const scopeKey = ensureFakePaymentScope(input.scope);
  ensureTestActor(input.actor, 'ledger:test-seed');
  if (typeof input.casaioOrderId !== 'string' || !input.casaioOrderId.trim() ||
      typeof input.evidenceRef !== 'string' || !input.evidenceRef.startsWith('fixture:')) {
    throw new Error('INVALID_FAKE_CAPTURE_EVIDENCE');
  }
  assertSafePaise(input.amountPaise);

  const captureRef = ref(db, 'capturedPayments', scopeKey);
  const accountRef = ref(db, 'refundAccounts', scopeKey);
  let transactionAttempts = 0;
  const metrics: LedgerMetrics = { reads: 0, writes: 0, transactionAttempts, writePayloadBytesEstimate: 0 };
  const result = await db.runTransaction(async (tx) => {
    transactionAttempts++;
    metrics.transactionAttempts = transactionAttempts;
    const [captureSnap, accountSnap] = await Promise.all([
      read(tx, captureRef, metrics), read(tx, accountRef, metrics),
    ]);
    const captureIdentity = {
      schemaVersion: 1,
      provider: 'fake_test',
      environment: 'test',
      merchantAccountNamespace: input.scope.merchantAccountNamespace,
      paymentScopeKey: scopeKey,
      paymentId: input.scope.paymentId,
      casaioOrderId: input.casaioOrderId,
      amountPaise: input.amountPaise,
      currency: 'INR',
      providerStatus: 'captured',
      evidenceRef: input.evidenceRef,
    };
    if (captureSnap.exists || accountSnap.exists) {
      const prior = captureSnap.data();
      const account = accountSnap.data();
      if (!captureSnap.exists || !accountSnap.exists ||
          prior?.paymentScopeKey !== scopeKey || prior?.provider !== 'fake_test' ||
          prior?.paymentId !== input.scope.paymentId || prior?.amountPaise !== input.amountPaise ||
          prior?.merchantAccountNamespace !== input.scope.merchantAccountNamespace || prior?.environment !== 'test' ||
          prior?.currency !== 'INR' || prior?.providerStatus !== 'captured' ||
          prior?.casaioOrderId !== input.casaioOrderId || account?.provider !== 'fake_test' ||
          account?.paymentScopeKey !== scopeKey || account?.paymentId !== input.scope.paymentId ||
          account?.casaioOrderId !== input.casaioOrderId || account?.capturedAmountPaise !== input.amountPaise ||
          account?.currency !== 'INR' || account?.refundSubmissionsBlocked !== true) {
        throw new Error('FAKE_CAPTURE_IDENTITY_CONFLICT');
      }
      return { kind: 'already_exists' as const, paymentScopeKey: scopeKey };
    }
    create(tx, captureRef, { ...captureIdentity, verifiedAt: childTimestamp() }, metrics);
    create(tx, accountRef, {
      schemaVersion: 1,
      paymentScopeKey: scopeKey,
      provider: 'fake_test',
      merchantAccountNamespace: input.scope.merchantAccountNamespace,
      environment: 'test',
      paymentId: input.scope.paymentId,
      casaioOrderId: input.casaioOrderId,
      capturedAmountPaise: input.amountPaise,
      currency: 'INR',
      reservedAmountPaise: 0,
      processedAmountPaise: 0,
      version: 1,
      reconciliationRequired: false,
      refundSubmissionsBlocked: true,
      invariantStatus: 'healthy',
      overRefundPaise: 0,
      blockReasons: ['FAKE_PROVIDER_SCOPE_ONLY'],
      updatedAt: childTimestamp(),
    }, metrics);
    return { kind: 'created' as const, paymentScopeKey: scopeKey };
  });
  return { ...result, metrics };
}

function operationPathId(scopeKey: string, orderId: string, idempotencyIdentity: string) {
  return operationIdentity(scopeKey, orderId, idempotencyIdentity);
}

function componentIdentityTuples(components: AllocationBundleInput['components']): Array<Array<string | number>> {
  return (Object.entries(components) as Array<[string, { amountPaise: number; refundDeltaPaise: number } | undefined]>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, component]) => {
      if (!component) throw new Error('INVALID_ALLOCATION_COMPONENT');
      return [name, component.amountPaise, component.refundDeltaPaise];
    });
}

function normalizeUnit(unit: AllocationBundleInput) {
  const components = Object.fromEntries(Object.entries(unit.components || {}).map(([key, value]) =>
    [key, value ? { amountPaise: value.amountPaise, refundDeltaPaise: value.refundDeltaPaise } : value])) as AllocationBundleInput['components'];
  const amountPaise = validateComponents(components);
  if (typeof unit.orderItemId !== 'string' || !unit.orderItemId.trim() ||
      !Number.isSafeInteger(unit.unitIndex) || unit.unitIndex < 0 ||
      !/^[a-f0-9]{64}$/.test(unit.sourceSnapshotHash)) throw new Error('INVALID_UNIT_ALLOCATION_INPUT');
  const componentSetHash = sha256Canonical(['casaio-unit-components-v1', componentIdentityTuples(components)]);
  return { ...unit, components, amountPaise, componentSetHash };
}

function orderAllocationSnapshot(
  orderId: string,
  orderUnits: readonly AllocationBundleInput[],
  totals: FakeReserveInput['orderLevelTotals'],
) {
  if (!Array.isArray(orderUnits) || orderUnits.length < 1 || orderUnits.length > MAX_FOUNDATION_CHILDREN) {
    throw new Error('ORDER_ALLOCATION_UNIT_SET_OUTSIDE_FOUNDATION_BOUND');
  }
  assertSafePaise(totals?.couponDiscountPaise, true);
  assertSafePaise(totals?.outboundShippingPaise, true);
  const normalized = orderUnits.map(normalizeUnit)
    .sort((a, b) => a.orderItemId.localeCompare(b.orderItemId) || a.unitIndex - b.unitIndex);
  const unitKeys = new Set(normalized.map((unit) => `${unit.orderItemId}\0${unit.unitIndex}`));
  if (unitKeys.size !== normalized.length) throw new Error('DUPLICATE_ORDER_ALLOCATION_UNIT');
  const allocatedCoupon = normalized.reduce((sum, unit) => sum + (unit.components.couponDiscount?.amountPaise || 0), 0);
  const allocatedShipping = normalized.reduce((sum, unit) => sum + (unit.components.outboundShipping?.amountPaise || 0), 0);
  if (!Number.isSafeInteger(allocatedCoupon) || !Number.isSafeInteger(allocatedShipping) ||
      allocatedCoupon !== totals.couponDiscountPaise || allocatedShipping !== totals.outboundShippingPaise) {
    throw new Error('ORDER_LEVEL_ALLOCATION_TOTAL_MISMATCH');
  }
  const entries = normalized.map((unit) => ({
    orderItemId: unit.orderItemId,
    unitIndex: unit.unitIndex,
    sourceSnapshotHash: unit.sourceSnapshotHash,
    components: unit.components,
    amountPaise: unit.amountPaise,
    componentSetHash: unit.componentSetHash,
  }));
  const contentHash = sha256Canonical([
    'casaio-order-allocation-source-v1', orderId, 'INR',
    totals.couponDiscountPaise, totals.outboundShippingPaise,
    entries.map((entry) => [entry.orderItemId, entry.unitIndex, entry.sourceSnapshotHash,
      entry.componentSetHash, entry.amountPaise]),
  ]);
  return {
    schemaVersion: 1,
    manifestKind: 'order_unit_allocation_source_v1',
    manifestId: orderAllocationManifestId(orderId),
    orderId,
    currency: 'INR',
    sourceTotals: totals,
    unitEntryCount: entries.length,
    entries,
    contentHash,
  };
}

async function verifyExistingOperationChildSet(
  tx: LedgerTx,
  db: LedgerDb,
  metrics: MutableLedgerMetrics,
  input: FakeReserveInput,
  scopeKey: string,
  operation: Record<string, unknown>,
  manifest: Record<string, unknown>,
  account: Record<string, unknown>,
  sourceSnapshot: Record<string, unknown>,
): Promise<void> {
  if (!Array.isArray(manifest.entries) || manifest.entries.length !== operation.childReservationCount ||
      manifest.operationId !== operation.operationId || manifest.paymentScopeKey !== scopeKey ||
      manifest.casaioOrderId !== input.casaioOrderId || manifest.reservationMode !== 'child_set' ||
      manifest.manifestKind !== 'unit_allocation_v1' || manifest.amountPaise !== operation.authorizedAmountPaise ||
      manifest.childReservationSetHash !== operation.childReservationSetHash ||
      manifest.manifestId !== sha256Canonical(['casaio-refund-allocation-manifest-v1', operation.operationId]) ||
      manifest.orderAllocationManifestHash !== sourceSnapshot.contentHash || sourceSnapshot.schemaVersion !== 1 ||
      sourceSnapshot.orderId !== input.casaioOrderId ||
      sourceSnapshot.manifestId !== operation.orderAllocationManifestId ||
      sourceSnapshot.manifestId !== orderAllocationManifestId(input.casaioOrderId) || !Array.isArray(sourceSnapshot.entries)) {
    throw new Error('EXISTING_OPERATION_REQUIRES_RECONCILIATION');
  }
  const normalizedSource = orderAllocationSnapshot(input.casaioOrderId,
    (sourceSnapshot.entries as Array<Record<string, unknown>>).map((entry) => ({
      orderItemId: String(entry.orderItemId || ''),
      unitIndex: Number(entry.unitIndex),
      sourceSnapshotHash: String(entry.sourceSnapshotHash || ''),
      components: entry.components as AllocationBundleInput['components'],
    })), sourceSnapshot.sourceTotals as FakeReserveInput['orderLevelTotals']);
  if (normalizedSource.contentHash !== sourceSnapshot.contentHash ||
      (sourceSnapshot.entries as Array<Record<string, unknown>>).some((entry, index) => {
        const expected = normalizedSource.entries[index];
        return !expected || entry.componentSetHash !== expected.componentSetHash ||
          entry.amountPaise !== expected.amountPaise || entry.orderItemId !== expected.orderItemId ||
          entry.unitIndex !== expected.unitIndex || entry.sourceSnapshotHash !== expected.sourceSnapshotHash;
      })) throw new Error('EXISTING_ORDER_ALLOCATION_REQUIRES_RECONCILIATION');

  const entries = manifest.entries as Array<Record<string, unknown>>;
  const childSet = buildChildSet(entries.map((entry, childOrdinal) => {
    if (entry.childOrdinal !== childOrdinal || typeof entry.orderItemId !== 'string' ||
        !Number.isSafeInteger(entry.unitIndex) || typeof entry.allocationId !== 'string' ||
        typeof entry.componentSetHash !== 'string' || typeof entry.guardId !== 'string' ||
        typeof entry.generationId !== 'string' || typeof entry.reservationId !== 'string' ||
        !Number.isSafeInteger(entry.amountPaise) || entry.currency !== 'INR' ||
        entry.allocationId !== allocationBundleId(scopeKey, input.casaioOrderId, String(operation.operationId),
          entry.orderItemId, entry.unitIndex as number) ||
        entry.guardId !== unitGuardId(input.casaioOrderId, entry.orderItemId, entry.unitIndex as number) ||
        entry.reservationId !== childReservationId(String(operation.operationId), childOrdinal)) {
      throw new Error('EXISTING_CHILD_SET_REQUIRES_RECONCILIATION');
    }
    return {
      orderItemId: entry.orderItemId,
      unitIndex: entry.unitIndex as number,
      allocationId: entry.allocationId,
      componentSetHash: entry.componentSetHash,
      guardId: entry.guardId,
      generationId: entry.generationId,
      reservationId: entry.reservationId,
      amountPaise: entry.amountPaise as number,
      currency: 'INR' as const,
    };
  }));
  if (childSet.childReservationCount !== operation.childReservationCount ||
      childSet.childReservationSetHash !== operation.childReservationSetHash ||
      childSet.amountPaise !== operation.authorizedAmountPaise ||
      childSet.ordered.some((child, index) => child.orderItemId !== entries[index].orderItemId ||
        child.unitIndex !== entries[index].unitIndex || child.childOrdinal !== entries[index].childOrdinal)) {
    throw new Error('EXISTING_CHILD_SET_DIGEST_REQUIRES_RECONCILIATION');
  }

  const allocationRefs = entries.map((entry) => ref(db, 'refundAllocations', String(entry.allocationId)));
  const reservationRefs = entries.map((entry) => ref(db, 'refundReservations', String(entry.reservationId)));
  const baseRefs = [...allocationRefs, ...reservationRefs];
  const baseSnaps = await Promise.all(baseRefs.map((document) => read(tx, document, metrics)));
  const unitRefs = entries.flatMap((entry) => [
    ref(db, 'refundUnitClaimGenerations', String(entry.generationId)),
    ref(db, 'refundUnitClaimLifecycles', String(entry.generationId)),
    ref(db, 'refundUnitGuards', String(entry.guardId)),
  ]);
  const unitSnaps = await Promise.all(unitRefs.map((document) => read(tx, document, metrics)));
  let remaining = 0;
  entries.forEach((entry, index) => {
    const allocation = baseSnaps[index].data();
    const reservation = baseSnaps[entries.length + index].data();
    const [generationSnap, lifecycleSnap, guardSnap] = unitSnaps.slice(index * 3, index * 3 + 3);
    const generation = generationSnap.data();
    const lifecycle = lifecycleSnap.data();
    const guard = guardSnap.data();
    if (!baseSnaps[index].exists || !baseSnaps[entries.length + index].exists ||
        !generationSnap.exists || !lifecycleSnap.exists || !guardSnap.exists || !allocation || !reservation || !generation || !lifecycle || !guard ||
        allocation.schemaVersion !== 2 || allocation.operationId !== operation.operationId ||
        allocation.paymentScopeKey !== scopeKey || allocation.paymentId !== input.scope.paymentId ||
        allocation.casaioOrderId !== input.casaioOrderId || allocation.orderItemId !== entry.orderItemId ||
        allocation.unitIndex !== entry.unitIndex || allocation.componentSetHash !== entry.componentSetHash ||
        validateComponents(allocation.components as AllocationBundleInput['components']) !== entry.amountPaise ||
        sha256Canonical(['casaio-unit-components-v1', componentIdentityTuples(allocation.components as AllocationBundleInput['components'])]) !== entry.componentSetHash ||
        reservation.reservationId !== entry.reservationId || reservation.operationId !== operation.operationId ||
        reservation.paymentScopeKey !== scopeKey || reservation.paymentId !== input.scope.paymentId ||
        reservation.orderItemId !== entry.orderItemId || reservation.unitIndex !== entry.unitIndex ||
        reservation.generationId !== entry.generationId || reservation.allocationId !== entry.allocationId ||
        reservation.amountPaise !== entry.amountPaise || !Number.isSafeInteger(reservation.remainingExposurePaise) ||
        (reservation.remainingExposurePaise as number) < 0 || (reservation.remainingExposurePaise as number) > (entry.amountPaise as number) ||
        generation.generationId !== entry.generationId || generation.guardId !== entry.guardId ||
        generation.paymentScopeKey !== scopeKey || generation.paymentId !== input.scope.paymentId ||
        generation.operationId !== operation.operationId || generation.reservationId !== entry.reservationId ||
        generation.allocationId !== entry.allocationId || generation.orderItemId !== entry.orderItemId ||
        generation.unitIndex !== entry.unitIndex ||
        generation.generationId !== unitGenerationId(String(entry.guardId), Number(generation.generation)) ||
        guard.guardId !== entry.guardId || guard.casaioOrderId !== input.casaioOrderId ||
        guard.orderItemId !== entry.orderItemId || guard.unitIndex !== entry.unitIndex ||
        guard.paymentScopeKey !== scopeKey || lifecycle.generationId !== entry.generationId ||
        lifecycle.operationId !== operation.operationId) {
      throw new Error('EXISTING_CHILD_DOCUMENT_REQUIRES_RECONCILIATION');
    }
    const isCurrent = guard.currentGenerationId === entry.generationId &&
      guard.currentOperationId === operation.operationId && guard.currentReservationId === entry.reservationId;
    const isReleased = operation.state === 'released' && reservation.state === 'released' &&
      reservation.remainingExposurePaise === 0 && lifecycle.state === 'released';
    if ((!isCurrent && !isReleased) ||
        (['reserved', 'submission_unknown', 'reconciliation_required'].includes(String(operation.state)) &&
          reservation.state === 'reserved' && guard.activeGenerationId !== entry.generationId) ||
        (operation.state === 'processed' && reservation.state !== 'consumed' && reservation.state !== 'reconciliation_required') ||
        (operation.state === 'released' && !isReleased)) {
      throw new Error('EXISTING_CHILD_LIFECYCLE_REQUIRES_RECONCILIATION');
    }
    remaining += reservation.remainingExposurePaise as number;
  });
  if (!Number.isSafeInteger(remaining) || !Number.isSafeInteger(account.reservedAmountPaise) ||
      (account.reservedAmountPaise as number) < remaining || account.schemaVersion !== 1 ||
      account.paymentScopeKey !== scopeKey || account.paymentId !== input.scope.paymentId ||
      account.casaioOrderId !== input.casaioOrderId || account.currency !== 'INR' ||
      !Number.isSafeInteger(account.capturedAmountPaise) || (account.capturedAmountPaise as number) < 1 ||
      !Number.isSafeInteger(account.processedAmountPaise) || (account.processedAmountPaise as number) < 0 ||
      !Number.isSafeInteger(account.version) || (account.version as number) < 1) {
    throw new Error('EXISTING_OPERATION_ACCOUNT_HOLD_REQUIRES_RECONCILIATION');
  }
}

export async function reserveFakeChildSet(input: FakeReserveInput, db: LedgerDb) {
  assertRefundLedgerEmulatorDb(db);
  input = {
    ...input,
    scope: Object.freeze({ ...input.scope }),
    actor: Object.freeze({ ...input.actor, capabilities: [...input.actor.capabilities] }),
    units: [...input.units],
    orderUnits: [...input.orderUnits],
    orderLevelTotals: { ...input.orderLevelTotals },
  };
  const scopeKey = ensureFakePaymentScope(input.scope);
  ensureTestActor(input.actor, 'ledger:test-reserve');
  if (typeof input.casaioOrderId !== 'string' || !input.casaioOrderId.trim()) throw new Error('INVALID_ORDER_ID');
  if (!Array.isArray(input.units) || input.units.length < 1 || input.units.length > MAX_FOUNDATION_CHILDREN) {
    throw new Error('CHILD_SET_OUTSIDE_FOUNDATION_BOUND');
  }
  if (!['cancellation_full', 'return_partial'].includes(input.operationType || 'return_partial')) {
    throw new Error('INVALID_REFUND_OPERATION_TYPE');
  }
  if (input.testOnlyFailAfterQueuedWrites !== undefined &&
      (!Number.isSafeInteger(input.testOnlyFailAfterQueuedWrites) || input.testOnlyFailAfterQueuedWrites < 1)) {
    throw new Error('INVALID_TEST_FAILURE_INJECTION');
  }
  const operationId = operationPathId(scopeKey, input.casaioOrderId, input.idempotencyIdentity);
  const operationType = input.operationType || 'return_partial';
  const manifestId = sha256Canonical(['casaio-refund-allocation-manifest-v1', operationId]);
  const orderSnapshot = orderAllocationSnapshot(input.casaioOrderId, input.orderUnits, input.orderLevelTotals);
  const normalizedUnits = [...input.units].map(normalizeUnit)
    .sort((a, b) => a.orderItemId.localeCompare(b.orderItemId) || a.unitIndex - b.unitIndex);
  const unitKeys = new Set(normalizedUnits.map((unit) => `${unit.orderItemId}\0${unit.unitIndex}`));
  if (unitKeys.size !== normalizedUnits.length) throw new Error('DUPLICATE_PHYSICAL_UNIT');
  const sourceUnits = new Map(orderSnapshot.entries.map((unit) => [`${unit.orderItemId}\0${unit.unitIndex}`, unit]));
  for (const unit of normalizedUnits) {
    const source = sourceUnits.get(`${unit.orderItemId}\0${unit.unitIndex}`);
    if (!source || source.sourceSnapshotHash !== unit.sourceSnapshotHash ||
        source.componentSetHash !== unit.componentSetHash || source.amountPaise !== unit.amountPaise) {
      throw new Error('SELECTED_UNIT_NOT_IN_IMMUTABLE_ORDER_ALLOCATION');
    }
  }
  if (operationType === 'cancellation_full') {
    const selectedKeys = normalizedUnits.map((unit) => `${unit.orderItemId}\0${unit.unitIndex}`);
    const allKeys = orderSnapshot.entries.map((unit) => `${unit.orderItemId}\0${unit.unitIndex}`);
    if (selectedKeys.length !== allKeys.length || selectedKeys.some((key, index) => key !== allKeys[index])) {
      throw new Error('FULL_CANCELLATION_MUST_CLAIM_COMPLETE_ORDER_UNIT_SET');
    }
  }
  const inputDigest = sha256Canonical([
    'casaio-refund-operation-input-v1',
    operationType,
    orderSnapshot.contentHash,
    normalizedUnits.map((unit) => [
      unit.orderItemId,
      unit.unitIndex,
      unit.amountPaise,
      unit.sourceSnapshotHash,
      componentIdentityTuples(unit.components),
    ]),
  ]);

  const operationRef = ref(db, 'refundOperations', operationId);
  const manifestRef = ref(db, 'refundAllocationManifests', manifestId);
  const orderSnapshotRef = ref(db, 'refundOrderAllocationManifests', orderSnapshot.manifestId);
  const cancellationGuardId = orderCancellationGuardId(input.casaioOrderId);
  const cancellationGuardRef = ref(db, 'refundOrderCancellationGuards', cancellationGuardId);
  const captureRef = ref(db, 'capturedPayments', scopeKey);
  const accountRef = ref(db, 'refundAccounts', scopeKey);
  const unitDescriptors = normalizedUnits.map((unit) => {
    const guardId = unitGuardId(input.casaioOrderId, unit.orderItemId, unit.unitIndex);
    const allocationId = allocationBundleId(scopeKey, input.casaioOrderId, operationId, unit.orderItemId, unit.unitIndex);
    const componentTuples = componentIdentityTuples(unit.components);
    const componentSetHash = sha256Canonical(['casaio-unit-components-v1', componentTuples]);
    return { ...unit, guardId, allocationId, componentSetHash, guardRef: ref(db, 'refundUnitGuards', guardId) };
  });
  let transactionAttempts = 0;
  const metrics: MutableLedgerMetrics = {
    reads: 0, writes: 0, transactionAttempts, writePayloadBytesEstimate: 0,
    testOnlyFailAfterQueuedWrites: input.testOnlyFailAfterQueuedWrites,
  };
  const result = await db.runTransaction(async (tx) => {
    transactionAttempts++;
    metrics.transactionAttempts = transactionAttempts;
    const [captureSnap, accountSnap, operationSnap, manifestSnap, orderSnapshotSnap, cancellationGuardSnap, ...guardSnaps] = await Promise.all([
      read(tx, captureRef, metrics), read(tx, accountRef, metrics), read(tx, operationRef, metrics),
      read(tx, manifestRef, metrics), read(tx, orderSnapshotRef, metrics), read(tx, cancellationGuardRef, metrics),
      ...unitDescriptors.map((unit) => read(tx, unit.guardRef, metrics)),
    ]);
    await runTestOnlyReadBarrier(input.actor, input.testOnlyAfterTransactionReads, transactionAttempts);
    const transactionOrderSnapshot = orderAllocationSnapshot(input.casaioOrderId, input.orderUnits, input.orderLevelTotals);
    const transactionUnits = normalizedUnits.map(normalizeUnit);
    const transactionDigest = sha256Canonical([
      'casaio-refund-operation-input-v1', operationType, transactionOrderSnapshot.contentHash,
      transactionUnits.map((unit) => [unit.orderItemId, unit.unitIndex, unit.amountPaise,
        unit.sourceSnapshotHash, componentIdentityTuples(unit.components)]),
    ]);
    if (transactionOrderSnapshot.contentHash !== orderSnapshot.contentHash ||
        transactionDigest !== inputDigest || manifestId !== sha256Canonical(['casaio-refund-allocation-manifest-v1', operationId])) {
      throw new Error('TRANSACTION_INPUT_DIGEST_REVALIDATION_FAILED');
    }
    if (operationSnap.exists) {
      const prior = operationSnap.data();
      if (prior?.operationId !== operationId || prior?.inputDigest !== inputDigest || prior?.paymentScopeKey !== scopeKey ||
          prior?.casaioOrderId !== input.casaioOrderId || prior?.operationType !== operationType ||
          prior?.reservationMode !== 'child_set' || prior?.currency !== 'INR' ||
          prior?.childReservationSetHash === undefined || !Number.isSafeInteger(prior?.authorizedAmountPaise)) {
        throw new Error('IDEMPOTENCY_IDENTITY_CONFLICT');
      }
      if (!accountSnap.exists || !manifestSnap.exists || !orderSnapshotSnap.exists ||
          manifestSnap.data()?.childReservationSetHash !== prior.childReservationSetHash ||
          manifestSnap.data()?.orderAllocationManifestHash !== orderSnapshot.contentHash ||
          orderSnapshotSnap.data()?.contentHash !== orderSnapshot.contentHash) {
        throw new Error('EXISTING_OPERATION_REQUIRES_RECONCILIATION');
      }
      await verifyExistingOperationChildSet(
        tx, db, metrics, input, scopeKey, prior, manifestSnap.data()!, accountSnap.data()!, orderSnapshotSnap.data()!,
      );
      if (operationType === 'cancellation_full' &&
          (!cancellationGuardSnap.exists ||
           (cancellationGuardSnap.data()?.activeFullCancellationOperationId !== operationId &&
            !(cancellationGuardSnap.data()?.state === 'released' &&
              cancellationGuardSnap.data()?.activeFullCancellationOperationId === null)) ||
           cancellationGuardSnap.data()?.state === 'reconciliation_required')) {
        throw new Error('EXISTING_CANCELLATION_OPERATION_REQUIRES_RECONCILIATION');
      }
      return { kind: 'duplicate_operation' as const, operationId, amountPaise: prior.authorizedAmountPaise as number };
    }
    if (manifestSnap.exists) throw new Error('ORPHANED_MANIFEST_CONFLICT');
    if (orderSnapshotSnap.exists) {
      const priorSnapshot = orderSnapshotSnap.data();
      if (priorSnapshot?.schemaVersion !== 1 || priorSnapshot?.manifestKind !== 'order_unit_allocation_source_v1' ||
          priorSnapshot?.manifestId !== orderSnapshot.manifestId || priorSnapshot?.orderId !== input.casaioOrderId ||
          priorSnapshot?.currency !== 'INR' ||
          priorSnapshot?.contentHash !== orderSnapshot.contentHash || priorSnapshot?.unitEntryCount !== orderSnapshot.unitEntryCount) {
        throw new Error('IMMUTABLE_ORDER_ALLOCATION_MANIFEST_CONFLICT');
      }
    }
    if (cancellationGuardSnap.exists) {
      const cancellationGuard = cancellationGuardSnap.data();
      if (cancellationGuard?.schemaVersion !== 1 || cancellationGuard?.guardId !== cancellationGuardId ||
          cancellationGuard?.orderId !== input.casaioOrderId || cancellationGuard?.paymentScopeKey !== scopeKey ||
          !['open', 'partial_active', 'partial_processed', 'cancellation_active', 'cancellation_processed',
            'released', 'reconciliation_required'].includes(cancellationGuard?.state) ||
          !Number.isSafeInteger(cancellationGuard?.activePartialClaimCount) || cancellationGuard.activePartialClaimCount < 0 ||
          cancellationGuard.activePartialClaimCount > MAX_FOUNDATION_CHILDREN ||
          typeof cancellationGuard?.hasProcessedPartialClaim !== 'boolean' ||
          !Number.isSafeInteger(cancellationGuard?.version) || cancellationGuard.version < 1 ||
          typeof cancellationGuard?.lastTransitionEventId !== 'string' || !cancellationGuard.lastTransitionEventId ||
          (cancellationGuard?.activeFullCancellationOperationId !== null &&
            typeof cancellationGuard?.activeFullCancellationOperationId !== 'string')) {
        throw new Error('ORDER_CANCELLATION_GUARD_IDENTITY_MISMATCH');
      }
      if (operationType === 'return_partial' &&
          ['cancellation_active', 'cancellation_processed', 'reconciliation_required'].includes(cancellationGuard.state)) {
        throw new Error('FULL_CANCELLATION_EXCLUDES_PARTIAL_RETURN');
      }
      if (operationType === 'return_partial' && cancellationGuard.activeFullCancellationOperationId !== null) {
        throw new Error('FULL_CANCELLATION_EXCLUDES_PARTIAL_RETURN');
      }
      if (operationType === 'cancellation_full' &&
          (cancellationGuard.activePartialClaimCount !== 0 || cancellationGuard.hasProcessedPartialClaim ||
           cancellationGuard.activeFullCancellationOperationId !== null ||
           ['cancellation_processed', 'reconciliation_required'].includes(cancellationGuard.state))) {
        throw new Error('ORDER_ALREADY_HAS_REFUND_CLAIM');
      }
    }
    const capture = captureSnap.data();
    const account = accountSnap.data();
    if (!captureSnap.exists || !accountSnap.exists || capture?.provider !== 'fake_test' ||
        capture?.providerStatus !== 'captured' || capture?.paymentScopeKey !== scopeKey ||
        capture?.paymentId !== input.scope.paymentId || capture?.casaioOrderId !== input.casaioOrderId ||
        capture?.currency !== 'INR' || account?.provider !== 'fake_test' || account?.environment !== 'test' ||
        account?.merchantAccountNamespace !== input.scope.merchantAccountNamespace || account?.paymentId !== input.scope.paymentId ||
        account?.paymentScopeKey !== scopeKey || account?.casaioOrderId !== input.casaioOrderId ||
        account?.currency !== 'INR' || account?.refundSubmissionsBlocked !== true) {
      throw new Error('CAPTURE_OR_ACCOUNT_NOT_VERIFIED');
    }
    for (const [value, field] of [[capture?.amountPaise, 'CAPTURE_AMOUNT'],
      [account?.capturedAmountPaise, 'ACCOUNT_CAPTURED_AMOUNT'],
      [account?.reservedAmountPaise, 'ACCOUNT_RESERVED_AMOUNT'],
      [account?.processedAmountPaise, 'ACCOUNT_PROCESSED_AMOUNT'],
      [account?.overRefundPaise, 'ACCOUNT_OVER_REFUND']] as const) {
      assertSafePaise(value, field.includes('RESERVED') || field.includes('PROCESSED') || field.includes('OVER_REFUND'));
    }
    if (!Number.isSafeInteger(account.version) || account.version < 1 ||
        account.capturedAmountPaise !== capture.amountPaise || account.overRefundPaise !== 0) {
      throw new Error('REFUND_ACCOUNT_IDENTITY_OR_VERSION_INVALID');
    }
    if (account.reservedAmountPaise + account.processedAmountPaise > account.capturedAmountPaise) {
      throw new Error('REFUND_ACCOUNT_BALANCE_INVARIANT_BROKEN');
    }
    if (account.reconciliationRequired === true || account.invariantStatus !== 'healthy') throw new Error('ACCOUNT_RECONCILIATION_BLOCKED');

    const totalAmount = normalizedUnits.reduce((sum, unit) => sum + unit.amountPaise, 0);
    assertSafePaise(totalAmount);
    if (!Number.isSafeInteger(totalAmount) || account.reservedAmountPaise + account.processedAmountPaise + totalAmount > account.capturedAmountPaise) {
      throw new Error('INSUFFICIENT_CAPTURED_BALANCE');
    }

    const descriptorsWithPrior = unitDescriptors.map((descriptor, index) => ({
      ...descriptor,
      guard: guardSnaps[index].data(),
      guardExists: guardSnaps[index].exists,
    }));
    for (const descriptor of descriptorsWithPrior) {
      if (descriptor.guardExists && (descriptor.guard?.guardId !== descriptor.guardId ||
          descriptor.guard?.casaioOrderId !== input.casaioOrderId ||
          descriptor.guard?.orderItemId !== descriptor.orderItemId || descriptor.guard?.unitIndex !== descriptor.unitIndex ||
          descriptor.guard?.paymentScopeKey !== scopeKey)) {
        throw new Error('UNIT_GUARD_IDENTITY_MISMATCH');
      }
    }
    const priorRefs = descriptorsWithPrior.flatMap((descriptor) => {
      const previousGenerationId = descriptor.guard?.currentGenerationId;
      const previousOperationId = descriptor.guard?.currentOperationId;
      if (!previousGenerationId || !previousOperationId) return [];
      return [
        ref(db, 'refundUnitClaimGenerations', previousGenerationId),
        ref(db, 'refundUnitClaimLifecycles', previousGenerationId),
        ref(db, 'refundReservations', String(descriptor.guard?.currentReservationId || '')),
        ref(db, 'refundOperations', previousOperationId),
        ref(db, 'refundAttempts', sha256Canonical(['casaio-refund-attempt-v1', previousOperationId])),
      ];
    });
    const priorSnaps = await Promise.all(priorRefs.map((document) => read(tx, document, metrics)));
    const priorByPath = new Map(priorRefs.map((document, index) => [document.path, priorSnaps[index]]));

    const writeDescriptors = descriptorsWithPrior.map((descriptor) => {
      if (descriptor.guard?.activeGenerationId) throw new Error('PHYSICAL_UNIT_ALREADY_CLAIMED');
      const counter = descriptor.guard?.generationCounter || 0;
      if (!Number.isSafeInteger(counter) || counter < 0) throw new Error('INVALID_UNIT_GENERATION_COUNTER');
      if (descriptor.guard?.currentGenerationId) {
        const generation = priorByPath.get(`refundUnitClaimGenerations/${descriptor.guard.currentGenerationId}`)?.data();
        const lifecycle = priorByPath.get(`refundUnitClaimLifecycles/${descriptor.guard.currentGenerationId}`)?.data();
        const reservation = priorByPath.get(`refundReservations/${descriptor.guard.currentReservationId}`)?.data();
        const priorOperation = priorByPath.get(`refundOperations/${descriptor.guard.currentOperationId}`)?.data();
        const attemptId = sha256Canonical(['casaio-refund-attempt-v1', descriptor.guard.currentOperationId]);
        const priorAttemptExists = priorByPath.get(`refundAttempts/${attemptId}`)?.exists;
        if (!generation || !lifecycle || !reservation || !priorOperation || priorAttemptExists ||
            lifecycle.state !== 'released' || reservation.state !== 'released' || reservation.remainingExposurePaise !== 0 ||
            priorOperation.state !== 'released' || priorOperation.submissionStartedAt ||
            generation.paymentScopeKey !== scopeKey || generation.orderItemId !== descriptor.orderItemId ||
            generation.unitIndex !== descriptor.unitIndex || generation.guardId !== descriptor.guardId ||
            generation.generation !== counter || generation.generationId !== unitGenerationId(descriptor.guardId, counter) ||
            generation.reservationId !== descriptor.guard?.currentReservationId ||
            generation.operationId !== descriptor.guard?.currentOperationId) {
          throw new Error('PRIOR_GENERATION_NOT_SAFELY_RELEASED');
        }
      }
      const generation = counter + 1;
      const generationId = unitGenerationId(descriptor.guardId, generation);
      const childOrdinal = normalizedUnits.findIndex((unit) => unit.orderItemId === descriptor.orderItemId && unit.unitIndex === descriptor.unitIndex);
      const stableReservationId = sha256Canonical(['casaio-refund-child-reservation-v1', operationId, childOrdinal]);
      const bundle: AllocationBundle = {
        schemaVersion: 2,
        allocationId: descriptor.allocationId,
        allocationKind: 'physical_unit_bundle_v1',
        paymentScopeKey: scopeKey,
        paymentId: input.scope.paymentId,
        casaioOrderId: input.casaioOrderId,
        operationId,
        orderItemId: descriptor.orderItemId,
        unitIndex: descriptor.unitIndex,
        components: descriptor.components,
        sourceSnapshotHash: descriptor.sourceSnapshotHash,
        currency: 'INR',
        componentSetHash: descriptor.componentSetHash,
        authorizedUnitRefundPaise: descriptor.amountPaise,
        allocationStatus: 'ready',
        createdAt: new Date().toISOString(),
      };
      return {
        ...descriptor,
        childOrdinal,
        generation,
        generationId,
        reservationId: stableReservationId,
        bundle,
        generationRef: ref(db, 'refundUnitClaimGenerations', generationId),
        lifecycleRef: ref(db, 'refundUnitClaimLifecycles', generationId),
        reservationRef: ref(db, 'refundReservations', stableReservationId),
        allocationRef: ref(db, 'refundAllocations', descriptor.allocationId),
      };
    });
    const destinationRefs = writeDescriptors.flatMap((unit) => [unit.generationRef, unit.lifecycleRef, unit.reservationRef, unit.allocationRef]);
    const destinationSnaps = await Promise.all(destinationRefs.map((document) => read(tx, document, metrics)));
    if (destinationSnaps.some((snapshot) => snapshot.exists)) throw new Error('LEDGER_DESTINATION_ALREADY_EXISTS');

    const children = writeDescriptors.map((unit) => ({
      childOrdinal: unit.childOrdinal,
      orderItemId: unit.orderItemId,
      unitIndex: unit.unitIndex,
      allocationId: unit.allocationId,
      componentSetHash: unit.componentSetHash,
      guardId: unit.guardId,
      generationId: unit.generationId,
      reservationId: unit.reservationId,
      amountPaise: unit.amountPaise,
      currency: 'INR' as const,
    }));
    const childSet = buildChildSet(children.map((child) => ({
      orderItemId: child.orderItemId,
      unitIndex: child.unitIndex,
      allocationId: child.allocationId,
      componentSetHash: child.componentSetHash,
      guardId: child.guardId,
      generationId: child.generationId,
      reservationId: child.reservationId,
      amountPaise: child.amountPaise,
      currency: child.currency,
    })));
    if (childSet.amountPaise !== totalAmount) throw new Error('CHILD_SET_TOTAL_MISMATCH');
    const now = childTimestamp();
    const createdAt = new Date().toISOString();
    const operation = {
      schemaVersion: 1,
      operationId,
      operationType,
      idempotencyIdentity: input.idempotencyIdentity,
      inputDigest,
      paymentScopeKey: scopeKey,
      paymentId: input.scope.paymentId,
      provider: 'fake_test',
      merchantAccountNamespace: input.scope.merchantAccountNamespace,
      environment: 'test',
      casaioOrderId: input.casaioOrderId,
      actorId: input.actor.actorId,
      actorRole: input.actor.role,
      authorizedAmountPaise: totalAmount,
      currency: 'INR',
      allocationManifestKind: 'unit_allocation_v1',
      allocationManifestId: manifestId,
      orderAllocationManifestId: orderSnapshot.manifestId,
      orderAllocationManifestHash: orderSnapshot.contentHash,
      reservationMode: 'child_set',
      childReservationCount: childSet.childReservationCount,
      childReservationSetHash: childSet.childReservationSetHash,
      state: 'reserved',
      providerOutcome: 'not_submitted',
      reconciliationState: 'clear',
      generationRefs: writeDescriptors.map((unit) => unit.generationId),
      ...(operationType === 'cancellation_full' ? { cancellationGuardId } : {}),
      createdAt,
      updatedAt: now,
    };
    const manifest = {
      schemaVersion: 1,
      manifestKind: 'unit_allocation_v1',
      manifestId,
      operationId,
      paymentScopeKey: scopeKey,
      casaioOrderId: input.casaioOrderId,
      unitEntryCount: writeDescriptors.length,
      orderAllocationManifestId: orderSnapshot.manifestId,
      orderAllocationManifestHash: orderSnapshot.contentHash,
      reservationMode: 'child_set',
      childReservationCount: childSet.childReservationCount,
      childReservationSetHash: childSet.childReservationSetHash,
      amountPaise: totalAmount,
      currency: 'INR',
      inputDigest,
      entries: writeDescriptors.map((unit) => ({
        childOrdinal: unit.childOrdinal,
        orderItemId: unit.orderItemId,
        unitIndex: unit.unitIndex,
        allocationId: unit.allocationId,
        componentSetHash: unit.componentSetHash,
        sourceSnapshotHash: unit.sourceSnapshotHash,
        amountPaise: unit.amountPaise,
        currency: 'INR',
        guardId: unit.guardId,
        generationId: unit.generationId,
        reservationId: unit.reservationId,
      })),
      createdAt,
    };

    if (!orderSnapshotSnap.exists) {
      create(tx, orderSnapshotRef, { ...orderSnapshot, createdAt }, metrics);
    }
    for (const unit of writeDescriptors) {
      create(tx, unit.allocationRef, unit.bundle as unknown as Record<string, unknown>, metrics);
      create(tx, unit.generationRef, {
        schemaVersion: 1,
        generationId: unit.generationId,
        generation: unit.generation,
        guardId: unit.guardId,
        paymentScopeKey: scopeKey,
        paymentId: input.scope.paymentId,
        casaioOrderId: input.casaioOrderId,
        operationId,
        allocationId: unit.allocationId,
        reservationId: unit.reservationId,
        orderItemId: unit.orderItemId,
        unitIndex: unit.unitIndex,
        createdAt,
      }, metrics);
      create(tx, unit.lifecycleRef, {
        schemaVersion: 1,
        generationId: unit.generationId,
        operationId,
        state: 'reserved',
        version: 1,
        lastTransitionEventId: sha256Canonical(['casaio-refund-unit-event-v1', operationId, unit.childOrdinal, 'reserved']),
        updatedAt: now,
      }, metrics);
      create(tx, unit.reservationRef, {
        schemaVersion: 1,
        reservationId: unit.reservationId,
        operationId,
        childOrdinal: unit.childOrdinal,
        paymentScopeKey: scopeKey,
        paymentId: input.scope.paymentId,
        casaioOrderId: input.casaioOrderId,
        orderItemId: unit.orderItemId,
        unitIndex: unit.unitIndex,
        guardId: unit.guardId,
        generationId: unit.generationId,
        allocationId: unit.allocationId,
        reservationKind: 'unit_child',
        amountPaise: unit.amountPaise,
        remainingExposurePaise: unit.amountPaise,
        currency: 'INR',
        state: 'reserved',
        version: 1,
        createdAt,
        updatedAt: now,
      }, metrics);
      const guardUpdate = {
        schemaVersion: 1,
        guardId: unit.guardId,
        paymentScopeKey: scopeKey,
        casaioOrderId: input.casaioOrderId,
        orderItemId: unit.orderItemId,
        unitIndex: unit.unitIndex,
        generationCounter: unit.generation,
        currentGenerationId: unit.generationId,
        activeGenerationId: unit.generationId,
        currentOperationId: operationId,
        currentReservationId: unit.reservationId,
        updatedAt: now,
      };
      if (unit.guardExists) update(tx, unit.guardRef, guardUpdate, metrics);
      else create(tx, unit.guardRef, guardUpdate, metrics);
      create(tx, ref(db, 'refundFinancialEvents', sha256Canonical(['casaio-refund-reserve-event-v1', operationId, unit.childOrdinal])), {
        schemaVersion: 1,
        eventId: sha256Canonical(['casaio-refund-reserve-event-v1', operationId, unit.childOrdinal]),
        eventType: 'unit_reservation_created',
        paymentScopeKey: scopeKey,
        operationId,
        reservationId: unit.reservationId,
        generationId: unit.generationId,
        amountPaise: unit.amountPaise,
        currency: 'INR',
        actorId: input.actor.actorId,
        source: 'fake_test_fixture',
        createdAt: now,
      }, metrics);
    }
    create(tx, manifestRef, manifest, metrics);
    create(tx, operationRef, operation, metrics);
    create(tx, ref(db, 'refundFinancialEvents', sha256Canonical(['casaio-refund-operation-created-v1', operationId])), {
      schemaVersion: 1,
      eventId: sha256Canonical(['casaio-refund-operation-created-v1', operationId]),
      eventType: 'refund_operation_reserved',
      paymentScopeKey: scopeKey,
      operationId,
      amountPaise: totalAmount,
      currency: 'INR',
      source: 'fake_test_fixture',
      createdAt: now,
    }, metrics);
    const oldOrderGuard = cancellationGuardSnap.data();
    const activePartialClaimCount = Number(oldOrderGuard?.activePartialClaimCount || 0) +
      (operationType === 'return_partial' ? 1 : 0);
    const nextOrderState = operationType === 'cancellation_full' ? 'cancellation_active' : 'partial_active';
    const nextOrderGuard = {
      schemaVersion: 1,
      guardId: cancellationGuardId,
      orderId: input.casaioOrderId,
      paymentScopeKey: scopeKey,
      state: nextOrderState,
      activePartialClaimCount,
      hasProcessedPartialClaim: oldOrderGuard?.hasProcessedPartialClaim === true,
      activeFullCancellationOperationId: operationType === 'cancellation_full' ? operationId : null,
      version: Number(oldOrderGuard?.version || 0) + 1,
      lastTransitionEventId: sha256Canonical(['casaio-refund-order-claim-v1', operationId, nextOrderState]),
      updatedAt: now,
    };
    if (cancellationGuardSnap.exists) update(tx, cancellationGuardRef, nextOrderGuard, metrics);
    else create(tx, cancellationGuardRef, nextOrderGuard, metrics);
    update(tx, accountRef, {
      reservedAmountPaise: account.reservedAmountPaise + totalAmount,
      version: account.version + 1,
      updatedAt: now,
    }, metrics);
    return { kind: 'reserved' as const, operationId, amountPaise: totalAmount, childReservationCount: childSet.childReservationCount };
  });
  return { ...result, metrics };
}

export async function applyFakeProviderOutcome(input: FakeProviderOutcome, db: LedgerDb) {
  assertRefundLedgerEmulatorDb(db);
  input = {
    ...input,
    scope: Object.freeze({ ...input.scope }),
    actor: Object.freeze({ ...input.actor, capabilities: [...input.actor.capabilities] }),
  };
  fakeActorForEvent(input.actor, input.scope);
  const scopeKey = paymentScopeKey(input.scope);
  if (!input.eventId.startsWith('fake_evt_') ||
      (input.refundId && !input.refundId.startsWith('fake_rfnd_'))) throw new Error('INVALID_FAKE_PROVIDER_EVENT_ID');
  if (input.outcome === 'processed' || input.outcome === 'failed' || input.outcome === 'pending') {
    if (!input.refundId) throw new Error('FAKE_REFUND_ID_REQUIRED');
  }
  if (input.amountPaise !== undefined) assertSafePaise(input.amountPaise);
  if (input.currency !== undefined && input.currency !== 'INR') throw new Error('UNSUPPORTED_CURRENCY');
  if (input.testOnlyFailAfterQueuedWrites !== undefined &&
      (!Number.isSafeInteger(input.testOnlyFailAfterQueuedWrites) || input.testOnlyFailAfterQueuedWrites < 1)) {
    throw new Error('INVALID_TEST_FAILURE_INJECTION');
  }

  const operationRef = ref(db, 'refundOperations', input.operationId);
  const captureRef = ref(db, 'capturedPayments', scopeKey);
  const accountRef = ref(db, 'refundAccounts', scopeKey);
  const cancellationGuardRef = ref(db, 'refundOrderCancellationGuards', orderCancellationGuardId(input.casaioOrderId));
  const eventId = sha256Canonical(['casaio-fake-provider-observation-v1', scopeKey, input.eventId]);
  const eventRef = ref(db, 'refundFinancialEvents', eventId);
  const statusConflictEventId = sha256Canonical(['casaio-provider-status-conflict-v1', eventId]);
  const statusConflictRef = ref(db, 'refundFinancialEvents', statusConflictEventId);
  const providerKey = input.refundId ? providerRefundKey(input.scope, input.refundId) : undefined;
  const providerRefundRef = providerKey ? ref(db, 'providerRefunds', providerKey) : undefined;
  const unallocatedProviderRefundRef = providerKey ? ref(db, 'unallocatedProviderRefunds', providerKey) : undefined;
  const postingEventId = providerKey ? sha256Canonical(['casaio-refund-posting-v1', providerKey]) : undefined;
  const postingRef = postingEventId ? ref(db, 'refundFinancialEvents', postingEventId) : undefined;
  const unallocatedPostingEventId = providerKey ?
    sha256Canonical(['casaio-unallocated-provider-refund-posting-v1', providerKey]) : undefined;
  const unallocatedPostingRef = unallocatedPostingEventId ?
    ref(db, 'refundFinancialEvents', unallocatedPostingEventId) : undefined;
  let transactionAttempts = 0;
  const metrics: MutableLedgerMetrics = {
    reads: 0, writes: 0, transactionAttempts, writePayloadBytesEstimate: 0,
    testOnlyFailAfterQueuedWrites: input.testOnlyFailAfterQueuedWrites,
  };
  const result = await db.runTransaction(async (tx) => {
    transactionAttempts++;
    metrics.transactionAttempts = transactionAttempts;
    const initialRefs = [captureRef, accountRef, operationRef, eventRef, statusConflictRef,
      ...(providerRefundRef ? [providerRefundRef] : []), ...(postingRef ? [postingRef] : []),
      ...(unallocatedProviderRefundRef ? [unallocatedProviderRefundRef] : []),
      ...(unallocatedPostingRef ? [unallocatedPostingRef] : []), cancellationGuardRef];
    const initialSnaps = await Promise.all(initialRefs.map((document) => read(tx, document, metrics)));
    await runTestOnlyReadBarrier(input.actor, input.testOnlyAfterTransactionReads, transactionAttempts);
    const snapshotFor = (document: ReturnType<typeof ref>) =>
      initialSnaps[initialRefs.findIndex((candidate) => candidate.path === document.path)];
    const captureSnap = snapshotFor(captureRef);
    const accountSnap = snapshotFor(accountRef);
    const operationSnap = snapshotFor(operationRef);
    const eventSnap = snapshotFor(eventRef);
    const statusConflictSnap = snapshotFor(statusConflictRef);
    const providerSnap = providerRefundRef ? snapshotFor(providerRefundRef) : undefined;
    const postingSnap = postingRef ? snapshotFor(postingRef) : undefined;
    const unallocatedProviderSnap = unallocatedProviderRefundRef ? snapshotFor(unallocatedProviderRefundRef) : undefined;
    const unallocatedPostingSnap = unallocatedPostingRef ? snapshotFor(unallocatedPostingRef) : undefined;
    const cancellationGuardSnap = snapshotFor(cancellationGuardRef);
    if (!captureSnap.exists || !accountSnap.exists || !operationSnap.exists) throw new Error('LEDGER_TARGET_NOT_FOUND');
    const capture = captureSnap.data()!;
    const account = accountSnap.data()!;
    const operation = operationSnap.data()!;
    if (capture.schemaVersion !== 1 || capture.provider !== 'fake_test' || capture.providerStatus !== 'captured' ||
        capture.environment !== 'test' || capture.merchantAccountNamespace !== input.scope.merchantAccountNamespace ||
        capture.paymentScopeKey !== scopeKey || capture.paymentId !== input.scope.paymentId ||
        capture.casaioOrderId !== input.casaioOrderId || capture.currency !== 'INR' ||
        account.schemaVersion !== 1 || account.provider !== 'fake_test' || account.environment !== 'test' ||
        account.merchantAccountNamespace !== input.scope.merchantAccountNamespace || account.currency !== 'INR' ||
        account.casaioOrderId !== input.casaioOrderId || account.refundSubmissionsBlocked !== true ||
        account.paymentScopeKey !== scopeKey ||
        operation.schemaVersion !== 1 || operation.operationId !== input.operationId || operation.provider !== 'fake_test' ||
        operation.paymentScopeKey !== scopeKey || operation.paymentId !== input.scope.paymentId ||
        operation.casaioOrderId !== input.casaioOrderId || account.paymentId !== input.scope.paymentId) {
      throw new Error('FAKE_PROVIDER_ASSOCIATION_MISMATCH');
    }
    const observationDigest = sha256Canonical([
      'casaio-fake-provider-outcome-v1', input.operationId, input.eventId, input.outcome,
      input.refundId || '', input.amountPaise || 0, input.currency || 'INR',
      input.terminalNoFundsMoved ? 1 : 0, input.completeHistory ? 1 : 0,
    ]);
    if (eventSnap.exists) {
      if (eventSnap.data()?.observationDigest === observationDigest) {
        if (input.outcome !== 'processed') {
          return { kind: 'duplicate_observation' as const, operationId: input.operationId };
        }
        const priorEvent = eventSnap.data();
        const isUnallocatedObservation = priorEvent?.eventType === 'unallocated_provider_refund_observed' ||
          Boolean(unallocatedProviderSnap?.exists || unallocatedPostingSnap?.exists);
        const expectedEventType = isUnallocatedObservation ? 'unallocated_provider_refund_observed' :
          'refund_processed_observed';
        const priorEventMatches = priorEvent?.schemaVersion === 1 && priorEvent.eventId === eventId &&
          priorEvent.eventType === expectedEventType && priorEvent.paymentScopeKey === scopeKey &&
          priorEvent.paymentId === input.scope.paymentId && priorEvent.casaioOrderId === input.casaioOrderId &&
          priorEvent.operationId === input.operationId && priorEvent.providerRefundKey === (providerKey || null) &&
          priorEvent.refundId === (input.refundId || null) && priorEvent.amountPaise === (input.amountPaise ?? null) &&
          priorEvent.currency === (input.currency || 'INR') && priorEvent.status === 'processed';
        const expectedPostingId = providerKey ? sha256Canonical(['casaio-refund-posting-v1', providerKey]) : undefined;
        const expectedUnallocatedPostingId = providerKey ?
          sha256Canonical(['casaio-unallocated-provider-refund-posting-v1', providerKey]) : undefined;
        const mappedPosting = postingSnap?.data();
        const mappedFact = providerSnap?.data();
        const unallocatedPosting = unallocatedPostingSnap?.data();
        const unallocatedFact = unallocatedProviderSnap?.data();
        const mappedEffectMatches = Boolean(providerKey && input.refundId && input.amountPaise !== undefined &&
          postingSnap?.exists && providerSnap?.exists && !unallocatedPostingSnap?.exists && !unallocatedProviderSnap?.exists &&
          mappedPosting?.schemaVersion === 1 && mappedPosting.eventId === expectedPostingId &&
          mappedPosting.eventType === 'refund_processed_posted' && mappedPosting.providerRefundKey === providerKey &&
          mappedPosting.refundId === input.refundId && mappedPosting.paymentScopeKey === scopeKey &&
          mappedPosting.paymentId === input.scope.paymentId && mappedPosting.casaioOrderId === input.casaioOrderId &&
          mappedPosting.operationId === input.operationId && mappedPosting.amountPaise === input.amountPaise &&
          mappedPosting.currency === (input.currency || 'INR') && providerSnap?.id === providerKey &&
          mappedFact?.provider === input.scope.provider &&
          mappedFact?.merchantAccountNamespace === input.scope.merchantAccountNamespace &&
          mappedFact?.environment === input.scope.environment && mappedFact?.paymentScopeKey === scopeKey &&
          mappedFact?.paymentId === input.scope.paymentId && mappedFact?.casaioOrderId === input.casaioOrderId &&
          mappedFact?.refundId === input.refundId && mappedFact?.processedAmountPaise === input.amountPaise &&
          mappedFact?.currency === (input.currency || 'INR') && mappedFact?.postingEventId === expectedPostingId);
        const unallocatedEffectMatches = Boolean(providerKey && input.refundId && input.amountPaise !== undefined &&
          unallocatedPostingSnap?.exists && unallocatedProviderSnap?.exists && !postingSnap?.exists && !providerSnap?.exists &&
          unallocatedPosting?.schemaVersion === 1 && unallocatedPosting.eventId === expectedUnallocatedPostingId &&
          unallocatedPosting.eventType === 'unallocated_provider_refund_posted' &&
          unallocatedPosting.providerRefundKey === providerKey && unallocatedPosting.refundId === input.refundId &&
          unallocatedPosting.paymentScopeKey === scopeKey && unallocatedPosting.paymentId === input.scope.paymentId &&
          unallocatedPosting.casaioOrderId === input.casaioOrderId && unallocatedPosting.amountPaise === input.amountPaise &&
          unallocatedPosting.currency === (input.currency || 'INR') && unallocatedPosting.allocationStatus === 'unallocated' &&
          unallocatedPosting.sourceObservationEventId === eventId &&
          unallocatedFact?.providerRefundKey === providerKey && unallocatedFact?.provider === input.scope.provider &&
          unallocatedFact?.merchantAccountNamespace === input.scope.merchantAccountNamespace &&
          unallocatedFact?.environment === input.scope.environment && unallocatedFact?.paymentScopeKey === scopeKey &&
          unallocatedFact?.paymentId === input.scope.paymentId && unallocatedFact?.casaioOrderId === input.casaioOrderId &&
          unallocatedFact?.refundId === input.refundId && unallocatedFact?.providerStatus === 'processed' &&
          unallocatedFact?.amountPaise === input.amountPaise && unallocatedFact?.currency === (input.currency || 'INR') &&
          unallocatedFact?.allocationStatus === 'unallocated' && unallocatedFact?.sourceEventId === eventId);
        if (priorEventMatches && (mappedEffectMatches !== unallocatedEffectMatches)) {
          return { kind: 'duplicate_observation' as const, operationId: input.operationId };
        }

        const conflictKind = 'DUPLICATE_PROCESSED_EFFECT_EVIDENCE_MISSING_OR_MISMATCHED';
        if (!statusConflictSnap?.exists) create(tx, statusConflictRef, {
          schemaVersion: 1, eventId: statusConflictEventId, eventType: 'provider_posting_evidence_conflict',
          paymentScopeKey: scopeKey, paymentId: input.scope.paymentId, casaioOrderId: input.casaioOrderId,
          operationId: input.operationId, providerRefundKey: providerKey || null, refundId: input.refundId || null,
          conflictingObservationEventId: eventId, conflictKind, source: 'fake_test_fixture', createdAt: childTimestamp(),
        }, metrics);
        update(tx, accountRef, {
          reconciliationRequired: true, refundSubmissionsBlocked: true, invariantStatus: 'evidence_conflict',
          blockReasons: [...new Set([...(account.blockReasons || []), conflictKind])],
          version: account.version + 1, updatedAt: childTimestamp(),
        }, metrics);
        update(tx, operationRef, {
          state: operation.state === 'processed' ? 'processed' : 'reconciliation_required',
          providerOutcome: 'processed', reconciliationState: 'open', updatedAt: childTimestamp(),
        }, metrics);
        if (cancellationGuardSnap.exists) update(tx, cancellationGuardRef, {
          ...cancellationGuardSnap.data(), state: 'reconciliation_required',
          version: Number(cancellationGuardSnap.data()?.version || 0) + 1,
          lastTransitionEventId: statusConflictEventId, updatedAt: childTimestamp(),
        }, metrics);
        return { kind: 'duplicate_processed_effect_conflict' as const, operationId: input.operationId };
      }
      const conflictRef = ref(db, 'refundFinancialEvents', sha256Canonical(['casaio-fake-observation-conflict-v1', scopeKey, input.eventId, observationDigest]));
      const conflictSnap = await read(tx, conflictRef, metrics);
      if (!conflictSnap.exists) {
        create(tx, conflictRef, {
          schemaVersion: 1, eventType: 'provider_observation_conflict', paymentScopeKey: scopeKey,
          operationId: input.operationId, sourceEventId: eventId, observationDigest,
          providerRefundKey: providerKey || null, refundId: input.refundId || null,
          amountPaise: input.amountPaise ?? null, currency: input.currency || 'INR', status: input.outcome,
          source: 'fake_test_fixture', createdAt: childTimestamp(),
        }, metrics);
        update(tx, accountRef, {
          reconciliationRequired: true, refundSubmissionsBlocked: true,
          invariantStatus: 'evidence_conflict', blockReasons: [...(account.blockReasons || []), 'PROVIDER_EVENT_ID_CONFLICT'],
          version: account.version + 1, updatedAt: childTimestamp(),
        }, metrics);
      }
      return { kind: 'conflicting_event_id' as const, operationId: input.operationId };
    }
    if (unallocatedProviderSnap?.exists && providerKey && input.refundId) {
      const prior = unallocatedProviderSnap.data();
      const unallocatedPosting = unallocatedPostingSnap?.data();
      const hasMatchingUnallocatedPosting = Boolean(unallocatedPostingSnap?.exists &&
        unallocatedPosting?.schemaVersion === 1 && unallocatedPosting.eventId === unallocatedPostingEventId &&
        unallocatedPosting.eventType === 'unallocated_provider_refund_posted' &&
        unallocatedPosting.providerRefundKey === providerKey && unallocatedPosting.paymentScopeKey === scopeKey &&
        unallocatedPosting.paymentId === input.scope.paymentId && unallocatedPosting.casaioOrderId === input.casaioOrderId &&
        unallocatedPosting.refundId === input.refundId && unallocatedPosting.amountPaise === input.amountPaise &&
        unallocatedPosting.currency === (input.currency || 'INR') && unallocatedPosting.allocationStatus === 'unallocated');
      const hasCompetingPosting = Boolean(providerSnap?.exists || postingSnap?.exists);
      const sameFact = input.outcome === 'processed' && hasMatchingUnallocatedPosting && !hasCompetingPosting &&
        prior?.providerRefundKey === providerKey &&
        prior?.provider === input.scope.provider &&
        prior?.merchantAccountNamespace === input.scope.merchantAccountNamespace && prior?.environment === input.scope.environment &&
        prior?.paymentScopeKey === scopeKey && prior?.paymentId === input.scope.paymentId &&
        prior?.casaioOrderId === input.casaioOrderId && prior?.refundId === input.refundId &&
        prior?.providerStatus === 'processed' && prior?.amountPaise === input.amountPaise &&
        prior?.currency === (input.currency || 'INR') && prior?.allocationStatus === 'unallocated';
      const conflictKind = sameFact ? 'UNALLOCATED_PROVIDER_REFUND_REOBSERVED' :
        'UNALLOCATED_PROVIDER_REFUND_IDENTITY_OR_AMOUNT_CONFLICT';
      create(tx, eventRef, {
        schemaVersion: 1, eventId,
        eventType: sameFact ? 'unallocated_provider_refund_reobserved' : 'unallocated_provider_refund_conflict',
        paymentScopeKey: scopeKey, paymentId: input.scope.paymentId, casaioOrderId: input.casaioOrderId,
        providerRefundKey: providerKey, refundId: input.refundId,
        amountPaise: input.amountPaise ?? null, currency: input.currency || 'INR', status: input.outcome,
        allocationStatus: 'unallocated', observationDigest, conflictKind,
        source: 'fake_test_fixture', createdAt: childTimestamp(),
      }, metrics);
      if (!sameFact && !statusConflictSnap.exists) create(tx, statusConflictRef, {
        schemaVersion: 1, eventId: statusConflictEventId,
        eventType: 'unallocated_provider_refund_conflict', paymentScopeKey: scopeKey,
        paymentId: input.scope.paymentId, casaioOrderId: input.casaioOrderId,
        providerRefundKey: providerKey, refundId: input.refundId,
        amountPaise: input.amountPaise ?? null, currency: input.currency || 'INR',
        conflictingObservationEventId: eventId, conflictKind,
        source: 'fake_test_fixture', createdAt: childTimestamp(),
      }, metrics);
      update(tx, accountRef, {
        reconciliationRequired: true, refundSubmissionsBlocked: true,
        invariantStatus: sameFact ? account.invariantStatus : 'evidence_conflict',
        blockReasons: [...new Set([...(account.blockReasons || []), conflictKind])],
        version: account.version + 1, updatedAt: childTimestamp(),
      }, metrics);
      update(tx, operationRef, {
        state: operation.state === 'processed' ? 'processed' : 'reconciliation_required',
        reconciliationState: 'open', updatedAt: childTimestamp(),
      }, metrics);
      if (cancellationGuardSnap.exists) update(tx, cancellationGuardRef, {
        ...cancellationGuardSnap.data(), state: 'reconciliation_required',
        version: Number(cancellationGuardSnap.data()?.version || 0) + 1,
        lastTransitionEventId: sameFact ? eventId : statusConflictEventId, updatedAt: childTimestamp(),
      }, metrics);
      return sameFact ? { kind: 'unallocated_provider_refund_still_unallocated' as const, providerRefundKey: providerKey }
        : { kind: 'unallocated_provider_refund_conflict' as const, providerRefundKey: providerKey };
    }
    if (providerKey && operation.providerRefundKey && operation.providerRefundKey !== providerKey) {
      if (input.outcome === 'processed' && input.refundId && input.amountPaise !== undefined &&
          unallocatedProviderRefundRef && unallocatedPostingRef && unallocatedPostingEventId) {
        const incomingIdentity = {
          providerRefundKey: providerKey,
          provider: input.scope.provider,
          merchantAccountNamespace: input.scope.merchantAccountNamespace,
          environment: input.scope.environment,
          paymentScopeKey: scopeKey,
          paymentId: input.scope.paymentId,
          casaioOrderId: input.casaioOrderId,
          refundId: input.refundId,
          providerStatus: 'processed' as const,
          amountPaise: input.amountPaise,
          currency: input.currency || 'INR',
          allocationStatus: 'unallocated' as const,
          reconciliationState: 'open' as const,
          sourceEventId: eventId,
          source: 'fake_test_fixture' as const,
        };
        const priorUnallocated = unallocatedProviderSnap?.data();
        const priorProvider = providerSnap?.data();
        const priorPosting = postingSnap?.data();
        const incomingEvent = {
          schemaVersion: 1,
          eventId,
          eventType: 'unallocated_provider_refund_observed',
          paymentScopeKey: scopeKey,
          paymentId: input.scope.paymentId,
          casaioOrderId: input.casaioOrderId,
          operationId: input.operationId,
          providerRefundKey: providerKey,
          refundId: input.refundId,
          amountPaise: input.amountPaise,
          currency: input.currency || 'INR',
          status: 'processed',
          observationDigest,
          allocationStatus: 'unallocated',
          source: 'fake_test_fixture',
          createdAt: childTimestamp(),
        };

        if (priorUnallocated) {
          create(tx, eventRef, incomingEvent, metrics);
          const exactPriorFact = priorUnallocated.providerRefundKey === providerKey &&
            priorUnallocated.provider === input.scope.provider &&
            priorUnallocated.merchantAccountNamespace === input.scope.merchantAccountNamespace &&
            priorUnallocated.environment === input.scope.environment && priorUnallocated.paymentScopeKey === scopeKey &&
            priorUnallocated.paymentId === input.scope.paymentId && priorUnallocated.casaioOrderId === input.casaioOrderId &&
            priorUnallocated.refundId === input.refundId && priorUnallocated.providerStatus === 'processed' &&
            priorUnallocated.amountPaise === input.amountPaise && priorUnallocated.currency === (input.currency || 'INR') &&
            priorUnallocated.allocationStatus === 'unallocated';
          const matchingPosting = unallocatedPostingSnap?.exists &&
            unallocatedPostingSnap.data()?.eventId === unallocatedPostingEventId &&
            unallocatedPostingSnap.data()?.providerRefundKey === providerKey &&
            unallocatedPostingSnap.data()?.paymentScopeKey === scopeKey &&
            unallocatedPostingSnap.data()?.paymentId === input.scope.paymentId &&
            unallocatedPostingSnap.data()?.refundId === input.refundId &&
            unallocatedPostingSnap.data()?.amountPaise === input.amountPaise &&
            unallocatedPostingSnap.data()?.currency === (input.currency || 'INR') &&
            unallocatedPostingSnap.data()?.eventType === 'unallocated_provider_refund_posted';
          const matchingExistingProvider = !priorProvider && !priorPosting;
          if (exactPriorFact && matchingPosting && matchingExistingProvider) {
            return { kind: 'duplicate_unallocated_provider_refund' as const, providerRefundKey: providerKey };
          }
          const conflictKind = 'UNALLOCATED_PROVIDER_REFUND_IDENTITY_OR_AMOUNT_CONFLICT';
          if (!statusConflictSnap.exists) create(tx, statusConflictRef, {
            schemaVersion: 1, eventId: statusConflictEventId,
            eventType: 'unallocated_provider_refund_conflict', paymentScopeKey: scopeKey,
            paymentId: input.scope.paymentId, casaioOrderId: input.casaioOrderId,
            providerRefundKey: providerKey, refundId: input.refundId,
            amountPaise: input.amountPaise, currency: input.currency || 'INR',
            conflictingObservationEventId: eventId, conflictKind, source: 'fake_test_fixture', createdAt: childTimestamp(),
          }, metrics);
          update(tx, accountRef, {
            reconciliationRequired: true, refundSubmissionsBlocked: true, invariantStatus: 'evidence_conflict',
            blockReasons: [...new Set([...(account.blockReasons || []), conflictKind])],
            version: account.version + 1, updatedAt: childTimestamp(),
          }, metrics);
          update(tx, operationRef, {
            state: operation.state === 'processed' ? 'processed' : 'reconciliation_required',
            reconciliationState: 'open', updatedAt: childTimestamp(),
          }, metrics);
          if (cancellationGuardSnap.exists) update(tx, cancellationGuardRef, {
            ...cancellationGuardSnap.data(), state: 'reconciliation_required',
            version: Number(cancellationGuardSnap.data()?.version || 0) + 1,
            lastTransitionEventId: statusConflictEventId, updatedAt: childTimestamp(),
          }, metrics);
          return { kind: 'unallocated_provider_refund_conflict' as const, providerRefundKey: providerKey };
        }

        create(tx, eventRef, incomingEvent, metrics);
        const existingLedgerIdentityConflict = Boolean(priorProvider || postingSnap?.exists || unallocatedPostingSnap?.exists);
        if (existingLedgerIdentityConflict) {
          const conflictKind = 'PROVIDER_REFUND_ID_ALREADY_HAS_LEDGER_EVIDENCE';
          if (!statusConflictSnap.exists) create(tx, statusConflictRef, {
            schemaVersion: 1, eventId: statusConflictEventId,
            eventType: 'unallocated_provider_refund_conflict', paymentScopeKey: scopeKey,
            paymentId: input.scope.paymentId, casaioOrderId: input.casaioOrderId,
            providerRefundKey: providerKey, refundId: input.refundId,
            amountPaise: input.amountPaise, currency: input.currency || 'INR',
            conflictingObservationEventId: eventId, conflictKind, source: 'fake_test_fixture', createdAt: childTimestamp(),
          }, metrics);
          update(tx, accountRef, {
            reconciliationRequired: true, refundSubmissionsBlocked: true, invariantStatus: 'evidence_conflict',
            blockReasons: [...new Set([...(account.blockReasons || []), conflictKind])],
            version: account.version + 1, updatedAt: childTimestamp(),
          }, metrics);
          update(tx, operationRef, {
            state: operation.state === 'processed' ? 'processed' : 'reconciliation_required',
            reconciliationState: 'open', updatedAt: childTimestamp(),
          }, metrics);
          if (cancellationGuardSnap.exists) update(tx, cancellationGuardRef, {
            ...cancellationGuardSnap.data(), state: 'reconciliation_required',
            version: Number(cancellationGuardSnap.data()?.version || 0) + 1,
            lastTransitionEventId: statusConflictEventId, updatedAt: childTimestamp(),
          }, metrics);
          return { kind: 'provider_refund_identity_conflict' as const, operationId: input.operationId };
        }

        create(tx, unallocatedProviderRefundRef, {
          schemaVersion: 1,
          ...incomingIdentity,
          createdAt: childTimestamp(),
          updatedAt: childTimestamp(),
        }, metrics);
        create(tx, unallocatedPostingRef, {
          schemaVersion: 1,
          eventId: unallocatedPostingEventId,
          eventType: 'unallocated_provider_refund_posted',
          paymentScopeKey: scopeKey,
          paymentId: input.scope.paymentId,
          casaioOrderId: input.casaioOrderId,
          providerRefundKey: providerKey,
          refundId: input.refundId,
          amountPaise: input.amountPaise,
          currency: input.currency || 'INR',
          allocationStatus: 'unallocated',
          sourceObservationEventId: eventId,
          source: 'fake_test_fixture',
          createdAt: childTimestamp(),
        }, metrics);
        const nextProcessed = account.processedAmountPaise + input.amountPaise;
        const combined = nextProcessed + account.reservedAmountPaise;
        if (!Number.isSafeInteger(nextProcessed) || !Number.isSafeInteger(combined)) {
          update(tx, accountRef, {
            reconciliationRequired: true, refundSubmissionsBlocked: true,
            invariantStatus: 'amount_overflow',
            blockReasons: [...new Set([...(account.blockReasons || []), 'UNALLOCATED_PROVIDER_AMOUNT_OVERFLOW'])],
            version: account.version + 1, updatedAt: childTimestamp(),
          }, metrics);
          update(tx, operationRef, {
            state: operation.state === 'processed' ? 'processed' : 'reconciliation_required',
            reconciliationState: 'open', updatedAt: childTimestamp(),
          }, metrics);
          if (cancellationGuardSnap.exists) update(tx, cancellationGuardRef, {
            ...cancellationGuardSnap.data(), state: 'reconciliation_required',
            version: Number(cancellationGuardSnap.data()?.version || 0) + 1,
            lastTransitionEventId: unallocatedPostingEventId, updatedAt: childTimestamp(),
          }, metrics);
          return { kind: 'unallocated_provider_refund_amount_overflow' as const, providerRefundKey: providerKey };
        }
        const overRefundPaise = Math.max(Number(account.overRefundPaise || 0), combined - account.capturedAmountPaise, 0);
        update(tx, accountRef, {
          processedAmountPaise: nextProcessed,
          overRefundPaise,
          reconciliationRequired: true,
          refundSubmissionsBlocked: true,
          invariantStatus: overRefundPaise > 0 ? 'provider_over_refund' : 'unallocated_provider_movement',
          blockReasons: [...new Set([...(account.blockReasons || []), 'UNALLOCATED_PROVIDER_REFUND'])],
          version: account.version + 1,
          updatedAt: childTimestamp(),
        }, metrics);
        update(tx, operationRef, {
          state: operation.state === 'processed' ? 'processed' : 'reconciliation_required',
          reconciliationState: 'open', updatedAt: childTimestamp(),
        }, metrics);
        if (cancellationGuardSnap.exists) update(tx, cancellationGuardRef, {
          ...cancellationGuardSnap.data(), state: 'reconciliation_required',
          version: Number(cancellationGuardSnap.data()?.version || 0) + 1,
          lastTransitionEventId: unallocatedPostingEventId, updatedAt: childTimestamp(),
        }, metrics);
        return {
          kind: 'unallocated_provider_refund_recorded' as const,
          providerRefundKey: providerKey,
          amountPaise: input.amountPaise,
          overRefundPaise,
        };
      }
      create(tx, eventRef, {
        schemaVersion: 1, eventId, eventType: 'refund_operation_provider_identity_conflict',
        paymentScopeKey: scopeKey, paymentId: input.scope.paymentId, casaioOrderId: input.casaioOrderId,
        operationId: input.operationId, providerRefundKey: providerKey, refundId: input.refundId,
        amountPaise: input.amountPaise ?? null, currency: input.currency || 'INR', status: input.outcome,
        observationDigest, source: 'fake_test_fixture', createdAt: childTimestamp(),
      }, metrics);
      update(tx, accountRef, {
        reconciliationRequired: true, refundSubmissionsBlocked: true,
        invariantStatus: 'evidence_conflict',
        blockReasons: [...(account.blockReasons || []), 'MULTIPLE_PROVIDER_REFUNDS_FOR_OPERATION'],
        version: account.version + 1, updatedAt: childTimestamp(),
      }, metrics);
      update(tx, operationRef, {
        state: operation.state === 'processed' ? 'processed' : 'reconciliation_required',
        reconciliationState: 'open', updatedAt: childTimestamp(),
      }, metrics);
      if (cancellationGuardSnap.exists) update(tx, cancellationGuardRef, {
        ...cancellationGuardSnap.data(), state: 'reconciliation_required',
        version: Number(cancellationGuardSnap.data()?.version || 0) + 1,
        lastTransitionEventId: statusConflictEventId, updatedAt: childTimestamp(),
      }, metrics);
      return { kind: 'conflicting_operation_refund' as const, operationId: input.operationId };
    }

    const cancellationGuard = cancellationGuardSnap.data();
    if (!cancellationGuardSnap.exists || cancellationGuard?.schemaVersion !== 1 ||
        cancellationGuard.guardId !== orderCancellationGuardId(input.casaioOrderId) ||
        cancellationGuard.orderId !== input.casaioOrderId || cancellationGuard.paymentScopeKey !== scopeKey ||
        !Number.isSafeInteger(cancellationGuard.activePartialClaimCount) || cancellationGuard.activePartialClaimCount < 0 ||
        typeof cancellationGuard.hasProcessedPartialClaim !== 'boolean' ||
        !['open', 'partial_active', 'partial_processed', 'cancellation_active', 'cancellation_processed',
          'released', 'reconciliation_required'].includes(cancellationGuard.state)) {
      throw new Error('ORDER_CANCELLATION_GUARD_ASSOCIATION_MISMATCH');
    }
    if (operation.operationType === 'cancellation_full' &&
        operation.cancellationGuardId !== orderCancellationGuardId(input.casaioOrderId)) {
      throw new Error('CANCELLATION_GUARD_ASSOCIATION_MISMATCH');
    }
    if (operation.operationType === 'return_partial' && cancellationGuard.activeFullCancellationOperationId !== null &&
        operation.state !== 'released' && !operation.releaseEventId) {
      throw new Error('PARTIAL_OPERATION_CONFLICTS_WITH_CANCELLATION_GUARD');
    }

    const manifestRef = ref(db, 'refundAllocationManifests', operation.allocationManifestId);
    const manifestSnap = await read(tx, manifestRef, metrics);
    if (!manifestSnap.exists || operation.schemaVersion !== 1 || operation.reservationMode !== 'child_set' ||
        operation.allocationManifestKind !== 'unit_allocation_v1' || 'legacyReservationId' in operation ||
        'legacySourceAttemptRef' in operation || 'legacyImportId' in operation ||
        !Number.isSafeInteger(operation.authorizedAmountPaise) ||
        operation.authorizedAmountPaise < 1 || !Number.isSafeInteger(operation.childReservationCount) ||
        operation.childReservationCount < 1 || operation.childReservationCount > MAX_FOUNDATION_CHILDREN) {
      throw new Error('CHILD_SET_OPERATION_MODE_INVALID');
    }
    const manifest = manifestSnap.data();
    if (!manifest || manifest.schemaVersion !== 1 || manifest.manifestKind !== 'unit_allocation_v1' ||
        manifest.reservationMode !== 'child_set' ||
        manifest.operationId !== operation.operationId || manifest.paymentScopeKey !== scopeKey ||
        manifest.casaioOrderId !== input.casaioOrderId || manifest.childReservationCount !== operation.childReservationCount ||
        manifest.unitEntryCount !== operation.childReservationCount ||
        manifest.childReservationSetHash !== operation.childReservationSetHash || !Array.isArray(manifest.entries) ||
        manifest.orderAllocationManifestId !== operation.orderAllocationManifestId ||
        manifest.orderAllocationManifestHash !== operation.orderAllocationManifestHash ||
        manifest.entries.length !== operation.childReservationCount || 'legacyReservationId' in manifest) {
      throw new Error('CHILD_SET_MANIFEST_INVALID');
    }
    const orderSnapshotRef = ref(db, 'refundOrderAllocationManifests', String(operation.orderAllocationManifestId || ''));
    const orderSnapshotSnap = await read(tx, orderSnapshotRef, metrics);
    const orderSnapshotData = orderSnapshotSnap.data();
    if (!orderSnapshotSnap.exists || !orderSnapshotData || orderSnapshotData.schemaVersion !== 1 ||
        orderSnapshotData.manifestKind !== 'order_unit_allocation_source_v1' ||
        orderSnapshotData.manifestId !== operation.orderAllocationManifestId ||
        orderSnapshotData.orderId !== input.casaioOrderId ||
        orderSnapshotData.currency !== 'INR' || orderSnapshotData.contentHash !== operation.orderAllocationManifestHash ||
        !Array.isArray(orderSnapshotData.entries) || orderSnapshotData.unitEntryCount !== orderSnapshotData.entries.length) {
      throw new Error('IMMUTABLE_ORDER_ALLOCATION_MANIFEST_INVALID');
    }
    const recomputedOrderSnapshot = orderAllocationSnapshot(
      input.casaioOrderId,
      orderSnapshotData.entries.map((entry) => ({
        orderItemId: String(entry.orderItemId || ''),
        unitIndex: Number(entry.unitIndex),
        sourceSnapshotHash: String(entry.sourceSnapshotHash || ''),
        components: entry.components as AllocationBundleInput['components'],
      })),
      orderSnapshotData.sourceTotals as FakeReserveInput['orderLevelTotals'],
    );
    if (recomputedOrderSnapshot.contentHash !== orderSnapshotData.contentHash ||
        orderSnapshotData.unitEntryCount !== recomputedOrderSnapshot.unitEntryCount ||
        orderSnapshotData.entries.some((entry: Record<string, unknown>, index: number) => {
          const recomputed = recomputedOrderSnapshot.entries[index];
          return !recomputed || entry.orderItemId !== recomputed.orderItemId ||
            entry.unitIndex !== recomputed.unitIndex || entry.sourceSnapshotHash !== recomputed.sourceSnapshotHash ||
            entry.componentSetHash !== recomputed.componentSetHash || entry.amountPaise !== recomputed.amountPaise;
        }) ||
        !Array.isArray(manifest.entries) || manifest.entries.some((entry: Record<string, unknown>) => {
          const source = orderSnapshotData.entries.find((unit: Record<string, unknown>) =>
            unit.orderItemId === entry.orderItemId && unit.unitIndex === entry.unitIndex);
          return !source || source.sourceSnapshotHash !== entry.sourceSnapshotHash ||
            source.componentSetHash !== entry.componentSetHash || source.amountPaise !== entry.amountPaise;
        })) {
      throw new Error('ORDER_ALLOCATION_SOURCE_TAMPERED');
    }
    const reservations = manifest.entries as Array<Record<string, unknown>>;
    const verifiedChildSet = buildChildSet(reservations.map((entry, childOrdinal) => {
      if (entry.childOrdinal !== childOrdinal || typeof entry.orderItemId !== 'string' ||
          !Number.isSafeInteger(entry.unitIndex) || typeof entry.allocationId !== 'string' ||
          typeof entry.componentSetHash !== 'string' || typeof entry.guardId !== 'string' ||
          typeof entry.generationId !== 'string' || typeof entry.reservationId !== 'string' ||
          !Number.isSafeInteger(entry.amountPaise) || entry.currency !== 'INR') {
        throw new Error('CHILD_SET_ENTRY_MALFORMED');
      }
      if (entry.allocationId !== allocationBundleId(scopeKey, input.casaioOrderId, operation.operationId,
        entry.orderItemId, entry.unitIndex as number) ||
          entry.reservationId !== childReservationId(operation.operationId, childOrdinal) ||
          entry.guardId !== unitGuardId(input.casaioOrderId, entry.orderItemId, entry.unitIndex as number)) {
        throw new Error('CHILD_DETERMINISTIC_IDENTITY_MISMATCH');
      }
      return {
        orderItemId: entry.orderItemId,
        unitIndex: entry.unitIndex as number,
        allocationId: entry.allocationId,
        componentSetHash: entry.componentSetHash,
        guardId: entry.guardId,
        generationId: entry.generationId,
        reservationId: entry.reservationId,
        amountPaise: entry.amountPaise as number,
        currency: 'INR' as const,
      };
    }));
    if (verifiedChildSet.childReservationSetHash !== operation.childReservationSetHash ||
        verifiedChildSet.amountPaise !== operation.authorizedAmountPaise ||
        manifest.amountPaise !== operation.authorizedAmountPaise || manifest.currency !== 'INR') {
      throw new Error('CHILD_SET_AMOUNT_OR_DIGEST_MISMATCH');
    }
    const allocationRefs = reservations.map((entry) => ref(db, 'refundAllocations', String(entry.allocationId || '')));
    const allocationSnaps = await Promise.all(allocationRefs.map((document) => read(tx, document, metrics)));
    reservations.forEach((entry, index) => {
      const allocation = allocationSnaps[index].data();
      if (!allocationSnaps[index].exists || !allocation || allocation.schemaVersion !== 2 ||
          allocation.allocationKind !== 'physical_unit_bundle_v1' || allocation.allocationId !== entry.allocationId ||
          allocation.operationId !== operation.operationId || allocation.paymentScopeKey !== scopeKey ||
          allocation.paymentId !== input.scope.paymentId || allocation.casaioOrderId !== input.casaioOrderId ||
          allocation.orderItemId !== entry.orderItemId || allocation.unitIndex !== entry.unitIndex ||
          allocation.componentSetHash !== entry.componentSetHash || allocation.currency !== 'INR' ||
          allocation.authorizedUnitRefundPaise !== entry.amountPaise ||
          validateComponents(allocation.components) !== entry.amountPaise ||
          sha256Canonical(['casaio-unit-components-v1', componentIdentityTuples(allocation.components)]) !== entry.componentSetHash) {
        throw new Error('CHILD_ALLOCATION_IDENTITY_MISMATCH');
      }
    });
    const reservationRefs = reservations.map((entry) => ref(db, 'refundReservations', String(entry.reservationId || '')));
    const reservationSnaps = await Promise.all(reservationRefs.map((document) => read(tx, document, metrics)));
    const childDocs = reservations.map((entry, index) => {
      const reservation = reservationSnaps[index].data();
      if (!reservationSnaps[index].exists || !reservation || reservation.operationId !== operation.operationId ||
          reservation.childOrdinal !== index || reservation.reservationId !== entry.reservationId ||
          reservation.generationId !== entry.generationId || reservation.allocationId !== entry.allocationId ||
          reservation.paymentScopeKey !== scopeKey || reservation.paymentId !== input.scope.paymentId ||
          reservation.casaioOrderId !== input.casaioOrderId || reservation.orderItemId !== entry.orderItemId ||
          reservation.unitIndex !== entry.unitIndex || reservation.guardId !== entry.guardId ||
          reservation.amountPaise !== entry.amountPaise || reservation.currency !== 'INR' ||
          !Number.isSafeInteger(reservation.remainingExposurePaise) || reservation.remainingExposurePaise < 0 ||
          reservation.remainingExposurePaise > reservation.amountPaise ||
          !['reserved', 'consumed', 'released', 'reconciliation_required'].includes(reservation.state)) {
        throw new Error('CHILD_RESERVATION_IDENTITY_MISMATCH');
      }
      return { entry, reservation, reservationRef: reservationRefs[index] };
    });
    const unitRefs = childDocs.flatMap(({ reservation }) => [
      ref(db, 'refundUnitClaimGenerations', String(reservation.generationId)),
      ref(db, 'refundUnitClaimLifecycles', String(reservation.generationId)),
      ref(db, 'refundUnitGuards', String(reservation.guardId)),
    ]);
    const unitSnaps = await Promise.all(unitRefs.map((document) => read(tx, document, metrics)));
    const checkedChildren = childDocs.map((child, index) => {
      const [generationSnap, lifecycleSnap, guardSnap] = unitSnaps.slice(index * 3, index * 3 + 3);
      const generation = generationSnap.data();
      const lifecycle = lifecycleSnap.data();
      const guard = guardSnap.data();
      if (!generationSnap.exists || !generation || !lifecycleSnap.exists || !lifecycle || !guardSnap.exists || !guard) {
        throw new Error('CHILD_GENERATION_DOCUMENT_MISSING');
      }
      const currentGeneration = guard?.currentGenerationId === generation?.generationId;
      const generationIsOlder = Number.isSafeInteger(guard?.generationCounter) &&
        Number(guard?.generationCounter) > Number(generation?.generation);
      const safelyReleasedPrior = (operation.state === 'released' || Boolean(operation.releaseEventId)) &&
        child.reservation.state === 'released' && child.reservation.remainingExposurePaise === 0 &&
        lifecycle?.state === 'released';
      if (generation.operationId !== operation.operationId || generation.reservationId !== child.reservation.reservationId ||
          generation.allocationId !== child.reservation.allocationId || generation.generationId !== child.reservation.generationId ||
          generation.paymentScopeKey !== scopeKey || generation.paymentId !== input.scope.paymentId ||
          generation.casaioOrderId !== input.casaioOrderId || generation.orderItemId !== child.entry.orderItemId ||
          generation.unitIndex !== child.entry.unitIndex || generation.guardId !== child.entry.guardId ||
          generation.guardId !== unitGuardId(input.casaioOrderId, String(child.entry.orderItemId), Number(child.entry.unitIndex)) ||
          generation.generationId !== unitGenerationId(String(generation.guardId), Number(generation.generation)) ||
          lifecycle.generationId !== generation.generationId ||
          lifecycle?.operationId !== operation.operationId || guard?.guardId !== generation.guardId ||
          guard?.paymentScopeKey !== scopeKey || guard?.casaioOrderId !== input.casaioOrderId ||
          guard?.orderItemId !== generation.orderItemId || guard?.unitIndex !== generation.unitIndex ||
          !Number.isSafeInteger(guard?.generationCounter) || guard.generationCounter < generation.generation ||
          guard.currentGenerationId !== unitGenerationId(String(generation.guardId), Number(guard.generationCounter)) ||
          (guard.activeGenerationId !== null && guard.activeGenerationId !== guard.currentGenerationId) ||
          (!currentGeneration && !(generationIsOlder && safelyReleasedPrior)) ||
          (currentGeneration && guard?.activeGenerationId !== generation.generationId &&
            !(safelyReleasedPrior && guard?.activeGenerationId == null)) ||
          (currentGeneration && guard?.currentOperationId !== operation.operationId)) {
        throw new Error('CHILD_GENERATION_FENCING_MISMATCH');
      }
      return { ...child, generation, lifecycle, guard, guardIsCurrent: currentGeneration,
        generationRef: unitRefs[index * 3], lifecycleRef: unitRefs[index * 3 + 1], guardRef: unitRefs[index * 3 + 2] };
    });
    const totalRemaining = checkedChildren.reduce((sum, child) => sum + child.reservation.remainingExposurePaise, 0);
    if (!Number.isSafeInteger(totalRemaining) || totalRemaining < 0 ||
        !Number.isSafeInteger(account.reservedAmountPaise) || account.reservedAmountPaise < totalRemaining ||
        !Number.isSafeInteger(account.processedAmountPaise) || account.processedAmountPaise < 0 ||
        !Number.isSafeInteger(account.capturedAmountPaise) || account.capturedAmountPaise < 1 ||
        account.capturedAmountPaise !== capture.amountPaise || !Number.isSafeInteger(account.overRefundPaise) ||
        account.overRefundPaise < 0 || !Number.isSafeInteger(account.version) || account.version < 1) {
      throw new Error('REFUND_ACCOUNT_BALANCE_INVALID');
    }
    const existingProvider = providerSnap?.data();
    const providerIdentityCollision = Boolean(existingProvider && (
      existingProvider.paymentScopeKey !== scopeKey || existingProvider.paymentId !== input.scope.paymentId ||
      existingProvider.refundId !== input.refundId || existingProvider.provider !== 'fake_test' ||
      existingProvider.merchantAccountNamespace !== input.scope.merchantAccountNamespace ||
      existingProvider.environment !== 'test' || existingProvider.casaioOrderId !== input.casaioOrderId ||
      (existingProvider.firstObservedAmountPaise !== undefined && input.amountPaise !== undefined &&
        existingProvider.firstObservedAmountPaise !== input.amountPaise) || existingProvider.currency !== (input.currency || 'INR')
    ));

    const eventRecord = {
      schemaVersion: 1,
      eventId,
      eventType: input.outcome === 'processed' ? 'refund_processed_observed'
        : input.outcome === 'failed' ? 'refund_failed_observed' : `refund_${input.outcome}_observed`,
      paymentScopeKey: scopeKey,
      paymentId: input.scope.paymentId,
      casaioOrderId: input.casaioOrderId,
      operationId: input.operationId,
      providerRefundKey: providerKey || null,
      refundId: input.refundId || null,
      amountPaise: input.amountPaise ?? null,
      currency: input.currency || 'INR',
      status: input.outcome,
      terminalNoFundsMoved: input.terminalNoFundsMoved === true,
      completeHistory: input.completeHistory === true,
      observationDigest,
      source: 'fake_test_fixture',
      createdAt: childTimestamp(),
    };
    create(tx, eventRef, eventRecord, metrics);

    const priorPosting = postingSnap?.data();
    const postingIdentityMatches = Boolean(priorPosting && postingEventId && providerKey && input.refundId &&
      priorPosting.schemaVersion === 1 && priorPosting.eventId === postingEventId &&
      priorPosting.eventType === 'refund_processed_posted' && priorPosting.providerRefundKey === providerKey &&
      priorPosting.refundId === input.refundId && priorPosting.paymentScopeKey === scopeKey &&
      priorPosting.paymentId === input.scope.paymentId && priorPosting.casaioOrderId === input.casaioOrderId &&
      priorPosting.operationId === input.operationId && priorPosting.amountPaise === input.amountPaise &&
      priorPosting.currency === (input.currency || 'INR'));
    const hasProcessedEvidence = operation.state === 'processed' || operation.providerOutcome === 'processed' ||
      Boolean(operation.processedEventId) || Boolean(existingProvider?.processedAmountPaise > 0) ||
      Boolean(postingSnap?.exists) || checkedChildren.some((child) =>
        child.reservation.state === 'consumed' || child.lifecycle.state === 'processed');

    if (providerIdentityCollision) {
      const conflictKind = 'PROVIDER_REFUND_IDENTITY_COLLISION';
      if (!statusConflictSnap.exists) create(tx, statusConflictRef, {
        schemaVersion: 1, eventId: statusConflictEventId, eventType: 'provider_refund_identity_conflict',
        paymentScopeKey: scopeKey, paymentId: input.scope.paymentId, casaioOrderId: input.casaioOrderId,
        operationId: input.operationId, providerRefundKey: providerKey || null, refundId: input.refundId || null,
        conflictingObservationEventId: eventId, conflictKind, source: 'fake_test_fixture', createdAt: childTimestamp(),
      }, metrics);
      update(tx, accountRef, {
        reconciliationRequired: true, refundSubmissionsBlocked: true, invariantStatus: 'evidence_conflict',
        blockReasons: [...new Set([...(account.blockReasons || []), conflictKind])],
        version: account.version + 1, updatedAt: childTimestamp(),
      }, metrics);
      update(tx, operationRef, {
        state: hasProcessedEvidence ? 'processed' : 'reconciliation_required',
        providerOutcome: hasProcessedEvidence ? 'processed' : 'conflicting',
        reconciliationState: 'open', updatedAt: childTimestamp(),
      }, metrics);
      update(tx, cancellationGuardRef, {
        ...cancellationGuard, state: 'reconciliation_required', version: cancellationGuard.version + 1,
        lastTransitionEventId: statusConflictEventId, updatedAt: childTimestamp(),
      }, metrics);
      return { kind: 'provider_refund_identity_conflict' as const, operationId: input.operationId };
    }

    if (hasProcessedEvidence && (input.outcome !== 'processed' || !postingIdentityMatches)) {
      const conflictKind = input.outcome === 'processed' ? 'PROCESSED_POSTING_IDENTITY_CONFLICT' :
        'PROVIDER_STATUS_CONTRADICTS_PROCESSED';
      if (!statusConflictSnap.exists) create(tx, statusConflictRef, {
        schemaVersion: 1,
        eventId: statusConflictEventId,
        eventType: 'provider_status_conflict',
        paymentScopeKey: scopeKey,
        paymentId: input.scope.paymentId,
        casaioOrderId: input.casaioOrderId,
        operationId: input.operationId,
        providerRefundKey: providerKey || null,
        refundId: input.refundId || null,
        conflictingObservationEventId: eventId,
        conflictKind,
        source: 'fake_test_fixture',
        createdAt: childTimestamp(),
      }, metrics);
      update(tx, accountRef, {
        reconciliationRequired: true,
        refundSubmissionsBlocked: true,
        invariantStatus: 'evidence_conflict',
        blockReasons: [...new Set([...(account.blockReasons || []), conflictKind])],
        version: account.version + 1,
        updatedAt: childTimestamp(),
      }, metrics);
      update(tx, operationRef, {
        state: hasProcessedEvidence ? 'processed' : 'reconciliation_required',
        providerOutcome: hasProcessedEvidence ? 'processed' : 'conflicting',
        reconciliationState: 'open',
        updatedAt: childTimestamp(),
      }, metrics);
      update(tx, cancellationGuardRef, {
        state: 'reconciliation_required',
        version: Number(cancellationGuard.version || 0) + 1,
        lastTransitionEventId: statusConflictEventId,
        updatedAt: childTimestamp(),
      }, metrics);
      return { kind: input.outcome === 'processed' ? 'conflicting_processed_evidence' as const :
        'conflicting_after_processed' as const, operationId: input.operationId };
    }

    const staleGenerationObservation = checkedChildren.some((child) => !child.guardIsCurrent);
    if (staleGenerationObservation && input.outcome !== 'processed') {
      if (!statusConflictSnap.exists) create(tx, statusConflictRef, {
        schemaVersion: 1, eventId: statusConflictEventId, eventType: 'stale_generation_provider_observation',
        paymentScopeKey: scopeKey, paymentId: input.scope.paymentId, casaioOrderId: input.casaioOrderId,
        operationId: input.operationId, refundId: input.refundId || null, conflictingObservationEventId: eventId,
        source: 'fake_test_fixture', createdAt: childTimestamp(),
      }, metrics);
      update(tx, accountRef, {
        reconciliationRequired: true, refundSubmissionsBlocked: true, invariantStatus: 'evidence_conflict',
        blockReasons: [...new Set([...(account.blockReasons || []), 'STALE_GENERATION_PROVIDER_OBSERVATION'])],
        version: account.version + 1, updatedAt: childTimestamp(),
      }, metrics);
      update(tx, operationRef, {
        state: 'reconciliation_required', reconciliationState: 'open',
        updatedAt: childTimestamp(),
      }, metrics);
      return { kind: 'stale_generation_conflict' as const, operationId: input.operationId };
    }

    if ((operation.state === 'released' || operation.releaseEventId) && input.outcome !== 'processed') {
      const conflictKind = 'PROVIDER_OBSERVATION_AFTER_SAFE_RELEASE';
      update(tx, accountRef, {
        reconciliationRequired: true, refundSubmissionsBlocked: true, invariantStatus: 'evidence_conflict',
        blockReasons: [...new Set([...(account.blockReasons || []), conflictKind])],
        version: account.version + 1, updatedAt: childTimestamp(),
      }, metrics);
      update(tx, operationRef, {
        state: 'reconciliation_required', reconciliationState: 'open', updatedAt: childTimestamp(),
      }, metrics);
      update(tx, cancellationGuardRef, {
        ...cancellationGuard, state: 'reconciliation_required',
        version: cancellationGuard.version + 1, lastTransitionEventId: eventId, updatedAt: childTimestamp(),
      }, metrics);
      return { kind: 'conflicting_after_safe_release' as const, operationId: input.operationId };
    }

    if (input.outcome !== 'processed' && input.amountPaise !== undefined &&
        input.amountPaise !== operation.authorizedAmountPaise) {
      update(tx, accountRef, {
        reconciliationRequired: true, refundSubmissionsBlocked: true,
        invariantStatus: 'evidence_conflict',
        blockReasons: [...(account.blockReasons || []), 'PROVIDER_AMOUNT_MISMATCH'],
        version: account.version + 1, updatedAt: childTimestamp(),
      }, metrics);
      update(tx, operationRef, {
        state: 'reconciliation_required', reconciliationState: 'open',
        providerOutcome: input.outcome === 'failed' ? 'failed_observed' : input.outcome,
        updatedAt: childTimestamp(),
      }, metrics);
      return { kind: 'conflicting_nonprocessed_amount' as const, operationId: input.operationId };
    }

    if (input.outcome === 'pending' || input.outcome === 'unknown' ||
        (input.outcome === 'failed' && !(input.terminalNoFundsMoved === true && input.completeHistory === true))) {
      update(tx, operationRef, {
        state: 'submission_unknown',
        providerOutcome: input.outcome === 'pending' ? 'pending' : input.outcome === 'failed' ? 'failed_observed' : 'unknown',
        ...(providerKey ? { providerRefundKey: providerKey, providerRefundId: input.refundId } : {}),
        reconciliationState: input.outcome === 'failed' ? 'open' : operation.reconciliationState,
        updatedAt: childTimestamp(),
      }, metrics);
      return { kind: 'held_unknown' as const, operationId: input.operationId, remainingExposurePaise: totalRemaining };
    }

    if (input.outcome === 'failed') {
      if (operation.state === 'released') {
        return { kind: 'duplicate_terminal_failure' as const, operationId: input.operationId };
      }
      if (operation.submissionStartedAt) throw new Error('FAKE_TERMINAL_FAILURE_CANNOT_RELEASE_SUBMITTED_ATTEMPT');
      if (input.amountPaise !== operation.authorizedAmountPaise || (input.currency || 'INR') !== 'INR') {
        update(tx, accountRef, {
          reconciliationRequired: true, refundSubmissionsBlocked: true,
          invariantStatus: 'evidence_conflict',
          blockReasons: [...(account.blockReasons || []), 'TERMINAL_FAILURE_EVIDENCE_INCOMPLETE'],
          version: account.version + 1, updatedAt: childTimestamp(),
        }, metrics);
        update(tx, operationRef, {
          state: 'reconciliation_required', providerOutcome: 'failed_observed',
          reconciliationState: 'open', updatedAt: childTimestamp(),
        }, metrics);
        return { kind: 'conflicting_terminal_failure_evidence' as const, operationId: input.operationId };
      }
      for (const child of checkedChildren) {
        update(tx, child.reservationRef, { state: 'released', remainingExposurePaise: 0, version: child.reservation.version + 1, updatedAt: childTimestamp() }, metrics);
        update(tx, child.lifecycleRef, { state: 'released', version: child.lifecycle.version + 1,
          lastTransitionEventId: eventId, updatedAt: childTimestamp() }, metrics);
        update(tx, child.guardRef, { activeGenerationId: null, updatedAt: childTimestamp() }, metrics);
      }
      update(tx, accountRef, {
        reservedAmountPaise: account.reservedAmountPaise - totalRemaining,
        version: account.version + 1,
        updatedAt: childTimestamp(),
      }, metrics);
      update(tx, operationRef, {
        state: 'released', providerOutcome: 'failed_observed', reconciliationState: 'resolved',
        ...(providerKey ? { providerRefundKey: providerKey, providerRefundId: input.refundId } : {}),
        releaseEventId: eventId, updatedAt: childTimestamp(),
      }, metrics);
      if (providerRefundRef && !existingProvider) create(tx, providerRefundRef, {
        schemaVersion: 1, provider: 'fake_test', paymentScopeKey: scopeKey,
        merchantAccountNamespace: input.scope.merchantAccountNamespace, environment: 'test',
        paymentId: input.scope.paymentId, casaioOrderId: input.casaioOrderId, refundId: input.refundId,
        firstObservedStatus: 'failed', currency: input.currency || 'INR',
        firstObservedAmountPaise: input.amountPaise, createdAt: childTimestamp(),
      }, metrics);
      if (operation.operationType === 'cancellation_full') {
        if (cancellationGuard.activeFullCancellationOperationId !== operation.operationId) {
          throw new Error('FULL_CANCELLATION_CLAIM_NOT_CURRENT');
        }
        update(tx, cancellationGuardRef, {
          ...cancellationGuard,
          state: account.reconciliationRequired === true || cancellationGuard.state === 'reconciliation_required' ?
            'reconciliation_required' : 'released',
          activeFullCancellationOperationId: null,
          version: cancellationGuard.version + 1,
          lastTransitionEventId: eventId,
          updatedAt: childTimestamp(),
        }, metrics);
      } else {
        if (cancellationGuard.activePartialClaimCount < 1) throw new Error('ORDER_PARTIAL_CLAIM_COUNT_UNDERFLOW');
        const remainingClaims = cancellationGuard.activePartialClaimCount - 1;
        update(tx, cancellationGuardRef, {
          ...cancellationGuard,
          state: account.reconciliationRequired === true || cancellationGuard.state === 'reconciliation_required' ?
            'reconciliation_required' : remainingClaims > 0 ? 'partial_active' :
            cancellationGuard.hasProcessedPartialClaim ? 'partial_processed' : 'released',
          activePartialClaimCount: remainingClaims,
          version: cancellationGuard.version + 1,
          lastTransitionEventId: eventId,
          updatedAt: childTimestamp(),
        }, metrics);
      }
      return { kind: 'released_terminal_failure' as const, operationId: input.operationId };
    }

    if (input.outcome !== 'processed' || !providerRefundRef || !input.refundId || input.amountPaise === undefined) {
      throw new Error('INVALID_FAKE_PROCESSED_EVIDENCE');
    }
    if (!postingEventId || !postingRef || !postingSnap) throw new Error('PROCESSED_REFUND_POSTING_REFERENCE_MISSING');
    if (postingSnap.exists) {
      const priorAmount = postingSnap.data()?.amountPaise;
      if (priorAmount !== input.amountPaise || postingSnap.data()?.paymentScopeKey !== scopeKey) {
        update(tx, accountRef, {
          reconciliationRequired: true,
          refundSubmissionsBlocked: true,
          invariantStatus: 'evidence_conflict',
          blockReasons: [...(account.blockReasons || []), 'CONFLICTING_PROCESSED_REFUND_EVIDENCE'],
          version: account.version + 1,
          updatedAt: childTimestamp(),
        }, metrics);
        return { kind: 'conflicting_processed_evidence' as const, operationId: input.operationId };
      }
      return { kind: 'duplicate_financial_effect' as const, operationId: input.operationId };
    }

    const wasReleased = operation.state === 'released' || checkedChildren.every((child) => child.reservation.state === 'released');
    const proposedProcessedAmountPaise = account.processedAmountPaise + input.amountPaise;
    const proposedReservedAmountPaise = Math.max(0, account.reservedAmountPaise - Math.min(input.amountPaise, totalRemaining));
    const proposedCombinedAmountPaise = proposedProcessedAmountPaise + proposedReservedAmountPaise;
    if (!Number.isSafeInteger(proposedProcessedAmountPaise) || !Number.isSafeInteger(proposedReservedAmountPaise) ||
        !Number.isSafeInteger(proposedCombinedAmountPaise)) {
      update(tx, accountRef, {
        reconciliationRequired: true, refundSubmissionsBlocked: true,
        invariantStatus: 'amount_overflow',
        blockReasons: [...(account.blockReasons || []), 'PAISE_SUM_EXCEEDS_SAFE_INTEGER'],
        version: account.version + 1, updatedAt: childTimestamp(),
      }, metrics);
      update(tx, operationRef, {
        state: 'reconciliation_required', providerOutcome: 'processed', reconciliationState: 'open',
        updatedAt: childTimestamp(),
      }, metrics);
      return { kind: 'processed_amount_overflow' as const, operationId: input.operationId };
    }
    let amountToResolve = Math.min(input.amountPaise, totalRemaining);
    for (const child of checkedChildren) {
      const priorRemaining = Number(child.reservation.remainingExposurePaise);
      const appliedToChild = Math.min(priorRemaining, amountToResolve);
      amountToResolve -= appliedToChild;
      const nextRemaining = priorRemaining - appliedToChild;
      const exact = input.amountPaise === operation.authorizedAmountPaise && !wasReleased;
      const nextState = exact ? 'consumed' : 'reconciliation_required';
      update(tx, child.reservationRef, {
        remainingExposurePaise: nextRemaining,
        state: nextState,
        version: child.reservation.version + 1,
        updatedAt: childTimestamp(),
      }, metrics);
      update(tx, child.lifecycleRef, {
        state: nextState,
        version: child.lifecycle.version + 1,
        lastTransitionEventId: eventId,
        updatedAt: childTimestamp(),
      }, metrics);
      // The stable guard is left untouched: current claims stay active, while a late
      // event for a released generation cannot overwrite a newer generation pointer.
    }
    const exactAmount = input.amountPaise === operation.authorizedAmountPaise && !wasReleased;
    const processedAmountPaise = proposedProcessedAmountPaise;
    const reservedAmountPaise = proposedReservedAmountPaise;
    const overRefundPaise = Math.max(Number(account.overRefundPaise || 0), 0,
      proposedCombinedAmountPaise - account.capturedAmountPaise);
    const freeze = !exactAmount || wasReleased || overRefundPaise > 0 || account.reconciliationRequired === true ||
      account.invariantStatus !== 'healthy' ||
      Boolean(existingProvider && existingProvider.firstObservedAmountPaise !== input.amountPaise);
    update(tx, accountRef, {
      processedAmountPaise,
      reservedAmountPaise,
      reconciliationRequired: freeze,
      refundSubmissionsBlocked: true,
      invariantStatus: overRefundPaise > 0 ? 'provider_over_refund' :
        account.invariantStatus !== 'healthy' ? account.invariantStatus : freeze ? 'amount_mismatch' : 'healthy',
      overRefundPaise,
      blockReasons: freeze ? [...(account.blockReasons || []), wasReleased ? 'LATE_PROCESSED_AFTER_RELEASE' : 'PROVIDER_AMOUNT_REQUIRES_REVIEW'] : account.blockReasons,
      version: account.version + 1,
      updatedAt: childTimestamp(),
    }, metrics);
    update(tx, operationRef, {
      state: freeze ? 'reconciliation_required' : 'processed',
      providerOutcome: 'processed',
      reconciliationState: freeze ? 'open' : 'resolved',
      processedAmountPaise: input.amountPaise,
      processedEventId: postingEventId,
      providerRefundKey: providerKey,
      providerRefundId: input.refundId,
      updatedAt: childTimestamp(),
    }, metrics);
    if (operation.operationType === 'cancellation_full') {
      update(tx, cancellationGuardRef, {
        ...cancellationGuard,
        state: freeze || cancellationGuard.activeFullCancellationOperationId !== operation.operationId ?
          'reconciliation_required' : 'cancellation_processed',
        activeFullCancellationOperationId: cancellationGuard.activeFullCancellationOperationId,
        version: cancellationGuard.version + 1,
        lastTransitionEventId: postingEventId,
        updatedAt: childTimestamp(),
      }, metrics);
    } else {
      const operationWasReleased = wasReleased;
      const remainingClaims = operationWasReleased ? cancellationGuard.activePartialClaimCount :
        cancellationGuard.activePartialClaimCount - 1;
      if (!operationWasReleased && remainingClaims < 0) throw new Error('ORDER_PARTIAL_CLAIM_COUNT_UNDERFLOW');
      update(tx, cancellationGuardRef, {
        ...cancellationGuard,
        state: freeze ? 'reconciliation_required' : remainingClaims > 0 ? 'partial_active' : 'partial_processed',
        activePartialClaimCount: remainingClaims,
        hasProcessedPartialClaim: true,
        version: cancellationGuard.version + 1,
        lastTransitionEventId: postingEventId,
        updatedAt: childTimestamp(),
      }, metrics);
    }
    if (!existingProvider) {
      create(tx, providerRefundRef, {
        schemaVersion: 1, provider: 'fake_test', paymentScopeKey: scopeKey,
        merchantAccountNamespace: input.scope.merchantAccountNamespace, environment: 'test',
        paymentId: input.scope.paymentId, casaioOrderId: input.casaioOrderId, refundId: input.refundId,
        firstObservedStatus: 'processed', firstObservedAmountPaise: input.amountPaise,
        processedAmountPaise: input.amountPaise, currency: input.currency || 'INR',
        postingEventId, updatedAt: childTimestamp(), createdAt: childTimestamp(),
      }, metrics);
    } else {
      update(tx, providerRefundRef, {
        processedAmountPaise: input.amountPaise,
        postingEventId,
        updatedAt: childTimestamp(),
      }, metrics);
    }
    create(tx, postingRef, {
      schemaVersion: 1,
      eventId: postingEventId,
      eventType: 'refund_processed_posted',
      paymentScopeKey: scopeKey,
      paymentId: input.scope.paymentId,
      casaioOrderId: input.casaioOrderId,
      operationId: input.operationId,
      providerRefundKey: providerKey,
      refundId: input.refundId,
      amountPaise: input.amountPaise,
      currency: input.currency || 'INR',
      sourceObservationEventId: eventId,
      source: 'fake_test_fixture',
      createdAt: childTimestamp(),
    }, metrics);
    return {
      kind: freeze ? 'processed_reconciliation_required' as const : 'processed' as const,
      operationId: input.operationId,
      processedAmountPaise: input.amountPaise,
      overRefundPaise,
    };
  });
  return { ...result, metrics };
}

