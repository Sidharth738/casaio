import 'server-only';

import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { generateKeyPairSync } from 'node:crypto';
import { resolveFirebaseEmulatorConfiguration } from '@/lib/firebase/emulator-config-core';

const APP_NAME = 'casaio-refund-ledger-demo-only';
const PROJECT_ID = 'demo-casaio-rules';
const FIRESTORE_HOST = '127.0.0.1:18080';
const ISOLATED_TEST_HOST = '127.0.0.1:28080';
const authorizedClients = new WeakSet<object>();
let authorizedDb: Firestore | undefined;
let authorizedProjectId: string | undefined;

function assertExplicitDemoConfiguration() {
  const requestedHost = process.env.CASAIO_REFUND_LEDGER_TEST_FIRESTORE_HOST?.trim() || FIRESTORE_HOST;
  if (![FIRESTORE_HOST, ISOLATED_TEST_HOST].includes(requestedHost) ||
      process.env.FIRESTORE_EMULATOR_HOST !== requestedHost) {
    throw new Error('REFUND_LEDGER_REQUIRES_AN_APPROVED_LOOPBACK_EMULATOR_HOST');
  }
  const config = resolveFirebaseEmulatorConfiguration({
    NODE_ENV: process.env.NODE_ENV,
    NEXT_PUBLIC_CASAIO_FIREBASE_EMULATORS: process.env.NEXT_PUBLIC_CASAIO_FIREBASE_EMULATORS,
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
    GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
    GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
    // The core app emulator configuration keeps the default fixed endpoint. The ledger
    // test-only alternate is separately allowlisted above and remains loopback/demo-only.
    FIRESTORE_EMULATOR_HOST: FIRESTORE_HOST,
    FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST,
    FIREBASE_STORAGE_EMULATOR_HOST: process.env.FIREBASE_STORAGE_EMULATOR_HOST,
    STORAGE_EMULATOR_HOST: process.env.STORAGE_EMULATOR_HOST,
  });

  const projectIds = [process.env.FIREBASE_PROJECT_ID, process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
    process.env.GCLOUD_PROJECT, process.env.GOOGLE_CLOUD_PROJECT];
  if (!config.enabled || config.projectId !== PROJECT_ID || config.firestoreHost !== FIRESTORE_HOST ||
      projectIds.some((value) => value !== PROJECT_ID) || process.env.FIRESTORE_EMULATOR_HOST !== requestedHost) {
    throw new Error('REFUND_LEDGER_REQUIRES_EXPLICIT_DEMO_FIRESTORE_CONFIGURATION');
  }

  const credentialSources = ['FIREBASE_CONFIG', 'GOOGLE_APPLICATION_CREDENTIALS', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY'];
  if (credentialSources.some((key) => Boolean(process.env[key]?.trim()))) {
    throw new Error('REFUND_LEDGER_REFUSES_EXTERNAL_FIREBASE_CREDENTIALS');
  }
  return { ...config, firestoreHost: requestedHost };
}

/** Creates only a named, synthetic-credential Firestore client pinned to the loopback demo emulator. */
export function getRefundLedgerEmulatorDb(): Firestore {
  const config = assertExplicitDemoConfiguration();
  if (authorizedDb) return authorizedDb;

  if (getApps().some((app) => app.name === APP_NAME)) {
    throw new Error('REFUND_LEDGER_EMULATOR_APP_ALREADY_EXISTS_UNVERIFIED');
  }

  process.env.FIRESTORE_EMULATOR_HOST = config.firestoreHost;
  const app = initializeApp({
    projectId: PROJECT_ID,
    credential: cert({
      projectId: PROJECT_ID,
      clientEmail: 'refund-ledger-emulator@demo-casaio-rules.invalid',
      privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 })
        .privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    }),
  }, APP_NAME);
  if (app.options.projectId !== PROJECT_ID) throw new Error('REFUND_LEDGER_FIRESTORE_PROJECT_MISMATCH');

  const db = getFirestore(app);
  authorizedProjectId = app.options.projectId;
  authorizedClients.add(db);
  authorizedDb = db;
  return db;
}

/** Checks object identity against the client constructed by this module, not a caller boolean. */
export function assertRefundLedgerEmulatorDb(db: unknown): asserts db is Firestore {
  assertExplicitDemoConfiguration();
  if (!db || typeof db !== 'object' || !authorizedClients.has(db) || db !== authorizedDb) {
    throw new Error('REFUND_LEDGER_DATABASE_CLIENT_NOT_AUTHORIZED');
  }
  if (authorizedProjectId !== PROJECT_ID) {
    throw new Error('REFUND_LEDGER_FIRESTORE_PROJECT_MISMATCH');
  }
}
