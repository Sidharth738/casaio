import 'server-only';

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { assertRefundLedgerEmulatorDb } from './ledger-emulator-db';
import {
  assertFakeTestScope,
  assertSafePaise,
  buildChildSet,
  orderCancellationGuardId,
  paymentScopeKey,
  providerRefundKey,
  sha256Canonical,
  type LedgerAuthorizationContext,
  type PaymentScope,
} from './ledger-model';

type Db = Pick<Firestore, 'collection' | 'runTransaction'>;
const ASSERTION_AUDIENCE = 'casaio-fake-refund-broker';
const ASSERTION_ISSUER = 'casaio-test-harness';
// Synthetic test-only signing material. This is deliberately not an environment variable,
// production credential, or supported token issuer.
const TEST_ONLY_SIGNING_KEY = Buffer.from('casaio-fake-broker-test-key-not-for-production-v1', 'utf8');
const MAX_ASSERTION_SECONDS = 300;
const MAX_PROVIDER_FACTS_PER_PAYMENT = 60;
const fakeBrokerTestPostBarriers = new WeakMap<object, (request: FakeProviderPostRequest) => Promise<void>>();

function safeExpectedRefundKey(scope: PaymentScope, refundId: unknown): string | null {
  if (typeof refundId !== 'string' || refundId.length === 0) return null;
  try { return providerRefundKey(scope, refundId); }
  catch { return null; }
}

function safePaymentScopeKey(scope: PaymentScope): string | null {
  try { assertFakeTestScope(scope); return paymentScopeKey(scope); }
  catch { return null; }
}

function providerFactIdentityMatches(
  fact: Record<string, unknown> | undefined,
  documentKey: string,
  scope: PaymentScope,
  scopeKey: string,
  orderId: string,
  currency: string,
): boolean {
  if (!fact) return false;
  const expectedKey = safeExpectedRefundKey(scope, fact.refundId);
  return fact.schemaVersion === 1 && expectedKey !== null && documentKey === expectedKey &&
    fact.provider === scope.provider &&
    fact.merchantAccountNamespace === scope.merchantAccountNamespace &&
    fact.environment === scope.environment &&
    fact.paymentScopeKey === scopeKey && fact.paymentId === scope.paymentId &&
    fact.casaioOrderId === orderId && fact.currency === currency;
}

function providerPostingIdentityMatches(input: {
  posting: Record<string, unknown> | undefined;
  postingId: string;
  refundKey: string;
  refundId: unknown;
  scope: PaymentScope;
  scopeKey: string;
  orderId: string;
  currency: string;
  amountPaise: unknown;
  eventType: string;
}): boolean {
  const { posting, postingId, refundKey, refundId, scope, scopeKey, orderId, currency, amountPaise, eventType } = input;
  // Financial-event v1 markers persist paymentScopeKey rather than duplicating the
  // provider/merchant/environment tuple. That key is recomputed from the trusted
  // scope below and the providerRefundKey is independently recomputed with refundId.
  return Boolean(posting && posting.schemaVersion === 1 && safeExpectedRefundKey(scope, refundId) === refundKey &&
    posting.eventId === postingId && posting.eventType === eventType &&
    posting.providerRefundKey === refundKey && posting.refundId === refundId &&
    posting.paymentScopeKey === scopeKey && posting.paymentId === scope.paymentId &&
    posting.casaioOrderId === orderId && posting.currency === currency &&
    posting.amountPaise === amountPaise && Number.isSafeInteger(posting.amountPaise) &&
    (posting.provider === undefined || posting.provider === scope.provider) &&
    (posting.merchantAccountNamespace === undefined || posting.merchantAccountNamespace === scope.merchantAccountNamespace) &&
    (posting.environment === undefined || posting.environment === scope.environment));
}

type PrincipalRole = 'customer' | 'admin';
type AssertionClaims = {
  iss: typeof ASSERTION_ISSUER;
  aud: typeof ASSERTION_AUDIENCE;
  sub: string;
  role: PrincipalRole;
  orderId: string;
  operationId: string;
  epoch: number;
  iat: number;
  exp: number;
  jti: string;
};

export type FakeProviderPostRequest = {
  paymentId: string;
  orderId: string;
  operationId: string;
  intentId: string;
  idempotencyKey: string;
  amountPaise: number;
  currency: 'INR';
};

export type FakeProviderPostResult =
  | { kind: 'accepted'; refundId: string; amountPaise: number; currency: string }
  | { kind: 'unknown' }
  | { kind: 'malformed'; refundId?: string; amountPaise?: number; currency?: string };

/** Module-private in-memory fake. It has no HTTP client, SDK, or network capability. */
class FakeOnlyRefundProvider {
  #plan: 'accepted' | 'timeout' | 'throw' | 'malformed';
  #posts = 0;
  #lastRequest: FakeProviderPostRequest | undefined;
  #afterPostBegins?: (request: FakeProviderPostRequest) => Promise<void>;

  constructor(plan: 'accepted' | 'timeout' | 'throw' | 'malformed' = 'accepted',
    afterPostBegins?: (request: FakeProviderPostRequest) => Promise<void>) {
    this.#plan = plan;
    this.#afterPostBegins = afterPostBegins;
  }

