import {
  CURRENT_POLICY_VERSIONS,
  getPolicyAcceptanceDocumentId,
} from './policy-acceptance';

export interface PolicyAcceptanceMirror {
  termsVersion: string;
  privacyVersion: string;
}

export interface PolicyAcceptanceRecordData {
  uid?: unknown;
  termsVersion?: unknown;
  privacyVersion?: unknown;
  acceptedAt?: unknown;
  method?: unknown;
}

export interface PolicyAcceptanceRow {
  id: string;
  data: PolicyAcceptanceRecordData;
}

export interface ProfileSnapshot {
  exists: boolean;
  policyAcceptance?: unknown;
}

export interface PolicyAcceptanceMirrorUpdate {
  uid: string;
  mirror: PolicyAcceptanceMirror;
}

export interface PolicyAcceptanceMirrorBackfillPlan {
  scanned: number;
  validCurrent: number;
  invalidOrStale: number;
  profilesMissing: number;
  alreadyCurrent: number;
  updates: PolicyAcceptanceMirrorUpdate[];
}

export function buildCurrentPolicyAcceptanceMirror(): PolicyAcceptanceMirror {
  return {
    termsVersion: CURRENT_POLICY_VERSIONS.terms,
    privacyVersion: CURRENT_POLICY_VERSIONS.privacy,
  };
}

export function isCurrentPolicyAcceptanceMirror(value: unknown): value is PolicyAcceptanceMirror {
  if (!value || typeof value !== 'object') return false;
  const mirror = value as Partial<PolicyAcceptanceMirror>;
  return mirror.termsVersion === CURRENT_POLICY_VERSIONS.terms &&
    mirror.privacyVersion === CURRENT_POLICY_VERSIONS.privacy;
}

function hasServerTimestamp(value: unknown): boolean {
  return value instanceof Date || (
    Boolean(value) && typeof value === 'object' &&
    typeof (value as { toDate?: unknown }).toDate === 'function'
  );
}

export function isValidCurrentPolicyAcceptanceRecord(
  uid: string,
  documentId: string,
  value: unknown,
): value is PolicyAcceptanceRecordData {
  if (!value || typeof value !== 'object') return false;
  const record = value as PolicyAcceptanceRecordData;
  return documentId === getPolicyAcceptanceDocumentId(uid) &&
    record.uid === uid &&
    record.termsVersion === CURRENT_POLICY_VERSIONS.terms &&
    record.privacyVersion === CURRENT_POLICY_VERSIONS.privacy &&
    hasServerTimestamp(record.acceptedAt) &&
    (record.method === 'email_password' || record.method === 'google');
}

export function planPolicyAcceptanceMirrorBackfill(
  records: PolicyAcceptanceRow[],
  profiles: Map<string, ProfileSnapshot>,
): PolicyAcceptanceMirrorBackfillPlan {
  const plan: PolicyAcceptanceMirrorBackfillPlan = {
    scanned: records.length,
    validCurrent: 0,
    invalidOrStale: 0,
    profilesMissing: 0,
    alreadyCurrent: 0,
    updates: [],
  };
  const mirror = buildCurrentPolicyAcceptanceMirror();

  for (const row of records) {
    const uid = typeof row.data.uid === 'string' ? row.data.uid : '';
    if (!uid || !isValidCurrentPolicyAcceptanceRecord(uid, row.id, row.data)) {
      plan.invalidOrStale += 1;
      continue;
    }
    plan.validCurrent += 1;

    const profile = profiles.get(uid);
    if (!profile?.exists) {
      plan.profilesMissing += 1;
      continue;
    }
    if (isCurrentPolicyAcceptanceMirror(profile.policyAcceptance)) {
      plan.alreadyCurrent += 1;
      continue;
    }
    plan.updates.push({ uid, mirror });
  }

  return plan;
}

export async function runPolicyAcceptanceMirrorBackfillPage(
  plan: PolicyAcceptanceMirrorBackfillPlan,
  dryRun: boolean,
  writeProfiles: (updates: PolicyAcceptanceMirrorUpdate[]) => Promise<void>,
): Promise<number> {
  if (dryRun || plan.updates.length === 0) return 0;
  await writeProfiles(plan.updates);
  return plan.updates.length;
}
