import { FieldPath, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import {
  isValidCurrentPolicyAcceptanceRecord,
  planPolicyAcceptanceMirrorBackfill,
  runPolicyAcceptanceMirrorBackfillPage,
  type PolicyAcceptanceRow,
  type ProfileSnapshot,
} from '@/lib/auth/policy-acceptance-mirror';

const PAGE_SIZE = 250;
const PRODUCTION_PROJECT_ID = 'casaio-f17ce';

class MigrationSafetyError extends Error {}

function optionValue(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const argument = args.find((entry) => entry.startsWith(prefix));
  return argument?.slice(prefix.length);
}

function isLocalDemoEmulator(projectId: string): boolean {
  const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || '';
  return projectId.startsWith('demo-') &&
    process.env.NEXT_PUBLIC_CASAIO_FIREBASE_EMULATORS === 'true' &&
    (firestoreHost.startsWith('127.0.0.1:') || firestoreHost.startsWith('localhost:'));
}

async function runBackfill(args: string[]) {
  const requestedProjectId = optionValue(args, '--project');
  const confirmedProjectId = optionValue(args, '--confirm-project');
  const apply = args.includes('--apply');
  const explicitDryRun = args.includes('--dry-run');
  const allowProduction = args.includes('--allow-production');

  if (!requestedProjectId) throw new MigrationSafetyError('Specify the target with --project=<project-id>.');
  if (apply && explicitDryRun) throw new MigrationSafetyError('Choose either --dry-run or --apply, not both.');
  if (allowProduction && requestedProjectId !== PRODUCTION_PROJECT_ID) {
    throw new MigrationSafetyError('--allow-production is only valid for the confirmed Casaio production project.');
  }

  const { adminApp, adminDb } = await import('@/lib/firebase/admin');
  const configuredProjectId = adminApp.options.projectId;
  if (configuredProjectId !== requestedProjectId) {
    throw new MigrationSafetyError('The requested project does not match the Firebase Admin project selected by this process.');
  }

  const localDemoEmulator = isLocalDemoEmulator(requestedProjectId);
  if (!localDemoEmulator && confirmedProjectId !== requestedProjectId) {
    throw new MigrationSafetyError('Confirm the exact target with --confirm-project=<project-id> before reading or writing it.');
  }
  if (requestedProjectId === PRODUCTION_PROJECT_ID && !allowProduction) {
    throw new MigrationSafetyError('Production access requires the explicit --allow-production flag.');
  }
  if (apply && confirmedProjectId !== requestedProjectId) {
    throw new MigrationSafetyError('Writes require --confirm-project=<project-id>.');
  }

  const dryRun = !apply;
  const totals = {
    scanned: 0,
    validCurrent: 0,
    invalidOrStale: 0,
    profilesMissing: 0,
    alreadyCurrent: 0,
    wouldUpdate: 0,
    updated: 0,
  };
  const acceptanceCollection = adminDb.collection('policyAcceptances');
  let cursor: QueryDocumentSnapshot | undefined;

  while (true) {
    let query = acceptanceCollection.orderBy(FieldPath.documentId()).limit(PAGE_SIZE);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;

    const docs = page.docs;
    const records: PolicyAcceptanceRow[] = docs.map((snapshot) => ({
      id: snapshot.id,
      data: snapshot.data(),
    }));
    const candidateUids = [...new Set(records.flatMap((record) => {
      const uid = typeof record.data.uid === 'string' ? record.data.uid : '';
      return uid && isValidCurrentPolicyAcceptanceRecord(uid, record.id, record.data) ? [uid] : [];
    }))];
    const profileSnapshots = await Promise.all(candidateUids.map(async (uid) => {
      const snapshot = await adminDb.collection('users').doc(uid).get();
      const data = snapshot.data();
      return [uid, {
        exists: snapshot.exists,
        policyAcceptance: data?.policyAcceptance,
      } satisfies ProfileSnapshot] as const;
    }));
    const plan = planPolicyAcceptanceMirrorBackfill(records, new Map(profileSnapshots));

    totals.scanned += plan.scanned;
    totals.validCurrent += plan.validCurrent;
    totals.invalidOrStale += plan.invalidOrStale;
    totals.profilesMissing += plan.profilesMissing;
    totals.alreadyCurrent += plan.alreadyCurrent;
    totals.wouldUpdate += plan.updates.length;

    const updated = await runPolicyAcceptanceMirrorBackfillPage(plan, dryRun, async (updates) => {
      const batch = adminDb.batch();
      for (const update of updates) {
        batch.update(adminDb.collection('users').doc(update.uid), {
          policyAcceptance: update.mirror,
        });
      }
      await batch.commit();
    });
    totals.updated += updated;

    cursor = docs.at(-1);
    if (docs.length < PAGE_SIZE) break;
  }

  console.log(JSON.stringify({
    mode: dryRun ? 'dry-run' : 'apply',
    projectId: requestedProjectId,
    ...totals,
  }, null, 2));
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === resolve(fileURLToPath(import.meta.url))) {
  runBackfill(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof MigrationSafetyError
      ? error.message
      : 'Backfill failed. Check local Firebase configuration and connectivity; credential values are not displayed.';
    console.error(message);
    process.exitCode = 1;
  });
}