  get postCount() { return this.#posts; }
  get lastRequest() { return this.#lastRequest; }

  async postRefund(request: FakeProviderPostRequest): Promise<FakeProviderPostResult> {
    this.#posts++;
    this.#lastRequest = { ...request };
    await this.#afterPostBegins?.({ ...request });
    if (this.#plan === 'throw') throw new Error('FAKE_PROVIDER_AMBIGUOUS_TIMEOUT');
    const refundId = `fake_rfnd_${request.intentId.slice(0, 18)}`;
    if (this.#plan === 'timeout') return { kind: 'unknown' };
    if (this.#plan === 'malformed') return { kind: 'malformed', refundId, amountPaise: request.amountPaise + 1, currency: 'INR' };
    return { kind: 'accepted', refundId, amountPaise: request.amountPaise, currency: 'INR' };
  }
}

function b64url(value: Buffer | string) {
  return Buffer.from(value).toString('base64url');
}

function sign(payload: string) {
  return createHmac('sha256', TEST_ONLY_SIGNING_KEY).update(payload).digest('base64url');
}

function parseAssertion(token: unknown): AssertionClaims {
  if (typeof token !== 'string' || token.length > 4096) throw new Error('BROKER_ASSERTION_INVALID');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('BROKER_ASSERTION_INVALID');
  let header: unknown;
  try { header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); }
  catch { throw new Error('BROKER_ASSERTION_INVALID'); }
  if ((header as { alg?: unknown; typ?: unknown } | null)?.alg !== 'HS256' ||
      (header as { alg?: unknown; typ?: unknown } | null)?.typ !== 'JWT') throw new Error('BROKER_ASSERTION_INVALID');
  const expected = Buffer.from(sign(`${parts[0]}.${parts[1]}`));
  const received = Buffer.from(parts[2]);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) throw new Error('BROKER_ASSERTION_INVALID');
  let claims: unknown;
  try { claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); }
  catch { throw new Error('BROKER_ASSERTION_INVALID'); }
  const c = claims as Partial<AssertionClaims> | null;
  const now = Math.floor(Date.now() / 1000);
  if (!c || c.iss !== ASSERTION_ISSUER || c.aud !== ASSERTION_AUDIENCE ||
      typeof c.sub !== 'string' || !c.sub || (c.role !== 'customer' && c.role !== 'admin') ||
      typeof c.orderId !== 'string' || !c.orderId || typeof c.operationId !== 'string' || !c.operationId ||
      !Number.isSafeInteger(c.epoch) || !Number.isSafeInteger(c.iat) || !Number.isSafeInteger(c.exp) ||
      typeof c.jti !== 'string' || !c.jti || c.iat! > now + 30 || c.exp! <= now ||
      c.exp! <= c.iat! || c.exp! - c.iat! > MAX_ASSERTION_SECONDS) {
    throw new Error('BROKER_ASSERTION_INVALID');
  }
  return c as AssertionClaims;
}

function requireHarness(actor: LedgerAuthorizationContext) {
  if (!actor || actor.role !== 'ledger_test' || actor.active !== true ||
      !actor.actorId.startsWith('test_harness_') || !actor.capabilities.includes('ledger:test-broker-fixture')) {
    throw new Error('FAKE_BROKER_TEST_AUTHORIZATION_DENIED');
  }
}

const INTERNAL_FAKE_BROKER_RECONCILER: LedgerAuthorizationContext = Object.freeze({
  actorId: 'test_harness_internal_fake_broker_reconciler', role: 'ledger_test', active: true,
  capabilities: ['ledger:test-broker-fixture'],
});

/** Installs one test barrier only for the guarded demo emulator client. */
export function installFakeBrokerPostBarrierForTest(input: {
  actor: LedgerAuthorizationContext;
  db: Db;
  barrier: (request: FakeProviderPostRequest) => Promise<void>;
}) {
  assertRefundLedgerEmulatorDb(input.db);
  requireHarness(input.actor);
  fakeBrokerTestPostBarriers.set(input.db, input.barrier);
}

function document(db: Db, collection: string, id: string) { return db.collection(collection).doc(id); }

/** Test fixture setup only; requires a harness actor and the separately guarded demo emulator DB. */
export async function seedFakeBrokerAuthorization(input: {
  actor: LedgerAuthorizationContext;
  uid: string;
  role: PrincipalRole;
  orderId: string;
  operationId: string;
  ownerUid?: string;
  scope: PaymentScope;
  db: Db;
}) {
  assertRefundLedgerEmulatorDb(input.db);
  requireHarness(input.actor);
  if (!/^fake_(customer|admin)_[a-zA-Z0-9_-]{1,100}$/.test(input.uid) ||
      !/^fake-order-[a-zA-Z0-9_-]{1,120}$/.test(input.orderId)) throw new Error('FAKE_BROKER_FIXTURE_ID_INVALID');
  const scopeKey = paymentScopeKey(input.scope);
  await input.db.runTransaction(async (tx) => {
    const principalRef = document(input.db, 'fakeBrokerTestPrincipals', input.uid);
    const orderRef = document(input.db, 'fakeBrokerTestOrders', input.orderId);
    const controlRef = document(input.db, 'fakeRefundBrokerControls', scopeKey);
    const [principal, order, control] = await Promise.all([tx.get(principalRef), tx.get(orderRef), tx.get(controlRef)]);
    if (!control.exists) tx.create(controlRef, {
      schemaVersion: 1, paymentScopeKey: scopeKey, mode: 'fake_only', frozen: false,
      epoch: 1, updatedAt: FieldValue.serverTimestamp(),
    });
    if (principal.exists && (principal.data()?.role !== input.role || principal.data()?.active !== true)) {
      throw new Error('FAKE_BROKER_PRINCIPAL_CONFLICT');
    }
    if (!principal.exists) tx.create(principalRef, { schemaVersion: 1, uid: input.uid, role: input.role, active: true });
    const ownerUid = input.ownerUid || input.uid;
    if (!order.exists && input.role === 'customer' && ownerUid !== input.uid) throw new Error('FAKE_BROKER_CUSTOMER_OWNER_MISMATCH');
    if (order.exists && (order.data()?.ownerUid !== ownerUid || order.data()?.paymentScopeKey !== scopeKey ||
        order.data()?.operationId !== input.operationId)) throw new Error('FAKE_BROKER_ORDER_CONFLICT');
    if (!order.exists) tx.create(orderRef, {
      schemaVersion: 1, orderId: input.orderId, ownerUid,
      paymentScopeKey: scopeKey, operationId: input.operationId,
    });
  });
}

/** Test fixture only. It mints a short-lived signed assertion after fixture authorization is stored. */
export async function mintFakeBrokerAssertionForTest(input: {
  actor: LedgerAuthorizationContext;
  uid: string;
  role: PrincipalRole;
  orderId: string;
  operationId: string;
  scope: PaymentScope;
  db: Db;
  lifetimeSeconds?: number;
}) {
  assertRefundLedgerEmulatorDb(input.db);
  requireHarness(input.actor);
  const scopeKey = paymentScopeKey(input.scope);
  const [principal, order, control] = await Promise.all([
    document(input.db, 'fakeBrokerTestPrincipals', input.uid).get(),
    document(input.db, 'fakeBrokerTestOrders', input.orderId).get(),
    document(input.db, 'fakeRefundBrokerControls', scopeKey).get(),
  ]);
  const lifetime = input.lifetimeSeconds ?? 120;
  if (!principal.exists || principal.data()?.role !== input.role || principal.data()?.active !== true ||
      !order.exists || (input.role === 'customer' && order.data()?.ownerUid !== input.uid) ||
      order.data()?.operationId !== input.operationId ||
      order.data()?.paymentScopeKey !== scopeKey || !control.exists || control.data()?.mode !== 'fake_only' ||
      control.data()?.frozen === true || !Number.isSafeInteger(control.data()?.epoch) ||
      !Number.isSafeInteger(lifetime) || lifetime < 1 || lifetime > MAX_ASSERTION_SECONDS) {
    throw new Error('FAKE_BROKER_ASSERTION_ISSUANCE_DENIED');
  }
  const now = Math.floor(Date.now() / 1000);
  const claims: AssertionClaims = {
    iss: ASSERTION_ISSUER, aud: ASSERTION_AUDIENCE, sub: input.uid, role: input.role,
    orderId: input.orderId, operationId: input.operationId, epoch: control.data()!.epoch,
    iat: now, exp: now + lifetime, jti: randomUUID(),
  };
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(claims));
  return `${header}.${body}.${sign(`${header}.${body}`)}`;
}

export type FakeDispatchResult =
  | { kind: 'provider_accepted' | 'submission_unknown' | 'reconciliation_required'; intentId: string; state: string; transactionAttempts?: number; fakeProviderPostCount: number }
  | { kind: 'already_applied'; intentId: string; state: string; transactionAttempts?: number; fakeProviderPostCount: number }
  | { kind: 'existing_intent'; intentId: string; state: string; transactionAttempts?: number; fakeProviderPostCount: number };

async function quarantineProcessedDispatchWithoutEvidence(input: {
  db: Db;
  operationId: string;
  intentId: string;
  providerResult: FakeProviderPostResult;
}) {
  const intentRef = document(input.db, 'fakeRefundDispatchIntents', input.intentId);
  const attemptId = sha256Canonical(['casaio-refund-attempt-v1', input.operationId]);
  const attemptRef = document(input.db, 'refundAttempts', attemptId);
  const operationRef = document(input.db, 'refundOperations', input.operationId);
  return input.db.runTransaction(async (tx) => {
    const [intentSnap, attemptSnap, operationSnap] = await Promise.all([
      tx.get(intentRef), tx.get(attemptRef), tx.get(operationRef),
    ]);
    if (!intentSnap.exists || !attemptSnap.exists || !operationSnap.exists) throw new Error('PROCESSED_DISPATCH_EVIDENCE_TARGET_MISSING');
    const intent = intentSnap.data()!;
    const operation = operationSnap.data()!;
    if (intent.intentId !== input.intentId || intent.operationId !== input.operationId ||
        attemptSnap.data()?.attemptId !== attemptId || attemptSnap.data()?.operationId !== input.operationId ||
        operation.operationId !== input.operationId || operation.paymentScopeKey !== intent.paymentScopeKey ||
        operation.casaioOrderId !== intent.orderId) throw new Error('PROCESSED_DISPATCH_EVIDENCE_IDENTITY_MISMATCH');
    if (operation.state !== 'processed' && operation.providerOutcome !== 'processed') return { kind: 'state_changed' as const };
    const accountRef = document(input.db, 'refundAccounts', String(intent.paymentScopeKey));
    const orderGuardRef = document(input.db, 'refundOrderCancellationGuards', orderCancellationGuardId(String(intent.orderId)));
    const reviewId = sha256Canonical(['casaio-fake-processed-without-evidence-v1', input.intentId, input.operationId]);
    const reviewRef = document(input.db, 'fakeRefundDispatchReviews', reviewId);
    const [accountSnap, orderGuardSnap, reviewSnap] = await Promise.all([
      tx.get(accountRef), tx.get(orderGuardRef), tx.get(reviewRef),
    ]);
    if (!accountSnap.exists) throw new Error('PROCESSED_DISPATCH_ACCOUNT_MISSING');
    const account = accountSnap.data()!;
    const responseEvidence = input.providerResult.kind === 'accepted' ? {
      status: 'accepted', refundId: input.providerResult.refundId, amountPaise: input.providerResult.amountPaise,
      currency: input.providerResult.currency,
    } : input.providerResult.kind === 'malformed' ? {
      status: 'malformed', refundId: input.providerResult.refundId || null,
      amountPaise: input.providerResult.amountPaise || null, currency: input.providerResult.currency || null,
    } : { status: 'unknown' };
    if (!reviewSnap.exists) tx.create(reviewRef, {
      schemaVersion: 1, reviewId, intentId: input.intentId, operationId: input.operationId,
      paymentScopeKey: intent.paymentScopeKey, orderId: intent.orderId,
      reviewKind: 'PROCESSED_OPERATION_WITHOUT_VERIFIABLE_PROVIDER_POSTING',
      operationProviderRefundKey: operation.providerRefundKey || null, providerResponse: responseEvidence,
      createdAt: FieldValue.serverTimestamp(),
    });
    tx.update(intentRef, { state: 'reconciliation_required', providerResult: responseEvidence,
      financialEvidenceObserved: false, reviewId, version: Number(intent.version || 1) + 1,
      updatedAt: FieldValue.serverTimestamp() });
    tx.update(attemptRef, { state: 'reconciliation_required',
      providerRefundId: input.providerResult.kind === 'accepted' ? input.providerResult.refundId : null,
      providerResponseStatus: input.providerResult.kind, reviewId, updatedAt: FieldValue.serverTimestamp() });
    tx.update(operationRef, { state: operation.state, providerOutcome: operation.providerOutcome,
      reconciliationState: 'open', updatedAt: FieldValue.serverTimestamp() });
    tx.update(accountRef, { reconciliationRequired: true, refundSubmissionsBlocked: true,
      invariantStatus: 'evidence_conflict', blockReasons: [...new Set([...(account.blockReasons || []), 'PROCESSED_OPERATION_WITHOUT_VERIFIABLE_POSTING'])],
      version: Number(account.version || 0) + 1, updatedAt: FieldValue.serverTimestamp() });
    if (orderGuardSnap.exists && orderGuardSnap.data()?.state !== 'reconciliation_required') {
      tx.update(orderGuardRef, { state: 'reconciliation_required', version: Number(orderGuardSnap.data()?.version || 0) + 1,
        lastTransitionEventId: reviewId, updatedAt: FieldValue.serverTimestamp() });
    }
    return { kind: 'evidence_conflict' as const };
  });
}

export async function submitFakeRefund(input: {
  assertion: string;
  db: Db;
  /** Test-only built-in fake behavior selector; never selects an adapter. */
  testOnlyProviderPlan?: 'accepted' | 'timeout' | 'throw' | 'malformed';
  /** Test-only crash point: durable authorization commits, but fake POST is not called. */
  testOnlyCrashBeforePost?: boolean;
  /** Test-only crash point after the fake POST resolves but before result persistence. */
  testOnlyCrashAfterPost?: boolean;
  /** Deterministic post-read barrier; test harness use only. */
  testOnlyAfterTransactionReads?: (attempt: number) => Promise<void>;
}): Promise<FakeDispatchResult> {
  assertRefundLedgerEmulatorDb(input.db);
  const claims = parseAssertion(input.assertion);
  const postBarrier = fakeBrokerTestPostBarriers.get(input.db);
  if (postBarrier) fakeBrokerTestPostBarriers.delete(input.db);
  const provider = new FakeOnlyRefundProvider(input.testOnlyProviderPlan ?? 'accepted', postBarrier);

  const operationId = claims.operationId;
  const attemptId = sha256Canonical(['casaio-refund-attempt-v1', operationId]);
  const intentId = sha256Canonical(['casaio-fake-refund-dispatch-intent-v1', operationId]);
  const intentRef = document(input.db, 'fakeRefundDispatchIntents', intentId);
  const attemptRef = document(input.db, 'refundAttempts', attemptId);
  const operationRef = document(input.db, 'refundOperations', operationId);
  const principalRef = document(input.db, 'fakeBrokerTestPrincipals', claims.sub);
  const orderRef = document(input.db, 'fakeBrokerTestOrders', claims.orderId);

  let transactionAttempts = 0;
  const authorization = await input.db.runTransaction(async (tx) => {
    transactionAttempts++;
    const [intent, attempt, operation, principal, order] = await Promise.all([
      tx.get(intentRef), tx.get(attemptRef), tx.get(operationRef), tx.get(principalRef), tx.get(orderRef),
    ]);
    if (input.testOnlyAfterTransactionReads) await input.testOnlyAfterTransactionReads(transactionAttempts);
    if (!principal.exists || principal.data()?.uid !== claims.sub || principal.data()?.active !== true ||
        principal.data()?.role !== claims.role ||
        !order.exists || order.data()?.orderId !== claims.orderId ||
        (claims.role === 'customer' && order.data()?.ownerUid !== claims.sub) ||
        order.data()?.operationId !== operationId || !operation.exists) {
      throw new Error('BROKER_AUTHORIZATION_OR_LEDGER_EVIDENCE_MISSING');
    }
    const op = operation.data()!;
    const trustedScope: PaymentScope = {
      provider: op.provider,
      merchantAccountNamespace: op.merchantAccountNamespace,
      environment: op.environment,
      paymentId: op.paymentId,
    };
    assertFakeTestScope(trustedScope);
    const scopeKey = paymentScopeKey(trustedScope);
    if (order.data()?.paymentScopeKey !== scopeKey) throw new Error('ORDER_PAYMENT_ASSOCIATION_INVALID');
    const captureRef = document(input.db, 'capturedPayments', scopeKey);
    const accountRef = document(input.db, 'refundAccounts', scopeKey);
    const controlRef = document(input.db, 'fakeRefundBrokerControls', scopeKey);
    const [capture, account, control] = await Promise.all([tx.get(captureRef), tx.get(accountRef), tx.get(controlRef)]);
    if (!capture.exists || !account.exists || !control.exists) throw new Error('BROKER_AUTHORIZATION_OR_LEDGER_EVIDENCE_MISSING');
    const cap = capture.data()!;
    const acct = account.data()!;
    const ctl = control.data()!;
    if (claims.epoch !== ctl.epoch) throw new Error('BROKER_ASSERTION_EPOCH_STALE');
    if (intent.exists) {
      const existing = intent.data()!;
      if (existing.schemaVersion !== 1 || existing.intentId !== intentId || existing.operationId !== operationId ||
          existing.paymentScopeKey !== scopeKey || existing.orderId !== claims.orderId) throw new Error('DISPATCH_INTENT_IDENTITY_CONFLICT');
      if (op.state === 'processed' && existing.state === 'provider_accepted') {
        return { kind: 'already_applied' as const, state: 'processed', intentId };
      }
      return { kind: 'existing_intent' as const, state: String(existing.state), intentId };
    }
    if (op.state === 'processed' || op.providerOutcome === 'processed') {
      return { kind: 'already_applied' as const, state: 'processed', intentId };
    }
    if (attempt.exists || op.submissionStartedAt || op.state !== 'reserved' || op.providerOutcome !== 'not_submitted') {
      throw new Error('EXISTING_SUBMISSION_STATE_REQUIRES_RECONCILIATION');
    }
    if (ctl.schemaVersion !== 1 || ctl.paymentScopeKey !== scopeKey || ctl.mode !== 'fake_only' ||
        ctl.frozen !== false || !Number.isSafeInteger(ctl.epoch) || ctl.epoch < 1) {
      throw new Error('BROKER_CONTROL_FROZEN_OR_DISABLED');
    }
    if (acct.schemaVersion !== 1 || acct.provider !== 'fake_test' || acct.paymentScopeKey !== scopeKey ||
        acct.merchantAccountNamespace !== trustedScope.merchantAccountNamespace || acct.environment !== trustedScope.environment ||
        acct.paymentId !== trustedScope.paymentId || acct.casaioOrderId !== claims.orderId || acct.currency !== 'INR' ||
        acct.refundSubmissionsBlocked !== true || acct.reconciliationRequired === true ||
        acct.invariantStatus !== 'healthy' || acct.overRefundPaise !== 0 ||
        !Number.isSafeInteger(acct.capturedAmountPaise) || !Number.isSafeInteger(acct.reservedAmountPaise) ||
        !Number.isSafeInteger(acct.processedAmountPaise) || !Number.isSafeInteger(acct.version) || acct.version < 1 ||
        acct.reservedAmountPaise < 0 || acct.processedAmountPaise < 0 ||
        acct.reservedAmountPaise + acct.processedAmountPaise > acct.capturedAmountPaise) {
      throw new Error('ACCOUNT_FROZEN_OR_INVALID');
    }
    if (cap.schemaVersion !== 1 || cap.provider !== trustedScope.provider ||
        cap.merchantAccountNamespace !== trustedScope.merchantAccountNamespace || cap.environment !== trustedScope.environment ||
        cap.paymentScopeKey !== scopeKey || cap.paymentId !== trustedScope.paymentId || cap.casaioOrderId !== claims.orderId ||
        cap.providerStatus !== 'captured' || cap.currency !== 'INR' || cap.amountPaise !== acct.capturedAmountPaise ||
        op.schemaVersion !== 1 || op.provider !== 'fake_test' || op.environment !== 'test' ||
        op.paymentScopeKey !== scopeKey || op.paymentId !== trustedScope.paymentId || op.casaioOrderId !== claims.orderId ||
        op.currency !== 'INR' || op.reservationMode !== 'child_set' || op.state !== 'reserved' ||
        op.authorizedAmountPaise <= 0 || !Number.isSafeInteger(op.authorizedAmountPaise) ||
        op.authorizedAmountPaise > acct.reservedAmountPaise || op.providerRefundKey || op.providerRefundId) {
      throw new Error('CAPTURE_OPERATION_ASSOCIATION_INVALID');
    }
    assertSafePaise(op.authorizedAmountPaise);
    if (op.authorizedAmountPaise + acct.processedAmountPaise > acct.capturedAmountPaise) throw new Error('REFUND_EXPOSURE_EXCEEDED');

    const manifestRef = document(input.db, 'refundAllocationManifests', String(op.allocationManifestId || ''));
    const orderManifestRef = document(input.db, 'refundOrderAllocationManifests', String(op.orderAllocationManifestId || ''));
    const cancellationGuardRef = document(input.db, 'refundOrderCancellationGuards', sha256Canonical(['casaio-refund-order-cancellation-guard-v1', claims.orderId]));
    const [manifest, orderManifest, orderGuard] = await Promise.all([tx.get(manifestRef), tx.get(orderManifestRef), tx.get(cancellationGuardRef)]);
    if (!manifest.exists || !orderManifest.exists || !orderGuard.exists) throw new Error('ALLOCATION_OR_ORDER_GUARD_MISSING');
    const m = manifest.data()!;
    const om = orderManifest.data()!;
    const og = orderGuard.data()!;
    if (m.schemaVersion !== 1 || m.operationId !== operationId || m.paymentScopeKey !== scopeKey ||
        m.casaioOrderId !== claims.orderId || m.reservationMode !== 'child_set' ||
        m.childReservationCount !== op.childReservationCount || m.childReservationSetHash !== op.childReservationSetHash ||
        m.amountPaise !== op.authorizedAmountPaise || !Array.isArray(m.entries) ||
        om.orderId !== claims.orderId || om.contentHash !== op.orderAllocationManifestHash ||
        og.orderId !== claims.orderId || og.paymentScopeKey !== scopeKey ||
        (op.operationType === 'cancellation_full' && (og.state !== 'cancellation_active' || og.activeFullCancellationOperationId !== operationId)) ||
        (op.operationType === 'return_partial' && (og.state !== 'partial_active' || og.activePartialClaimCount < 1))) {
      throw new Error('ALLOCATION_MANIFEST_OR_CANCELLATION_FENCE_INVALID');
    }
    const entries = m.entries as Array<Record<string, unknown>>;
    if (entries.length !== m.childReservationCount || entries.length < 1 || entries.length > 60) throw new Error('CHILD_SET_BOUND_INVALID');
    const childSet = buildChildSet(entries.map((entry) => ({
      orderItemId: String(entry.orderItemId), unitIndex: Number(entry.unitIndex),
      allocationId: String(entry.allocationId), componentSetHash: String(entry.componentSetHash),
      guardId: String(entry.guardId), generationId: String(entry.generationId),
      reservationId: String(entry.reservationId), amountPaise: Number(entry.amountPaise), currency: 'INR' as const,
    })));
    if (childSet.childReservationCount !== entries.length || childSet.amountPaise !== op.authorizedAmountPaise ||
        childSet.childReservationSetHash !== op.childReservationSetHash) throw new Error('CHILD_SET_IDENTITY_INVALID');

    const childRefs = entries.flatMap((entry) => [
      document(input.db, 'refundReservations', String(entry.reservationId)),
      document(input.db, 'refundAllocations', String(entry.allocationId)),
      document(input.db, 'refundUnitClaimGenerations', String(entry.generationId)),
      document(input.db, 'refundUnitClaimLifecycles', String(entry.generationId)),
      document(input.db, 'refundUnitGuards', String(entry.guardId)),
    ]);
    const childSnaps = await Promise.all(childRefs.map((ref) => tx.get(ref)));
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const [reservation, allocation, generation, lifecycle, guard] = childSnaps.slice(i * 5, i * 5 + 5).map((snap) => snap.data());
      if (!reservation || !allocation || !generation || !lifecycle || !guard ||
          reservation.state !== 'reserved' || reservation.remainingExposurePaise !== entry.amountPaise ||
          reservation.operationId !== operationId || reservation.paymentScopeKey !== scopeKey ||
          reservation.paymentId !== trustedScope.paymentId || reservation.casaioOrderId !== claims.orderId ||
          reservation.allocationId !== entry.allocationId || reservation.generationId !== entry.generationId ||
          allocation.operationId !== operationId || allocation.allocationId !== entry.allocationId ||
          allocation.paymentScopeKey !== scopeKey || allocation.casaioOrderId !== claims.orderId ||
          allocation.authorizedUnitRefundPaise !== entry.amountPaise || allocation.componentSetHash !== entry.componentSetHash ||
          generation.generationId !== entry.generationId || !Number.isSafeInteger(generation.generation) ||
          guard.generationCounter !== generation.generation || generation.operationId !== operationId || generation.paymentScopeKey !== scopeKey ||
          generation.paymentId !== trustedScope.paymentId || generation.orderItemId !== entry.orderItemId ||
          generation.unitIndex !== entry.unitIndex ||
          generation.reservationId !== entry.reservationId || generation.allocationId !== entry.allocationId ||
          generation.guardId !== entry.guardId || lifecycle.generationId !== entry.generationId ||
          lifecycle.state !== 'reserved' || lifecycle.operationId !== operationId ||
          guard.activeGenerationId !== entry.generationId || guard.currentGenerationId !== entry.generationId ||
          guard.currentOperationId !== operationId || guard.currentReservationId !== entry.reservationId ||
          guard.casaioOrderId !== claims.orderId || guard.orderItemId !== entry.orderItemId ||
          guard.unitIndex !== entry.unitIndex) throw new Error('CHILD_RESERVATION_OR_GENERATION_INVALID');
    }

    // Bound and validate all already-recorded payment-level processed facts before
    // authorizing another fake dispatch. The account document is also read in this
    // transaction; the foundation writers update it atomically with each fact/posting.
    const mappedQuery = input.db.collection('providerRefunds').where('paymentScopeKey', '==', scopeKey).limit(MAX_PROVIDER_FACTS_PER_PAYMENT + 1);
    const unallocatedQuery = input.db.collection('unallocatedProviderRefunds').where('paymentScopeKey', '==', scopeKey).limit(MAX_PROVIDER_FACTS_PER_PAYMENT + 1);
    const [mappedFacts, unallocatedFacts] = await Promise.all([tx.get(mappedQuery), tx.get(unallocatedQuery)]);
    if (mappedFacts.size + unallocatedFacts.size > MAX_PROVIDER_FACTS_PER_PAYMENT) throw new Error('PROVIDER_FACT_SET_OVER_BOUND');
    const postingChecks = [
      ...mappedFacts.docs.filter((fact) => fact.data().firstObservedStatus === 'processed' || Number(fact.data().processedAmountPaise || 0) > 0)
        .map((fact) => ({ fact: fact.data(), key: fact.id, collection: 'mapped' as const })),
      ...unallocatedFacts.docs.map((fact) => ({ fact: fact.data(), key: fact.id, collection: 'unallocated' as const })),
    ];
    const postingRefs = postingChecks.map((entry) => document(input.db, 'refundFinancialEvents', sha256Canonical([
      entry.collection === 'mapped' ? 'casaio-refund-posting-v1' : 'casaio-unallocated-provider-refund-posting-v1', entry.key,
    ])));
    const postingSnaps = await Promise.all(postingRefs.map((ref) => tx.get(ref)));
    const identityConflicts: typeof postingChecks = [];
    for (let i = 0; i < postingChecks.length; i++) {
      const { fact, key, collection } = postingChecks[i];
      const posting = postingSnaps[i].data();
      const expectedAmount = collection === 'mapped' ? fact.processedAmountPaise : fact.amountPaise;
      const expectedEventType = collection === 'mapped' ? 'refund_processed_posted' : 'unallocated_provider_refund_posted';
      const factIdentityValid = providerFactIdentityMatches(fact, key, trustedScope, scopeKey, claims.orderId, 'INR');
      const postingIdentityValid = providerPostingIdentityMatches({ posting, postingId: postingRefs[i].id,
        refundKey: key, refundId: fact.refundId, scope: trustedScope, scopeKey, orderId: claims.orderId,
        currency: 'INR', amountPaise: expectedAmount, eventType: expectedEventType });
      const statusAndLinkValid = collection === 'mapped'
        ? fact.postingEventId === postingRefs[i].id && Number.isSafeInteger(fact.processedAmountPaise) && fact.processedAmountPaise > 0
        : fact.providerRefundKey === key && fact.allocationStatus === 'unallocated' && fact.providerStatus === 'processed' &&
          Number.isSafeInteger(fact.amountPaise) && fact.amountPaise > 0;
      if (!postingSnaps[i].exists || !factIdentityValid || !postingIdentityValid || !statusAndLinkValid) {
        identityConflicts.push(postingChecks[i]);
      }
    }
    if (identityConflicts.length > 0) {
      const reviewRefs = identityConflicts.map(({ key, collection }) => document(input.db, 'fakeRefundDispatchReviews',
        sha256Canonical(['casaio-fake-broker-provider-identity-review-v1', scopeKey, collection, key])));
      const reviewSnaps = await Promise.all(reviewRefs.map((ref) => tx.get(ref)));
      const reason = 'PROVIDER_REFUND_IDENTITY_OR_POSTING_CONFLICT';
      for (let i = 0; i < identityConflicts.length; i++) {
        const { fact, key, collection } = identityConflicts[i];
        if (!reviewSnaps[i].exists) tx.create(reviewRefs[i], {
          schemaVersion: 1, reviewId: reviewRefs[i].id, paymentScopeKey: scopeKey,
          paymentId: trustedScope.paymentId, orderId: claims.orderId,
          providerRefundKey: key, sourceCollection: collection,
          expectedProvider: trustedScope.provider, expectedMerchantAccountNamespace: trustedScope.merchantAccountNamespace,
          expectedEnvironment: trustedScope.environment,
          observedProvider: fact.provider ?? null, observedMerchantAccountNamespace: fact.merchantAccountNamespace ?? null,
          observedEnvironment: fact.environment ?? null, observedPaymentScopeKey: fact.paymentScopeKey ?? null,
          observedPaymentId: fact.paymentId ?? null, observedOrderId: fact.casaioOrderId ?? null,
          observedRefundId: fact.refundId ?? null, observedCurrency: fact.currency ?? null,
          reviewKind: reason, createdAt: FieldValue.serverTimestamp(),
        });
      }
      tx.update(accountRef, {
        reconciliationRequired: true, refundSubmissionsBlocked: true, invariantStatus: 'evidence_conflict',
        blockReasons: [...new Set([...(acct.blockReasons || []), reason])],
        version: Number(acct.version || 0) + 1, updatedAt: FieldValue.serverTimestamp(),
      });
      if (og.state !== 'reconciliation_required') tx.update(cancellationGuardRef, {
        ...og, state: 'reconciliation_required', version: Number(og.version || 0) + 1,
        lastTransitionEventId: reviewRefs[0].id, updatedAt: FieldValue.serverTimestamp(),
      });
      return { kind: 'identity_conflict' as const };
    }

    const newIntent = {
      schemaVersion: 1, intentId, operationId, attemptId, orderId: claims.orderId,
      paymentScopeKey: scopeKey, paymentId: trustedScope.paymentId, amountPaise: op.authorizedAmountPaise,
      currency: 'INR', state: 'submission_started', authorizedEpoch: ctl.epoch,
      assertionSubject: claims.sub, assertionRole: claims.role, assertionJti: claims.jti,
      requestDigest: sha256Canonical(['casaio-fake-refund-request-v1', scopeKey, claims.orderId, operationId,
        trustedScope.paymentId, op.authorizedAmountPaise, 'INR']),
      workerFence: randomUUID(), createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    };
    tx.create(intentRef, newIntent);
    tx.create(attemptRef, {
      schemaVersion: 1, attemptId, operationId, paymentScopeKey: scopeKey, paymentId: trustedScope.paymentId,
      provider: 'fake_test', environment: 'test', amountPaise: op.authorizedAmountPaise, currency: 'INR',
      state: 'submission_started', submissionStartedAt: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp(),
    });
    tx.update(operationRef, {
      state: 'submission_unknown', providerOutcome: 'unknown', submissionStartedAt: FieldValue.serverTimestamp(),
      activeAttemptId: attemptId, updatedAt: FieldValue.serverTimestamp(),
    });
    return { kind: 'authorized' as const, intentId, workerFence: newIntent.workerFence,
      amountPaise: op.authorizedAmountPaise, paymentId: trustedScope.paymentId, orderId: claims.orderId,
      scope: trustedScope, scopeKey };
  });

