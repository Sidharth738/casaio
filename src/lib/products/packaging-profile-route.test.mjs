import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { currentPolicyAcceptanceCollection } from '../firebase/policy-acceptance-test-fixture.mjs';
import { PUT } from '@/app/api/admin/packaging-profiles/[id]/route';

test('concurrent profile saves with the same expected version serialize and reject the stale admin form', async () => {
  mock.restoreAll();
  const documents = new Map();
  let queue = Promise.resolve();
  mock.method(adminAuth, 'verifySessionCookie', async () => ({ uid: 'admin-1', email: 'admin@example.test' }));
  mock.method(adminDb, 'collection', (name) => name === 'policyAcceptances'
    ? currentPolicyAcceptanceCollection()
    : ({
      doc: (id) => ({
        id,
        path: `${name}/${id}`,
        get: async () => name === 'users'
          ? { exists: true, data: () => ({ role: 'admin', status: 'active' }) }
          : { exists: documents.has(`${name}/${id}`), data: () => documents.get(`${name}/${id}`) },
      }),
    }));
  mock.method(adminDb, 'runTransaction', async (callback) => {
    const run = queue.then(async () => {
      const writes = [];
      const transaction = {
        get: async (ref) => {
          const value = documents.get(ref.path);
          return { exists: value !== undefined, data: () => value };
        },
        set: (ref, value) => writes.push([ref.path, value]),
      };
      const result = await callback(transaction);
      for (const [path, value] of writes) documents.set(path, value);
      return result;
    });
    queue = run.catch(() => {});
    return run;
  });

  const configuration = { lengthCm: 12, widthCm: 10, heightCm: 4, tareWeightKg: 0.1, maxSupportedGrossWeightKg: 2, isActive: true };
  const request = () => ({
    cookies: { get: (name) => name === 'casaio_session' ? { value: 'admin-session' } : undefined },
    json: async () => ({ expectedVersion: 0, configuration }),
  });
  const context = { params: Promise.resolve({ id: 'small' }) };
  const [first, second] = await Promise.all([PUT(request(), context), PUT(request(), context)]);
  const results = [
    { status: first.status, body: await first.json() },
    { status: second.status, body: await second.json() },
  ];
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  assert.equal(results.find((result) => result.status === 409)?.body.conflict, true);
  assert.equal(documents.get('packagingProfiles/small').configurationVersion, 1);
  mock.restoreAll();
});
