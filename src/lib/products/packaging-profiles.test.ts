import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildPackagingProfileRecord,
  createPackagingProfileSnapshot,
  PackagingProfileConfigSchema,
  parsePackagingProfile,
  validateProductPackagingAssignment,
} from './packaging-profiles';

const config = {
  lengthCm: 20, widthCm: 15, heightCm: 10,
  tareWeightKg: 0.2, maxSupportedGrossWeightKg: 2,
  isActive: true,
};
const stored = {
  profileId: 'small', displayName: 'Small', ...config,
  configurationVersion: 1, createdAt: '2026-12-05T00:00:00.000Z', updatedAt: '2026-12-05T00:00:00.000Z',
};

test('profile configuration requires finite positive dimensions and weights with max gross above tare', () => {
  assert.equal(PackagingProfileConfigSchema.safeParse(config).success, true);
  for (const patch of [
    { lengthCm: 0 }, { widthCm: -1 }, { heightCm: Number.NaN }, { tareWeightKg: 0 },
    { maxSupportedGrossWeightKg: 0.2 }, { maxSupportedGrossWeightKg: Number.POSITIVE_INFINITY },
  ]) assert.equal(PackagingProfileConfigSchema.safeParse({ ...config, ...patch }).success, false);
});

test('missing, unknown, and unconfigured profile records cannot be parsed for assignment', () => {
  assert.equal(parsePackagingProfile('small', undefined), null);
  assert.equal(parsePackagingProfile('extra-large', stored), null);
  assert.equal(parsePackagingProfile('small', { ...stored, lengthCm: 0 }), null);
  assert.equal(validateProductPackagingAssignment({ packagingProfileId: 'small', productWeightKg: 0.3 }, undefined).valid, false);
});

test('admin profile creation starts at version one and updates increment version without changing creation time', () => {
  const first = buildPackagingProfileRecord('small', undefined, config, '2026-12-05T01:00:00.000Z');
  assert.equal(first.record?.configurationVersion, 1);
  const next = buildPackagingProfileRecord('small', first.record, { ...config, isActive: false }, '2026-12-06T01:00:00.000Z');
  assert.equal(next.record?.configurationVersion, 2);
  assert.equal(next.record?.createdAt, '2026-12-05T01:00:00.000Z');
  assert.equal(next.record?.updatedAt, '2026-12-06T01:00:00.000Z');
  assert.equal(buildPackagingProfileRecord('large', undefined, { ...config, maxSupportedGrossWeightKg: config.tareWeightKg }, 'now').record, undefined);
});

test('optimistic profile versions reject stale admin forms and preserve the winner', () => {
  const first = buildPackagingProfileRecord('small', undefined, config, '2026-12-05T01:00:00.000Z', 0);
  assert.equal(first.record?.configurationVersion, 1);
  const concurrentWinner = buildPackagingProfileRecord('small', first.record, { ...config, lengthCm: 21 }, '2026-12-05T02:00:00.000Z', 1);
  assert.equal(concurrentWinner.record?.configurationVersion, 2);
  assert.equal(concurrentWinner.record?.lengthCm, 21);

  const staleAdmin = buildPackagingProfileRecord('small', concurrentWinner.record, { ...config, widthCm: 99 }, '2026-12-05T02:00:01.000Z', 1);
  assert.equal(staleAdmin.record, undefined);
  assert.equal(staleAdmin.conflict, true);
  assert.equal(staleAdmin.currentVersion, 2);
  assert.equal(staleAdmin.error, 'This profile changed after it was loaded. Reload the latest profile before saving.');
});

test('supplier product assignment requires active trusted profile and fits one unit under its gross limit', () => {
  assert.deepEqual(validateProductPackagingAssignment({ packagingProfileId: 'small', productWeightKg: 0.3 }, stored), {
    valid: true, assignment: { packagingProfileId: 'small', productWeightKg: 0.3 },
  });
  assert.equal(validateProductPackagingAssignment({ packagingProfileId: 'small', productWeightKg: 2 }, stored).valid, false);
  assert.equal(validateProductPackagingAssignment({ packagingProfileId: 'small', productWeightKg: 0.3 }, { ...stored, isActive: false }).valid, false);
  assert.equal(validateProductPackagingAssignment({ packagingProfileId: 'small', productWeightKg: 0.3 }, { ...stored, profileId: 'large' }).valid, false);
  assert.equal(validateProductPackagingAssignment({ packagingProfileId: 'small' }, stored).valid, false);
  assert.equal(validateProductPackagingAssignment({ packagingProfileId: null, productWeightKg: null }).valid, true);
});

test('order snapshot copies versioned dimensions and computes gross weight from contents plus tare', () => {
  const profile = parsePackagingProfile('small', stored)!;
  assert.deepEqual(createPackagingProfileSnapshot(profile, 0.3, '2026-12-05T02:00:00.000Z'), {
    profileId: 'small', profileName: 'Small', configurationVersion: 1,
    lengthCm: 20, widthCm: 15, heightCm: 10,
    tareWeightKg: 0.2, maxSupportedGrossWeightKg: 2,
    productWeightKg: 0.3, estimatedGrossWeightKg: 0.5,
    snapshotAt: '2026-12-05T02:00:00.000Z',
  });
  assert.equal(createPackagingProfileSnapshot(profile, 2, '2026-12-05T02:00:00.000Z'), null);
});