  if (authorization.kind === 'identity_conflict') return {
    kind: 'reconciliation_required' as const, state: 'reconciliation_required', intentId,
    transactionAttempts, fakeProviderPostCount: 0,
  };
  if (authorization.kind !== 'authorized') return { ...authorization, transactionAttempts, fakeProviderPostCount: 0 };
  if (input.testOnlyCrashBeforePost) return { kind: 'submission_unknown', intentId, state: 'submission_started', transactionAttempts, fakeProviderPostCount: 0 };
  let providerResult: FakeProviderPostResult;
  try {
    providerResult = await provider.postRefund({
      paymentId: authorization.paymentId,
      orderId: authorization.orderId,
      operationId,
      intentId,
      idempotencyKey: sha256Canonical(['casaio-fake-refund-submit-key-v1', intentId,
        sha256Canonical(['casaio-fake-refund-request-v1', authorization.scopeKey, authorization.orderId, operationId,
          authorization.paymentId, authorization.amountPaise, 'INR'])]),
      amountPaise: authorization.amountPaise,
      currency: 'INR',
    });
  } catch {
    return { kind: 'submission_unknown', intentId, state: 'submission_started', transactionAttempts, fakeProviderPostCount: provider.postCount };
  }
  if (input.testOnlyCrashAfterPost) return { kind: 'submission_unknown', intentId, state: 'submission_started', transactionAttempts, fakeProviderPostCount: provider.postCount };

