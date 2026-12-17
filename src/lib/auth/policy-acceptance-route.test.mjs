import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';
import { FieldValue } from 'firebase-admin/firestore';

Object.assign(process.env, {
  NODE_ENV: 'development',
  NEXT_PUBLIC_CASAIO_FIREBASE_EMULATORS: 'true',
  FIREBASE_PROJECT_ID: 'demo-casaio-rules',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-casaio-rules',
  GCLOUD_PROJECT: 'demo-casaio-rules',
  GOOGLE_CLOUD_PROJECT: 'demo-casaio-rules',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:18080',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
  STORAGE_EMULATOR_HOST: 'http://127.0.0.1:9199',
});

const { adminAuth, adminDb } = await import('@/lib/firebase/admin');
const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const { POST } = await import('@/app/api/auth/policy-acceptance/route');
Module._resolveFilename = originalResolveFilename;

let provider;
let records;
let profiles;
let writes;
let verifyError;
let transactionError;
let failProfileWrite;
let acceptanceRef;
let userRef;
let transactionQueue;
const timestampSentinel = { serverTimestamp: true };

function request(body) {
  return new Request('http://localhost/api/auth/policy-acceptance', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mock.restoreAll();
  provider = 'password';
  records = new Map();
  profiles = new Map();
  profiles.set('users/synthetic-user-123', {
    uid: 'synthetic-user-123',
    email: 'synthetic@example.test',
    displayName: 'Existing Synthetic User',
    role: 'customer',
    status: 'active',
    unrelatedProfileField: 'preserved',
  });
  writes = [];
  verifyError = undefined;
  transactionError = undefined;
  failProfileWrite = false;
  acceptanceRef = undefined;
  userRef = undefined;
  transactionQueue = Promise.resolve();

  mock.method(adminAuth, 'verifyIdToken', async (idToken) => {
    if (verifyError) throw verifyError;
    return {
      uid: 'synthetic-user-123',
      email: 'synthetic@example.test',
      name: 'Synthetic Customer',
      picture: 'https://example.test/avatar.png',
      firebase: { sign_in_provider: provider },
      idToken,
    };
  });
  mock.method(FieldValue, 'serverTimestamp', () => timestampSentinel);
  mock.method(adminDb, 'collection', (collection) => ({
    doc: (id) => {
      const ref = { collection, id };
      if (collection === 'policyAcceptances') acceptanceRef = ref;
      if (collection === 'users') userRef = ref;
      return ref;
    },
  }));
  mock.method(adminDb, 'runTransaction', async (operation) => {
    if (transactionError) throw transactionError;
    let release;
    const previous = transactionQueue;
    transactionQueue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      const staged = [];
      const result = await operation({
        get: async (ref) => {
          const value = ref.collection === 'policyAcceptances'
            ? records.get(`${ref.collection}/${ref.id}`)
            : profiles.get(`${ref.collection}/${ref.id}`);
          return { exists: value !== undefined, data: () => value };
        },
        create: (ref, data) => {
          if (ref.collection === 'users' && failProfileWrite) throw new Error('profile write failed');
          staged.push({ type: 'create', ref, data: structuredClone(data) });
        },
        set: (ref, data) => {
          staged.push({ type: 'set', ref, data: structuredClone(data) });
        },
        update: (ref, data) => {
          if (ref.collection === 'users' && failProfileWrite) throw new Error('profile write failed');
          staged.push({ type: 'update', ref, data: structuredClone(data) });
        },
      });
      for (const write of staged) {
        const key = `${write.ref.collection}/${write.ref.id}`;
        const target = write.ref.collection === 'policyAcceptances' ? records : profiles;
        const committedData = structuredClone(write.data);
        if (committedData.acceptedAt?.serverTimestamp) {
          committedData.acceptedAt = new Date('2026-12-02T00:00:00.000Z');
        }
        if (write.type === 'update') target.set(key, { ...target.get(key), ...committedData });
        else target.set(key, committedData);
        writes.push({ ...write, ref: undefined });
      }
      return result;
    } finally {
      release();
    }
  });
});

