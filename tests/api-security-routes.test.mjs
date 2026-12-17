import assert from 'node:assert/strict';
import test, { afterEach, beforeEach, mock } from 'node:test';
import Module from 'node:module';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';
import { CURRENT_POLICY_VERSIONS, getPolicyAcceptanceDocumentId } from '@/lib/auth/policy-acceptance';

Object.assign(process.env, {
  NODE_ENV: 'test',
  FIREBASE_PROJECT_ID: 'demo-casaio-rules',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-casaio-rules',
});

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const { adminAuth, adminDb } = await import('@/lib/firebase/admin');
const { GET: mediaGet } = await import('@/app/api/telegram/media/route');
const { POST: uploadPost } = await import('@/app/api/telegram/upload/route');
const { POST: contactPost } = await import('@/app/api/contact/route');
Module._resolveFilename = originalResolveFilename;

let currentUser;
let products;
let fetchCalls;

function mediaRequest(fileId, session = 'session', productId) {
  const searchParams = new URLSearchParams(fileId ? { fileId } : {});
  if (productId) searchParams.set('productId', productId);
  return {
    nextUrl: { searchParams },
    cookies: { get: (name) => name === 'casaio_session' && session ? { value: session } : undefined },
  };
}

function routeRequest(body, headers = {}) {
  return new NextRequest('http://example.test/api', { method: 'POST', headers, body });
}

function uploadRequest(file, session = 'session') {
  const form = new FormData();
  form.append('file', file);
  return new NextRequest('http://example.test/api/telegram/upload', {
    method: 'POST',
    headers: session ? { cookie: `casaio_session=${session}` } : undefined,
    body: form,
  });
}

beforeEach(() => {
  mock.restoreAll();
  currentUser = null;
  products = [
    { id: 'draft-product', sellerId: 'seller-one', status: 'draft', images: [{ path: 'linked-seller-media' }] },
    { id: 'active-product', sellerId: 'seller-two', status: 'active', images: [{ path: 'linked-other-media' }] },
  ];
  fetchCalls = [];
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_CHAT_ID = 'test-chat';
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: currentUser?.uid || 'unknown', email: 'test@example.invalid' }));
  mock.method(adminDb, 'collection', (name) => name === 'policyAcceptances'
    ? ({ doc: (id) => ({ get: async () => ({
        exists: Boolean(currentUser) && id === getPolicyAcceptanceDocumentId(currentUser.uid),
        data: () => ({
          termsVersion: CURRENT_POLICY_VERSIONS.terms,
          privacyVersion: CURRENT_POLICY_VERSIONS.privacy,
        }),
      }) }) })
    : ({
    doc: (id) => ({
      get: async () => {
        if (name === 'products') {
          const product = products.find((item) => item.id === id);
          return { exists: Boolean(product), data: () => product };
        }
        return {
          exists: Boolean(currentUser),
          data: () => name === 'users' ? currentUser : { ...currentUser, uid: id },
        };
      },
    }),
    where: (field, _operator, value) => ({ get: async () => ({
      docs: products
        .filter((product) => product[field] === value)
        .filter((product) => !currentUser || currentUser.role === 'admin' || product.sellerId === currentUser.uid)
        .map((data) => ({ data: () => data })),
    }) }),
    get: async () => ({ docs: products.map((data) => ({ data: () => data })) }),
  }));
  mock.method(globalThis, 'fetch', async (...args) => {
    fetchCalls.push(args);
    return new Response(JSON.stringify({ ok: true, result: { file_path: 'photos/test.jpg', photo: [{ file_id: 'telegram-file-123' }] } }), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  });
});

afterEach(() => mock.restoreAll());

test('Telegram media rejects anonymous, cross-seller, arbitrary, and malformed access', async () => {
  assert.equal((await mediaGet(mediaRequest('linked-seller-media', null))).status, 404);
  currentUser = { uid: 'seller-two', role: 'seller', status: 'active' };
  assert.equal((await mediaGet(mediaRequest('linked-seller-media'))).status, 404);
  assert.equal((await mediaGet(mediaRequest('unlinked-id'))).status, 404);
  assert.equal((await mediaGet(mediaRequest('../secret'))).status, 404);
  assert.equal((await mediaGet(mediaRequest('linked-other-media', null, '../active-product'))).status, 404);
  assert.equal(fetchCalls.length, 0);
});

test('Telegram media allows linked seller/admin media with private caching', async () => {
  currentUser = { uid: 'seller-one', role: 'seller', status: 'active' };
  let response = await mediaGet(mediaRequest('linked-seller-media'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal((await mediaGet(mediaRequest('linked-seller-media', 'session', 'draft-product'))).status, 200);

  currentUser = { uid: 'admin-one', role: 'admin', status: 'active' };
  response = await mediaGet(mediaRequest('linked-other-media'));
  assert.equal(response.status, 200);
  assert.equal((await mediaGet(mediaRequest('arbitrary-id'))).status, 404);
});

test('Telegram media allows anonymous access only for images on active products', async () => {
  const response = await mediaGet(mediaRequest('linked-other-media', null, 'active-product'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=3600, s-maxage=3600');
  assert.equal(fetchCalls.length, 2);

  assert.equal((await mediaGet(mediaRequest('linked-seller-media', null, 'draft-product'))).status, 404);
  assert.equal((await mediaGet(mediaRequest('linked-seller-media', null, 'active-product'))).status, 404);
  assert.equal(fetchCalls.length, 2);
});

test('upload and contact reject requests before outbound side effects', async () => {
  currentUser = null;
  assert.equal((await uploadPost(uploadRequest(new File([new Uint8Array([0xff, 0xd8, 0xff])], 'photo.jpg', { type: 'image/jpeg' }), null))).status, 403);
  assert.equal((await contactPost(routeRequest('{"email":"bad"}', { 'content-type': 'text/plain' }))).status, 415);
  assert.equal(fetchCalls.length, 0);
});

test('Telegram upload accepts an authenticated seller with current policy acceptance and returns the uploaded file ID', async () => {
  currentUser = { uid: 'seller-one', role: 'seller', status: 'active' };
  const response = await uploadPost(uploadRequest(
    new File([new Uint8Array([0xff, 0xd8, 0xff, 0x00])], 'photo.jpg', { type: 'image/jpeg' }),
  ));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    fileId: 'telegram-file-123',
    mediaType: 'image',
    url: '/api/telegram/media?fileId=telegram-file-123',
  });
  assert.equal(fetchCalls.length, 1);
  assert.match(fetchCalls[0][0], /\/sendPhoto$/);
});
