import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { buildPackagingProfileRecord, isPackagingProfileId, PackagingProfileConfigSchema } from '@/lib/products/packaging-profiles';
import { z } from 'zod';

export const runtime = 'nodejs';

const UpdatePackagingProfileSchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  configuration: PackagingProfileConfigSchema,
}).strict();

export async function PUT(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const { id } = await context.params;
  if (!isPackagingProfileId(id)) return NextResponse.json({ error: 'Unknown packaging profile.' }, { status: 404 });
  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid profile configuration.' }, { status: 400 }); }
  const parsed = UpdatePackagingProfileSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || 'Invalid profile configuration.' }, { status: 400 });
  }

  const profileRef = adminDb.collection('packagingProfiles').doc(id);
  try {
    const profile = await adminDb.runTransaction(async (transaction) => {
      const current = await transaction.get(profileRef);
      const result = buildPackagingProfileRecord(id, current.exists ? current.data() : undefined, parsed.data.configuration, new Date().toISOString(), parsed.data.expectedVersion);
      if (!result.record) throw Object.assign(new Error(result.error), {
        status: result.conflict ? 409 : 400,
        conflict: result.conflict,
        currentVersion: result.currentVersion,
      });
      transaction.set(profileRef, result.record);
      return result.record;
    });
    return NextResponse.json({ success: true, profile: { id, ...profile } });
  } catch (error) {
    const status = (error as { status?: number }).status || 500;
    if (status === 409) {
      return NextResponse.json({
        error: error instanceof Error ? error.message : 'This profile changed; reload before saving.',
        conflict: true,
        currentVersion: (error as { currentVersion?: number }).currentVersion,
      }, { status });
    }
    return NextResponse.json({ error: status === 400 && error instanceof Error ? error.message : 'Could not save packaging profile.' }, { status });
  }
}
