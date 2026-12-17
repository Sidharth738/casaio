import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { assertFails, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';

const PROJECT_ID = 'demo-casaio-rules';
const FIRESTORE_HOST = process.env.CASAIO_REFUND_LEDGER_TEST_FIRESTORE_HOST || '127.0.0.1:18080';
const COLLECTIONS = [
  'capturedPayments', 'refundAccounts', 'refundOperations', 'refundAllocations',
  'refundAllocationManifests', 'refundOrderAllocationManifests', 'refundOrderCancellationGuards',
  'refundReservations', 'refundUnitGuards',
  'refundUnitClaimGenerations', 'refundUnitClaimLifecycles', 'refundAttempts',
  'providerRefunds', 'unallocatedProviderRefunds', 'refundFinancialEvents', 'refundWebhookDeliveries',
  'fakeRefundBrokerControls', 'fakeRefundDispatchIntents', 'fakeRefundDispatchReviews',
  'fakeBrokerTestPrincipals', 'fakeBrokerTestOrders',
];

let testEnv;

before(async () => {
  if (process.env.NODE_ENV === 'production' || process.env.FIREBASE_PROJECT_ID !== PROJECT_ID ||
      process.env.FIRESTORE_EMULATOR_HOST !== FIRESTORE_HOST) {
    throw new Error('Ledger rules tests require only the local demo Firestore emulator.');
  }
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8') },
  });
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    for (const collection of COLLECTIONS) {
      await setDoc(doc(firestore, collection, `rules-test-${collection}`), { private: true });
    }
  });
});

after(async () => testEnv?.cleanup());

test('browser Firestore denies reads and writes to every refund-ledger collection for all user roles', async () => {
  for (const uid of [undefined, 'customer-test', 'seller-test', 'admin-test']) {
    const db = uid ? testEnv.authenticatedContext(uid, { role: uid.split('-')[0] }).firestore()
      : testEnv.unauthenticatedContext().firestore();
    for (const collection of COLLECTIONS) {
      const ledgerDoc = doc(db, collection, `rules-test-${collection}`);
      await assertFails(getDoc(ledgerDoc), `${uid || 'anonymous'} read ${collection}`);
      await assertFails(setDoc(ledgerDoc, { attempted: true }), `${uid || 'anonymous'} write ${collection}`);
    }
  }
});

