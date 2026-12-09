import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';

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
const { getServerUser } = await import('@/lib/firebase/server-auth');
Module._resolveFilename = originalResolveFilename;

let acceptance;
let userProfile;
beforeEach(() => {
  mock.restoreAll();
  acceptance = { termsVersion: '2026-12-02', privacyVersion: '2026-12-02' };
  userProfile = { role: 'customer', status: 'active' };
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: 'protected-user', email: 'user@example.test' }));
  mock.method(adminDb, 'collection', (collection) => ({
    doc: () => ({
      get: async () => collection === 'users'
        ? { exists: true, data: () => userProfile }
        : { exists: Boolean(acceptance), data: () => acceptance },
    }),
  }));
});

const request = { cookies: { get: (name) => name === 'casaio_session' ? { value: 'verified-session-cookie' } : undefined } };

test('server protected routes reject a session without policy acceptance', async () => {
  acceptance = undefined;
  assert.equal(await getServerUser(request), null);
});

test('server protected routes reject acceptance for outdated policy revisions', async () => {
  acceptance = { termsVersion: 'old', privacyVersion: '2026-12-02' };
  assert.equal(await getServerUser(request), null);
});

test('server protected routes allow a current acceptance record', async () => {
  assert.deepEqual(await getServerUser(request), {
    uid: 'protected-user',
    email: 'user@example.test',
    role: 'customer',
  });
});

test('server protected routes reject privileged profiles without an active status', async () => {
  userProfile = { role: 'admin' };
  assert.equal(await getServerUser(request), null);

  userProfile = { role: 'admin', status: 'unknown' };
  assert.equal(await getServerUser(request), null);
});
