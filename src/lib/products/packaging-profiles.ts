import { z } from 'zod';

export const PACKAGING_PROFILE_IDS = ['small', 'medium', 'large'] as const;
export type PackagingProfileId = (typeof PACKAGING_PROFILE_IDS)[number];

export const PACKAGING_PROFILE_NAMES: Record<PackagingProfileId, string> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
};

const positiveFinite = z.number().finite().positive();

export const PackagingProfileConfigSchema = z.object({
  lengthCm: positiveFinite,
  widthCm: positiveFinite,
  heightCm: positiveFinite,
  tareWeightKg: positiveFinite,
  maxSupportedGrossWeightKg: positiveFinite,
  isActive: z.boolean(),
}).strict().superRefine((profile, context) => {
  if (profile.maxSupportedGrossWeightKg <= profile.tareWeightKg) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['maxSupportedGrossWeightKg'],
      message: 'Maximum supported gross weight must be greater than packaging tare weight.',
    });
  }
});

export type PackagingProfileConfig = z.infer<typeof PackagingProfileConfigSchema>;

export interface PackagingProfile extends PackagingProfileConfig {
  id: PackagingProfileId;
  displayName: string;
  configurationVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface PackagingProfileSnapshot {
  profileId: PackagingProfileId;
  profileName: string;
  configurationVersion: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  tareWeightKg: number;
  maxSupportedGrossWeightKg: number;
  productWeightKg: number;
  estimatedGrossWeightKg: number;
  snapshotAt: string;
}

export const ProductPackagingAssignmentSchema = z.object({
  packagingProfileId: z.enum(PACKAGING_PROFILE_IDS).nullable().optional(),
  productWeightKg: positiveFinite.nullable().optional(),
}).strict().superRefine((assignment, context) => {
  const profileWasSet = Object.prototype.hasOwnProperty.call(assignment, 'packagingProfileId');
  const weightWasSet = Object.prototype.hasOwnProperty.call(assignment, 'productWeightKg');
  if (profileWasSet !== weightWasSet) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [profileWasSet ? 'productWeightKg' : 'packagingProfileId'],
      message: 'Select a packaging profile and enter product weight together, or clear both.',
    });
    return;
  }
  if (profileWasSet && ((assignment.packagingProfileId === null) !== (assignment.productWeightKg === null))) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['productWeightKg'],
      message: 'Select a packaging profile and enter product weight together, or clear both.',
    });
  }
});

export function isPackagingProfileId(value: unknown): value is PackagingProfileId {
  return typeof value === 'string' && PACKAGING_PROFILE_IDS.includes(value as PackagingProfileId);
}

