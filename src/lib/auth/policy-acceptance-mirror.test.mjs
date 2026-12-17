import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CURRENT_POLICY_VERSIONS,
  getPolicyAcceptanceDocumentId,
} from './policy-acceptance.ts';
import {
  buildCurrentPolicyAcceptanceMirror,
  planPolicyAcceptanceMirrorBackfill,
  runPolicyAcceptanceMirrorBackfillPage,
} from './policy-acceptance-mirror.ts';

const acceptedAt = { toDate: () => new Date('2026-12-02T00:00:00.000Z') };

function validRecord(uid) {
  return {
    id: getPolicyAcceptanceDocumentId(uid),
    data: {
      uid,
      termsVersion: CURRENT_POLICY_VERSIONS.terms,
      privacyVersion: CURRENT_POLICY_VERSIONS.privacy,
      acceptedAt,
      method: 'email_password',
    },
  };
}

test('backfill plans profile mirrors only for valid current acceptance records', () => {
  const valid = validRecord('valid-user');
  const stale = {
    id: 'stale-user__terms-2026-11-01__privacy-2026-11-01',
    data: { ...validRecord('stale-user').data, uid: 'stale-user', termsVersion: '2026-11-01' },
  };
  const invalid = {
    id: getPolicyAcceptanceDocumentId('invalid-user'),
    data: { ...validRecord('invalid-user').data, method: 'unknown' },
  };
  const plan = planPolicyAcceptanceMirrorBackfill(
    [valid, stale, invalid, validRecord('missing-profile')],
    new Map([
      ['valid-user', { exists: true }],
      ['stale-user', { exists: true }],
      ['invalid-user', { exists: true }],
      ['missing-profile', { exists: false }],
    ]),
  );

  assert.equal(plan.scanned, 4);
  assert.equal(plan.validCurrent, 2);
  assert.equal(plan.invalidOrStale, 2);
  assert.equal(plan.profilesMissing, 1);
  assert.equal(plan.updates.length, 1);
  assert.deepEqual(plan.updates[0], {
    uid: 'valid-user',
    mirror: buildCurrentPolicyAcceptanceMirror(),
  });
});

test('dry-run reports update count without invoking the write callback', async () => {
  const plan = planPolicyAcceptanceMirrorBackfill(
    [validRecord('user-one')],
    new Map([['user-one', { exists: true }]]),
  );
  let writes = 0;

  const updated = await runPolicyAcceptanceMirrorBackfillPage(plan, true, async () => { writes += 1; });

  assert.equal(plan.updates.length, 1);
  assert.equal(updated, 0);
  assert.equal(writes, 0);
});

test('applying a backfill is idempotent when replanned from the updated profile', async () => {
  const record = validRecord('user-one');
  const profiles = new Map([['user-one', { exists: true }]]);
  let writes = 0;
  const write = async (updates) => {
    writes += updates.length;
    for (const update of updates) {
      profiles.set(update.uid, { exists: true, policyAcceptance: update.mirror });
    }
  };

  const firstPlan = planPolicyAcceptanceMirrorBackfill([record], profiles);
  assert.equal(await runPolicyAcceptanceMirrorBackfillPage(firstPlan, false, write), 1);

  const secondPlan = planPolicyAcceptanceMirrorBackfill([record], profiles);
  assert.equal(secondPlan.alreadyCurrent, 1);
  assert.equal(await runPolicyAcceptanceMirrorBackfillPage(secondPlan, false, write), 0);
  assert.equal(writes, 1);
});

test('the mirror contains only the current policy revisions', () => {
  assert.deepEqual(buildCurrentPolicyAcceptanceMirror(), {
    termsVersion: CURRENT_POLICY_VERSIONS.terms,
    privacyVersion: CURRENT_POLICY_VERSIONS.privacy,
  });
});
