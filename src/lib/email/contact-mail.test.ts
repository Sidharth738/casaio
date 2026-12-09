import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { resolve } from 'node:path';

const moduleLoader = Module as unknown as { _resolveFilename: (request: string, ...args: unknown[]) => string };
const originalResolveFilename = moduleLoader._resolveFilename;
moduleLoader._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(Module, request, ...args);
};
const { isValidEmail } = await import('./contact-mail');
moduleLoader._resolveFilename = originalResolveFilename;

test('accepts normal customer email addresses', () => {
  assert.equal(isValidEmail('customer@example.com'), true);
});

test('rejects malformed and header-injection email values', () => {
  assert.equal(isValidEmail('not-an-email'), false);
  assert.equal(isValidEmail('customer@example.com\r\nBcc: attacker@example.com'), false);
});
