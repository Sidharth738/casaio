import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const { GET, POST } = await import('@/app/api/admin/notification-email-outbox/route');
Module._resolveFilename = originalResolveFilename;

function unauthenticatedRequest(body) {
  return {
    cookies: { get: () => undefined },
    headers: { get: () => null },
    json: async () => body,
  };
}

test('notification email outbox status and retry endpoints require server-side admin authorization', async () => {
  assert.equal((await GET(unauthenticatedRequest())).status, 403);
  assert.equal((await POST(unauthenticatedRequest({ outboxId: 'a'.repeat(64) }))).status, 403);
});
