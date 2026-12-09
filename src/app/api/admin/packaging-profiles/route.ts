import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import {
  PACKAGING_PROFILE_IDS,
  PACKAGING_PROFILE_NAMES,
  parsePackagingProfile,
} from '@/lib/products/packaging-profiles';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });

  const profiles = await Promise.all(PACKAGING_PROFILE_IDS.map(async (id) => {
    const snapshot = await adminDb.collection('packagingProfiles').doc(id).get();
    const profile = snapshot.exists ? parsePackagingProfile(id, snapshot.data()) : null;
    if (profile) return { ...profile, isConfigured: true };
    const raw = snapshot.data();
    return {
      id,
      displayName: PACKAGING_PROFILE_NAMES[id],
      isConfigured: false,
      isActive: false,
      configurationVersion: Number.isSafeInteger(raw?.configurationVersion) ? raw!.configurationVersion as number : 0,
      ...(typeof raw?.lengthCm === 'number' ? { lengthCm: raw.lengthCm } : {}),
      ...(typeof raw?.widthCm === 'number' ? { widthCm: raw.widthCm } : {}),
      ...(typeof raw?.heightCm === 'number' ? { heightCm: raw.heightCm } : {}),
      ...(typeof raw?.tareWeightKg === 'number' ? { tareWeightKg: raw.tareWeightKg } : {}),
      ...(typeof raw?.maxSupportedGrossWeightKg === 'number' ? { maxSupportedGrossWeightKg: raw.maxSupportedGrossWeightKg } : {}),
    };
  }));

  return NextResponse.json({ profiles }, { headers: { 'Cache-Control': 'no-store' } });
}