export function parsePackagingProfile(id: string, value: unknown): PackagingProfile | null {
  if (!isPackagingProfileId(id) || !value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  const config = PackagingProfileConfigSchema.safeParse({
    lengthCm: data.lengthCm,
    widthCm: data.widthCm,
    heightCm: data.heightCm,
    tareWeightKg: data.tareWeightKg,
    maxSupportedGrossWeightKg: data.maxSupportedGrossWeightKg,
    isActive: data.isActive,
  });
  if (!config.success || data.profileId !== id || data.displayName !== PACKAGING_PROFILE_NAMES[id] ||
      !Number.isSafeInteger(data.configurationVersion) || (data.configurationVersion as number) < 1 ||
      typeof data.createdAt !== 'string' || typeof data.updatedAt !== 'string') return null;

  return {
    id,
    displayName: PACKAGING_PROFILE_NAMES[id],
    ...config.data,
    configurationVersion: data.configurationVersion as number,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

export function buildPackagingProfileRecord(
  id: string,
  currentValue: unknown,
  configValue: unknown,
  now: string,
  expectedVersion?: number,
): { record: Omit<PackagingProfile, 'id'> & { profileId: PackagingProfileId }; error?: never } | { record?: never; error: string; conflict?: boolean; currentVersion?: number } {
  if (!isPackagingProfileId(id)) return { error: 'Unknown packaging profile.' };
  const config = PackagingProfileConfigSchema.safeParse(configValue);
  if (!config.success) return { error: config.error.issues[0]?.message || 'Invalid packaging profile configuration.' };

  let createdAt = now;
  let configurationVersion = 1;
  let currentVersion = 0;
  if (currentValue !== undefined && currentValue !== null) {
    if (typeof currentValue !== 'object') return { error: 'Existing profile record needs administrative review.' };
    const current = currentValue as Record<string, unknown>;
    if (current.profileId !== id || !Number.isSafeInteger(current.configurationVersion) ||
        (current.configurationVersion as number) < 1 || (current.configurationVersion as number) >= Number.MAX_SAFE_INTEGER) {
      return { error: 'Existing profile version is invalid and must be reviewed before editing.' };
    }
    currentVersion = current.configurationVersion as number;
    if (typeof current.createdAt !== 'string' || !Number.isFinite(Date.parse(current.createdAt))) {
      return { error: 'Existing profile creation timestamp is invalid and must be reviewed before editing.' };
    }
    createdAt = current.createdAt;
    configurationVersion = currentVersion + 1;
  }
  if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
    return { error: 'This profile changed after it was loaded. Reload the latest profile before saving.', conflict: true, currentVersion };
  }

  return {
    record: {
      profileId: id,
      displayName: PACKAGING_PROFILE_NAMES[id],
      ...config.data,
      configurationVersion,
      createdAt,
      updatedAt: now,
    },
  };
}

export function createPackagingProfileSnapshot(
  profile: PackagingProfile,
  productWeightKg: unknown,
  snapshotAt: string,
): PackagingProfileSnapshot | null {
  if (typeof productWeightKg !== 'number' || !Number.isFinite(productWeightKg) || productWeightKg <= 0) return null;
  const estimatedGrossWeightKg = productWeightKg + profile.tareWeightKg;
  if (!Number.isFinite(estimatedGrossWeightKg) || estimatedGrossWeightKg > profile.maxSupportedGrossWeightKg) return null;
  return {
    profileId: profile.id,
    profileName: profile.displayName,
    configurationVersion: profile.configurationVersion,
    lengthCm: profile.lengthCm,
    widthCm: profile.widthCm,
    heightCm: profile.heightCm,
    tareWeightKg: profile.tareWeightKg,
    maxSupportedGrossWeightKg: profile.maxSupportedGrossWeightKg,
    productWeightKg,
    estimatedGrossWeightKg,
    snapshotAt,
  };
}

export type PackagingAssignmentValidation =
  | { valid: true; assignment?: { packagingProfileId: PackagingProfileId; productWeightKg: number }; error?: never }
  | { valid: false; error: string };

export function validateProductPackagingAssignment(
  value: unknown,
  profileValue?: unknown,
): PackagingAssignmentValidation {
  const parsed = ProductPackagingAssignmentSchema.safeParse(value);
  if (!parsed.success) return { valid: false, error: parsed.error.issues[0]?.message || 'Invalid packaging profile assignment.' };
  const { packagingProfileId, productWeightKg } = parsed.data;
  if (packagingProfileId === undefined && productWeightKg === undefined) return { valid: true };
  if (packagingProfileId === null && productWeightKg === null) return { valid: true };
  if (!packagingProfileId || typeof productWeightKg !== 'number') {
    return { valid: false, error: 'Select an active packaging profile and enter product contents weight.' };
  }
  const profile = parsePackagingProfile(packagingProfileId, profileValue);
  if (!profile || !profile.isActive) {
    return { valid: false, error: 'Choose a configured, active packaging profile.' };
  }
  const estimatedGrossWeightKg = productWeightKg + profile.tareWeightKg;
  if (!Number.isFinite(estimatedGrossWeightKg) || estimatedGrossWeightKg > profile.maxSupportedGrossWeightKg) {
    return { valid: false, error: 'Product weight plus packaging tare exceeds this profile maximum gross weight.' };
  }
  return { valid: true, assignment: { packagingProfileId, productWeightKg } };
}

export function isValidPackagingProfileSnapshot(value: unknown): value is PackagingProfileSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as Record<string, unknown>;
  return isPackagingProfileId(snapshot.profileId) &&
    snapshot.profileName === PACKAGING_PROFILE_NAMES[snapshot.profileId] &&
    Number.isSafeInteger(snapshot.configurationVersion) && (snapshot.configurationVersion as number) > 0 &&
    [snapshot.lengthCm, snapshot.widthCm, snapshot.heightCm, snapshot.tareWeightKg,
      snapshot.maxSupportedGrossWeightKg, snapshot.productWeightKg, snapshot.estimatedGrossWeightKg]
      .every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0) &&
    (snapshot.maxSupportedGrossWeightKg as number) > (snapshot.tareWeightKg as number) &&
    Math.abs((snapshot.productWeightKg as number) + (snapshot.tareWeightKg as number) -
      (snapshot.estimatedGrossWeightKg as number)) < 0.000001 &&
    (snapshot.estimatedGrossWeightKg as number) <= (snapshot.maxSupportedGrossWeightKg as number) &&
    typeof snapshot.snapshotAt === 'string' && Number.isFinite(Date.parse(snapshot.snapshotAt));
}