for (const [method, authProvider] of [['email_password', 'password'], ['google', 'google.com']]) {
  test(`records versioned ${method} acceptance with server timestamp`, async () => {
    provider = authProvider;
    const response = await POST(request({ idToken: 'synthetic-valid-id-token', method }));
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(body, { success: true });
    assert.equal(acceptanceRef.collection, 'policyAcceptances');
    assert.match(acceptanceRef.id, /^synthetic-user-123__terms-2026-12-02__privacy-2026-12-02$/);
    assert.equal(userRef.collection, 'users');
    assert.equal(writes.length, 2);
    assert.deepEqual(writes.find((write) => write.type === 'set')?.data, {
      uid: 'synthetic-user-123',
      termsVersion: '2026-12-02',
      privacyVersion: '2026-12-02',
      acceptedAt: { serverTimestamp: true },
      method,
    });
    assert.deepEqual(profiles.get(`users/${userRef.id}`).policyAcceptance, {
      termsVersion: '2026-12-02',
      privacyVersion: '2026-12-02',
    });
    assert.equal(profiles.get(`users/${userRef.id}`).role, 'customer');
    assert.equal(profiles.get(`users/${userRef.id}`).unrelatedProfileField, 'preserved');
  });
}

test('does not store acceptance when claimed method differs from the Firebase provider', async () => {
  provider = 'password';
  const response = await POST(request({ idToken: 'synthetic-valid-id-token', method: 'google' }));
  assert.equal(response.status, 403);
  assert.equal(writes.length, 0);
});

test('does not store acceptance when token verification fails', async () => {
  verifyError = new Error('synthetic verification failure');
  const response = await POST(request({ idToken: 'synthetic-valid-id-token', method: 'email_password' }));
  assert.equal(response.status, 503);
  assert.equal(writes.length, 0);
});

test('returns an error instead of reporting success when Firestore cannot save acceptance', async () => {
  transactionError = new Error('synthetic Firestore failure');
  const response = await POST(request({ idToken: 'synthetic-valid-id-token', method: 'email_password' }));
  assert.equal(response.status, 503);
  assert.equal(writes.length, 0);
});

test('a failed profile mirror write leaves neither document changed', async () => {
  failProfileWrite = true;
  const response = await POST(request({ idToken: 'synthetic-valid-id-token', method: 'email_password' }));

  assert.equal(response.status, 503);
  assert.equal(records.size, 0);
  assert.equal(profiles.size, 1);
  assert.equal(profiles.get('users/synthetic-user-123').policyAcceptance, undefined);
  assert.equal(writes.length, 0);
});

test('acceptance can be recorded before the verified session bootstraps a missing profile', async () => {
  profiles.clear();
  const response = await POST(request({ idToken: 'synthetic-valid-id-token', method: 'email_password' }));

  assert.equal(response.status, 200);
  assert.equal(records.size, 1);
  assert.equal(profiles.size, 0);
});

test('the same account can recover after a failed write and receive the current acceptance record', async () => {
  const body = { idToken: 'synthetic-valid-id-token', method: 'email_password' };
  transactionError = new Error('first write failed');
  assert.equal((await POST(request(body))).status, 503);
  transactionError = undefined;

  const recovery = await POST(request(body));
  assert.equal(recovery.status, 200);
  assert.equal(writes.length, 2);
  assert.equal(records.size, 1);
  assert.equal(profiles.size, 1);
  assert.deepEqual(writes.find((write) => write.type === 'set')?.data, {
    uid: 'synthetic-user-123',
    termsVersion: '2026-12-02',
    privacyVersion: '2026-12-02',
    acceptedAt: { serverTimestamp: true },
    method: 'email_password',
  });
});

test('repeated submission for the same account and policy revisions is idempotent', async () => {
  const body = { idToken: 'synthetic-valid-id-token', method: 'email_password' };
  assert.equal((await POST(request(body))).status, 200);
  const firstWrites = writes.length;
  assert.equal((await POST(request(body))).status, 200);
  assert.equal(writes.length, firstWrites);
});

test('an existing acceptance record gains its mirror without replacing unrelated profile data', async () => {
  records.set(`policyAcceptances/${acceptanceRef?.id || 'synthetic-user-123__terms-2026-12-02__privacy-2026-12-02'}`, {
    uid: 'synthetic-user-123',
    termsVersion: '2026-12-02',
    privacyVersion: '2026-12-02',
    acceptedAt: { toDate: () => new Date('2026-12-02T00:00:00.000Z') },
    method: 'google',
  });
  profiles.set('users/synthetic-user-123', {
    uid: 'synthetic-user-123',
    role: 'seller',
    status: 'active',
    unrelatedProfileField: 'preserved',
  });

  const response = await POST(request({ idToken: 'synthetic-valid-id-token', method: 'email_password' }));

  assert.equal(response.status, 200);
  assert.equal(records.size, 1);
  assert.equal(writes.length, 1);
  assert.deepEqual(profiles.get('users/synthetic-user-123'), {
    uid: 'synthetic-user-123',
    role: 'seller',
    status: 'active',
    unrelatedProfileField: 'preserved',
    policyAcceptance: { termsVersion: '2026-12-02', privacyVersion: '2026-12-02' },
  });
});