  const validAccepted = providerResult.kind === 'accepted' && /^fake_rfnd_[a-f0-9]{18}$/.test(providerResult.refundId) &&
    providerResult.amountPaise === authorization.amountPaise && providerResult.currency === 'INR';
  const malformed = providerResult.kind === 'malformed' ||
    (providerResult.kind === 'accepted' && !validAccepted);
  const nextState = malformed ? 'reconciliation_required' : providerResult.kind === 'accepted' ? 'provider_accepted' : 'submission_unknown';
  const responseRef = intentRef;
  const responseAccountRef = document(input.db, 'refundAccounts', authorization.scopeKey);
  const persisted = await input.db.runTransaction(async (tx) => {
    const [intent, attempt, operation, account] = await Promise.all([
      tx.get(responseRef), tx.get(attemptRef), tx.get(operationRef), tx.get(responseAccountRef),
    ]);
    if (!intent.exists || !attempt.exists || !operation.exists || !account.exists) throw new Error('DISPATCH_RESPONSE_TARGET_MISSING');
    const current = intent.data()!;
    const currentAttempt = attempt.data()!;
    const currentOperation = operation.data()!;
    const currentAccount = account.data()!;
    if (current.intentId !== intentId || current.operationId !== operationId || current.attemptId !== attemptId ||
        current.paymentScopeKey !== authorization.scopeKey || current.paymentId !== authorization.paymentId ||
        current.orderId !== authorization.orderId || current.amountPaise !== authorization.amountPaise ||
        currentAttempt.attemptId !== attemptId || currentAttempt.operationId !== operationId ||
        currentAttempt.paymentScopeKey !== authorization.scopeKey || currentAttempt.paymentId !== authorization.paymentId ||
        currentOperation.operationId !== operationId || currentOperation.paymentScopeKey !== authorization.scopeKey ||
        currentOperation.paymentId !== authorization.paymentId || currentOperation.casaioOrderId !== authorization.orderId ||
        currentAccount.paymentScopeKey !== authorization.scopeKey || currentAccount.paymentId !== authorization.paymentId ||
        currentAccount.casaioOrderId !== authorization.orderId) throw new Error('DISPATCH_RESPONSE_IDENTITY_CONFLICT');
    if (current.workerFence !== authorization.workerFence || current.state !== 'submission_started') {
      return { kind: 'superseded' as const };
    }

    const responseRefundKey = providerResult.kind === 'accepted' && validAccepted
      ? providerRefundKey(authorization.scope, providerResult.refundId) : undefined;
    const processedAlready = currentOperation.state === 'processed' || currentOperation.providerOutcome === 'processed';
    const terminalOrConflict = processedAlready ||
      ['failed_observed', 'reconciliation_required', 'released', 'cancelled', 'closed'].includes(String(currentOperation.state)) ||
      currentOperation.reconciliationState === 'open' || currentAccount.reconciliationRequired === true ||
      currentAccount.invariantStatus !== 'healthy';
    if (terminalOrConflict) {
      const responseMatchesProcessed = processedAlready && providerResult.kind === 'accepted' && validAccepted &&
        responseRefundKey === currentOperation.providerRefundKey &&
        providerResult.amountPaise === currentOperation.processedAmountPaise &&
        providerResult.currency === currentOperation.currency;
      if (processedAlready && (providerResult.kind === 'unknown' || responseMatchesProcessed)) {
        return { kind: 'processed_evidence' as const };
      }

      const reviewId = sha256Canonical(['casaio-fake-dispatch-response-conflict-v1', intentId,
        current.workerFence, currentOperation.state, providerResult.kind,
        providerResult.kind === 'accepted' || providerResult.kind === 'malformed' ? providerResult.refundId || null : null,
        providerResult.kind === 'accepted' || providerResult.kind === 'malformed' ? providerResult.amountPaise || null : null]);
      const reviewRef = document(input.db, 'fakeRefundDispatchReviews', reviewId);
      const orderGuardRef = document(input.db, 'refundOrderCancellationGuards',
        orderCancellationGuardId(authorization.orderId));
      const [review, orderGuard] = await Promise.all([tx.get(reviewRef), tx.get(orderGuardRef)]);
      const responseEvidence = providerResult.kind === 'accepted' ? {
        status: 'accepted', refundId: providerResult.refundId, amountPaise: providerResult.amountPaise, currency: providerResult.currency,
      } : providerResult.kind === 'malformed' ? {
        status: 'malformed', refundId: providerResult.refundId || null, amountPaise: providerResult.amountPaise || null,
        currency: providerResult.currency || null,
      } : { status: 'unknown' };
      if (!review.exists) tx.create(reviewRef, {
        schemaVersion: 1, reviewId, intentId, operationId, paymentScopeKey: authorization.scopeKey,
        orderId: authorization.orderId,
        reviewKind: processedAlready ? 'PROVIDER_RESPONSE_VS_PROCESSED_FACT' : 'PROVIDER_RESPONSE_VS_TERMINAL_STATE',
        priorOperationState: currentOperation.state, priorProviderOutcome: currentOperation.providerOutcome || null,
        priorProviderRefundKey: currentOperation.providerRefundKey || null, providerResponse: responseEvidence,
        createdAt: FieldValue.serverTimestamp(),
      });
      tx.update(responseRef, { state: 'reconciliation_required', providerResult: responseEvidence,
        providerRefundKey: responseRefundKey || null, reviewId, version: Number(current.version || 1) + 1,
        updatedAt: FieldValue.serverTimestamp() });
      tx.update(attemptRef, { state: 'reconciliation_required',
        providerRefundId: providerResult.kind === 'accepted' ? providerResult.refundId : null,
        providerResponseStatus: providerResult.kind, reviewId, updatedAt: FieldValue.serverTimestamp() });
      // Preserve the operation's already-terminal/conflicting state; only open reconciliation.
      tx.update(operationRef, { state: currentOperation.state, providerOutcome: currentOperation.providerOutcome,
        reconciliationState: 'open', updatedAt: FieldValue.serverTimestamp() });
      tx.update(responseAccountRef, { reconciliationRequired: true, refundSubmissionsBlocked: true,
        invariantStatus: 'evidence_conflict', blockReasons: [...new Set([...(currentAccount.blockReasons || []), 'FAKE_PROVIDER_RESPONSE_CONFLICT'])],
        version: Number(currentAccount.version || 0) + 1, updatedAt: FieldValue.serverTimestamp() });
      if (orderGuard.exists && orderGuard.data()?.state !== 'reconciliation_required') {
        tx.update(orderGuardRef, { state: 'reconciliation_required', version: Number(orderGuard.data()?.version || 0) + 1,
          lastTransitionEventId: reviewId, updatedAt: FieldValue.serverTimestamp() });
      }
      return { kind: 'conflict' as const };
    }
    if (currentOperation.state !== 'submission_unknown' || currentOperation.providerOutcome !== 'unknown' ||
        currentAttempt.state !== 'submission_started') throw new Error('DISPATCH_RESPONSE_TRANSITION_INVALID');
    tx.update(responseRef, {
      state: nextState,
      providerResult: providerResult.kind === 'accepted' && validAccepted ? {
        status: 'accepted', refundId: providerResult.refundId, amountPaise: providerResult.amountPaise, currency: 'INR',
      } : providerResult.kind === 'unknown' ? { status: 'unknown' } : { status: 'malformed' },
      providerRefundKey: providerResult.kind === 'accepted' && validAccepted ? providerRefundKey(authorization.scope, providerResult.refundId) : null,
      version: 2, updatedAt: FieldValue.serverTimestamp(),
    });
    tx.update(attemptRef, {
      state: nextState, providerRefundId: providerResult.kind === 'accepted' && validAccepted ? providerResult.refundId : null,
      providerResponseStatus: providerResult.kind === 'accepted' ? 'accepted' : providerResult.kind,
      updatedAt: FieldValue.serverTimestamp(),
    });
    tx.update(operationRef, {
      state: malformed ? 'reconciliation_required' : 'submission_unknown',
      providerOutcome: malformed ? 'conflicting' : providerResult.kind === 'accepted' ? 'pending' : 'unknown',
      ...(providerResult.kind === 'accepted' && validAccepted ? {
        providerRefundId: providerResult.refundId, providerRefundKey: providerRefundKey(authorization.scope, providerResult.refundId),
      } : {}),
      reconciliationState: malformed ? 'open' : operation.data()?.reconciliationState,
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (malformed) tx.update(responseAccountRef, {
      reconciliationRequired: true, invariantStatus: 'fake_provider_response_conflict',
      refundSubmissionsBlocked: true,
      blockReasons: [...new Set([...(currentAccount.blockReasons || []), 'FAKE_PROVIDER_RESPONSE_INVALID'])],
      version: Number(currentAccount.version || 0) + 1, updatedAt: FieldValue.serverTimestamp(),
    });
    return { kind: 'persisted' as const };
  });
  if (persisted.kind === 'processed_evidence') {
    const reconciled = await reconcileFakeDispatchIntentAfterEvidence({
      actor: INTERNAL_FAKE_BROKER_RECONCILER, operationId, db: input.db,
    });
    if (reconciled.kind === 'waiting_for_evidence') {
      await quarantineProcessedDispatchWithoutEvidence({ db: input.db, operationId, intentId, providerResult });
      return { kind: 'reconciliation_required', intentId, state: 'reconciliation_required', transactionAttempts,
        fakeProviderPostCount: provider.postCount };
    }
    if (reconciled.kind === 'evidence_conflict' || reconciled.kind === 'reconciliation_required') {
      return { kind: 'reconciliation_required', intentId, state: 'reconciliation_required', transactionAttempts,
        fakeProviderPostCount: provider.postCount };
    }
  }
  if (persisted.kind === 'superseded') return { kind: 'existing_intent', intentId, state: 'superseded', transactionAttempts, fakeProviderPostCount: provider.postCount };
  if (persisted.kind === 'conflict') return { kind: 'reconciliation_required', intentId, state: 'reconciliation_required', transactionAttempts, fakeProviderPostCount: provider.postCount };
  if (persisted.kind === 'processed_evidence') return { kind: 'already_applied', intentId, state: 'processed', transactionAttempts, fakeProviderPostCount: provider.postCount };
  return { kind: nextState === 'provider_accepted' ? 'provider_accepted' :
    nextState === 'reconciliation_required' ? 'reconciliation_required' : 'submission_unknown', intentId, state: nextState, transactionAttempts, fakeProviderPostCount: provider.postCount };
}

/**
 * Test-only coordinator reconciliation. It observes the existing fake ledger fact/posting;
 * it never creates, repairs, releases, or reassigns a financial effect.
 */
export async function reconcileFakeDispatchIntentAfterEvidence(input: {
  actor: LedgerAuthorizationContext;
  operationId: string;
  db: Db;
}) {
  assertRefundLedgerEmulatorDb(input.db);
  requireHarness(input.actor);
  const intentId = sha256Canonical(['casaio-fake-refund-dispatch-intent-v1', input.operationId]);
  const attemptId = sha256Canonical(['casaio-refund-attempt-v1', input.operationId]);
  const intentRef = document(input.db, 'fakeRefundDispatchIntents', intentId);
  const attemptRef = document(input.db, 'refundAttempts', attemptId);
  const operationRef = document(input.db, 'refundOperations', input.operationId);
  const intentOutsideTransaction = await intentRef.get();
  if (!intentOutsideTransaction.exists) throw new Error('FAKE_DISPATCH_RECONCILIATION_TARGET_MISSING');
  const paymentScopeKeyValue = String(intentOutsideTransaction.data()?.paymentScopeKey || '');
  const orderIdValue = String(intentOutsideTransaction.data()?.orderId || '');
  const reconciledAccountRef = document(input.db, 'refundAccounts', paymentScopeKeyValue);
  const orderGuardRef = document(input.db, 'refundOrderCancellationGuards', orderCancellationGuardId(orderIdValue));
  return input.db.runTransaction(async (tx) => {
    const [intentSnap, attemptSnap, operationSnap, accountSnap, orderGuardSnap] = await Promise.all([
      tx.get(intentRef), tx.get(attemptRef), tx.get(operationRef), tx.get(reconciledAccountRef), tx.get(orderGuardRef),
    ]);
    if (!intentSnap.exists || !attemptSnap.exists || !operationSnap.exists || !accountSnap.exists || !orderGuardSnap.exists) {
      throw new Error('FAKE_DISPATCH_RECONCILIATION_TARGET_MISSING');
    }
    const intent = intentSnap.data()!;
    const operation = operationSnap.data()!;
    if (intent.schemaVersion !== 1 || intent.intentId !== intentId || intent.operationId !== input.operationId ||
        intent.paymentScopeKey !== operation.paymentScopeKey || intent.orderId !== operation.casaioOrderId ||
        intent.paymentScopeKey !== paymentScopeKeyValue ||
        attemptSnap.data()?.operationId !== input.operationId || attemptSnap.data()?.attemptId !== attemptId) {
      throw new Error('FAKE_DISPATCH_RECONCILIATION_IDENTITY_MISMATCH');
    }
    const trustedScope: PaymentScope = {
      provider: operation.provider,
      merchantAccountNamespace: operation.merchantAccountNamespace,
      environment: operation.environment,
      paymentId: operation.paymentId,
    };
    const trustedScopeKey = safePaymentScopeKey(trustedScope);
    const operationRefundId = operation.providerRefundId;
    const intentRefundId = (intent.providerResult as { refundId?: unknown } | undefined)?.refundId;
    const attemptRefundId = attemptSnap.data()?.providerRefundId;
    const candidateRefundIds = [operationRefundId, intentRefundId, attemptRefundId].filter((value) => value !== undefined && value !== null);
    const providerRefundKeyValue = operation.providerRefundKey || intent.providerRefundKey;
    const expectedRefundKey = safeExpectedRefundKey(trustedScope, operationRefundId ?? intentRefundId ?? attemptRefundId);
    const parentIdentityValid = Boolean(trustedScopeKey && trustedScopeKey === intent.paymentScopeKey &&
      trustedScopeKey === operation.paymentScopeKey && trustedScopeKey === accountSnap.data()?.paymentScopeKey &&
      trustedScope.paymentId === intent.paymentId && trustedScope.paymentId === accountSnap.data()?.paymentId &&
      trustedScope.provider === accountSnap.data()?.provider &&
      trustedScope.merchantAccountNamespace === accountSnap.data()?.merchantAccountNamespace &&
      trustedScope.environment === accountSnap.data()?.environment &&
      operation.currency === intent.currency && intent.currency === 'INR' &&
      attemptSnap.data()?.paymentScopeKey === trustedScopeKey && attemptSnap.data()?.paymentId === trustedScope.paymentId &&
      attemptSnap.data()?.provider === trustedScope.provider && attemptSnap.data()?.environment === trustedScope.environment &&
      attemptSnap.data()?.currency === intent.currency &&
      accountSnap.data()?.casaioOrderId === intent.orderId && operation.casaioOrderId === intent.orderId &&
      candidateRefundIds.length > 0 && candidateRefundIds.every((value) => value === candidateRefundIds[0]) &&
      typeof providerRefundKeyValue === 'string' && /^[a-f0-9]{64}$/.test(providerRefundKeyValue) &&
      (!operation.providerRefundKey || !intent.providerRefundKey || operation.providerRefundKey === intent.providerRefundKey) &&
      providerRefundKeyValue === expectedRefundKey);
    const quarantineProviderIdentity = async (details: Record<string, unknown>) => {
      const reviewId = sha256Canonical(['casaio-fake-dispatch-provider-identity-review-v1', intentId,
        String(providerRefundKeyValue || 'missing')]);
      const reviewRef = document(input.db, 'fakeRefundDispatchReviews', reviewId);
      const reviewSnap = await tx.get(reviewRef);
      const account = accountSnap.data()!;
      const orderGuard = orderGuardSnap.data()!;
      const reason = 'PROVIDER_REFUND_IDENTITY_REQUIRES_RECONCILIATION';
      if (!reviewSnap.exists) tx.create(reviewRef, {
        schemaVersion: 1, reviewId, intentId, operationId: input.operationId,
        paymentScopeKey: intent.paymentScopeKey ?? null, orderId: intent.orderId ?? null,
        providerRefundKey: providerRefundKeyValue || null,
        expectedProvider: trustedScope.provider ?? null,
        expectedMerchantAccountNamespace: trustedScope.merchantAccountNamespace ?? null,
        expectedEnvironment: trustedScope.environment ?? null,
        expectedPaymentScopeKey: trustedScopeKey,
        expectedPaymentId: trustedScope.paymentId ?? null,
        expectedRefundId: operationRefundId ?? intentRefundId ?? attemptRefundId ?? null,
        observedOperationRefundKey: operation.providerRefundKey ?? null,
        observedIntentRefundKey: intent.providerRefundKey ?? null,
        observedOperationRefundId: operationRefundId ?? null,
        observedIntentRefundId: intentRefundId ?? null,
        observedAttemptRefundId: attemptRefundId ?? null,
        details, reviewKind: reason, createdAt: FieldValue.serverTimestamp(),
      });
      if (account.reconciliationRequired !== true || account.invariantStatus !== 'evidence_conflict' ||
          !(account.blockReasons || []).includes(reason)) tx.update(reconciledAccountRef, {
        reconciliationRequired: true, refundSubmissionsBlocked: true, invariantStatus: 'evidence_conflict',
        blockReasons: [...new Set([...(account.blockReasons || []), reason])],
        version: Number(account.version || 0) + 1, updatedAt: FieldValue.serverTimestamp(),
      });
      if (orderGuard.state !== 'reconciliation_required') tx.update(orderGuardRef, {
        ...orderGuard, state: 'reconciliation_required', version: Number(orderGuard.version || 0) + 1,
        lastTransitionEventId: reviewId, updatedAt: FieldValue.serverTimestamp(),
      });
      if (intent.state !== 'reconciliation_required') tx.update(intentRef, {
        state: 'reconciliation_required', financialEvidenceObserved: false,
        reviewId, version: Number(intent.version || 1) + 1, updatedAt: FieldValue.serverTimestamp(),
      });
      if (attemptSnap.data()?.state !== 'reconciliation_required') tx.update(attemptRef, {
        state: 'reconciliation_required', reviewId, updatedAt: FieldValue.serverTimestamp(),
      });
      if (operation.state !== 'processed' || operation.reconciliationState !== 'open') tx.update(operationRef, {
        state: operation.state === 'processed' ? 'processed' : 'reconciliation_required',
        ...(operation.providerOutcome === 'processed' ? { providerOutcome: 'processed' } : {}),
        reconciliationState: 'open', updatedAt: FieldValue.serverTimestamp(),
      });
      return { kind: 'evidence_conflict' as const, state: 'reconciliation_required' };
    };
    if (!parentIdentityValid) return quarantineProviderIdentity({ reason: 'persisted_provider_identity_missing_or_inconsistent' });
    const mappedFactRef = document(input.db, 'providerRefunds', providerRefundKeyValue);
    const unallocatedFactRef = document(input.db, 'unallocatedProviderRefunds', providerRefundKeyValue);
    const mappedPostingId = sha256Canonical(['casaio-refund-posting-v1', providerRefundKeyValue]);
    const unallocatedPostingId = sha256Canonical(['casaio-unallocated-provider-refund-posting-v1', providerRefundKeyValue]);
    const mappedPostingRef = document(input.db, 'refundFinancialEvents', mappedPostingId);
    const unallocatedPostingRef = document(input.db, 'refundFinancialEvents', unallocatedPostingId);
    const [mappedFact, unallocatedFact, mappedPosting, unallocatedPosting] = await Promise.all([
      tx.get(mappedFactRef), tx.get(unallocatedFactRef), tx.get(mappedPostingRef), tx.get(unallocatedPostingRef),
    ]);
    const mapped = mappedFact.data();
    const unallocated = unallocatedFact.data();
    const posting = mappedPosting.data();
    const unallocatedPost = unallocatedPosting.data();
    const commonIdentity = (fact: Record<string, unknown> | undefined) => providerFactIdentityMatches(
      fact, providerRefundKeyValue, trustedScope, trustedScopeKey!, intent.orderId, intent.currency);
    const mappedVerified = Boolean(mappedFact.exists && mappedPosting.exists && commonIdentity(mapped) && posting &&
      ['processed', 'failed'].includes(String(mapped?.firstObservedStatus)) && mapped?.postingEventId === mappedPostingId &&
      Number.isSafeInteger(mapped.processedAmountPaise) && mapped.processedAmountPaise > 0 &&
      mapped.refundId === operationRefundId &&
      providerPostingIdentityMatches({ posting, postingId: mappedPostingId, refundKey: providerRefundKeyValue,
        refundId: operationRefundId, scope: trustedScope, scopeKey: trustedScopeKey!, orderId: intent.orderId,
        currency: intent.currency, amountPaise: mapped.processedAmountPaise, eventType: 'refund_processed_posted' }));
    const unallocatedVerified = Boolean(unallocatedFact.exists && unallocatedPosting.exists && commonIdentity(unallocated) && unallocatedPost &&
      unallocated?.providerStatus === 'processed' && unallocated?.allocationStatus === 'unallocated' &&
      unallocated.providerRefundKey === providerRefundKeyValue && unallocated.refundId === operationRefundId &&
      Number.isSafeInteger(unallocated.amountPaise) && unallocated.amountPaise > 0 &&
      providerPostingIdentityMatches({ posting: unallocatedPost, postingId: unallocatedPostingId,
        refundKey: providerRefundKeyValue, refundId: operationRefundId, scope: trustedScope, scopeKey: trustedScopeKey!,
        orderId: intent.orderId, currency: intent.currency, amountPaise: unallocated.amountPaise,
        eventType: 'unallocated_provider_refund_posted' }));
    const anyEvidence = mappedFact.exists || unallocatedFact.exists || mappedPosting.exists || unallocatedPosting.exists;
    if (!anyEvidence) return { kind: 'waiting_for_evidence' as const, state: intent.state };
    if (mappedVerified === unallocatedVerified) {
      return quarantineProviderIdentity({ reason: 'provider_fact_or_posting_mismatch',
        mappedFactPresent: mappedFact.exists, mappedPostingPresent: mappedPosting.exists,
        unallocatedFactPresent: unallocatedFact.exists, unallocatedPostingPresent: unallocatedPosting.exists,
        mappedFactRefundId: mapped?.refundId ?? null, unallocatedFactRefundId: unallocated?.refundId ?? null });
    }
    if (operation.providerOutcome !== 'processed' ||
        !['processed', 'reconciliation_required'].includes(operation.state)) {
      return { kind: 'waiting_for_evidence' as const, state: intent.state };
    }
    const nextState = operation.state === 'processed' ? 'processed' : 'reconciliation_required';
    tx.update(intentRef, {
      state: nextState, financialEvidenceObserved: true,
      providerRefundKey: providerRefundKeyValue, version: Number(intent.version || 1) + 1,
      updatedAt: FieldValue.serverTimestamp(),
    });
    tx.update(attemptRef, { state: nextState, providerRefundKey: providerRefundKeyValue, updatedAt: FieldValue.serverTimestamp() });
    return { kind: nextState as 'processed' | 'reconciliation_required', state: nextState };
  });
}

/** Persist a freeze/epoch transition for deterministic tests; never clears an existing freeze. */
export async function freezeFakeRefundAccountForTest(input: {
  actor: LedgerAuthorizationContext;
  scope: PaymentScope;
  db: Db;
  advanceEpoch?: boolean;
}) {
  assertRefundLedgerEmulatorDb(input.db);
  requireHarness(input.actor);
  const scopeKey = paymentScopeKey(input.scope);
  const controlRef = document(input.db, 'fakeRefundBrokerControls', scopeKey);
  const accountRef = document(input.db, 'refundAccounts', scopeKey);
  await input.db.runTransaction(async (tx) => {
    const [control, account] = await Promise.all([tx.get(controlRef), tx.get(accountRef)]);
    if (!control.exists || !account.exists) throw new Error('FAKE_BROKER_FREEZE_TARGET_MISSING');
    tx.update(controlRef, { frozen: true, mode: 'disabled', epoch: control.data()!.epoch + (input.advanceEpoch ? 1 : 0), updatedAt: FieldValue.serverTimestamp() });
    tx.update(accountRef, {
      reconciliationRequired: true, invariantStatus: 'manual_reconciliation_required',
      blockReasons: [...new Set([...(account.data()?.blockReasons || []), 'TEST_FREEZE'])],
      version: account.data()!.version + 1, updatedAt: FieldValue.serverTimestamp(),
    });
  });
}
