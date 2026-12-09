import test from 'node:test';
import assert from 'node:assert/strict';
import { persistPolicyAcceptance } from './policy-acceptance-client.ts';

test('submits only the authenticated token and selected registration method', async () => {
  let captured;
  await persistPolicyAcceptance('synthetic-id-token', 'google', async (url, init) => {
    captured = { url, init };
    return new Response(null, { status: 200 });
  });

  assert.equal(captured.url, '/api/auth/policy-acceptance');
  assert.equal(captured.init.method, 'POST');
  assert.deepEqual(JSON.parse(captured.init.body), {
    idToken: 'synthetic-id-token',
    method: 'google',
  });
});

test('reports a policy-record save failure to the registration flow', async () => {
  await assert.rejects(
    persistPolicyAcceptance('synthetic-id-token', 'email_password', async () => new Response(null, { status: 503 })),
    { code: 'auth/policy-acceptance-save-failed' },
  );
});
