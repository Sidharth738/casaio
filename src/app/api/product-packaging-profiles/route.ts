import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { PACKAGING_PROFILE_IDS, parsePackagingProfile } from '@/lib/products/packaging-profiles';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const user = await requireServerRole(request, ['seller', 'admin']);
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  if (user.role === 'seller') {
    const seller = await adminDb.collection('sellers').doc(user.uid).get();
    if (!seller.exists || seller.data()?.status !== 'approved') {
      return NextResponse.json({ error: 'An approved supplier account is required.' }, { status: 403 });
    }
  }

  const profiles = await Promise.all(PACKAGING_PROFILE_IDS.map(async (id) => {
    const snapshot = await adminDb.collection('packagingProfiles').doc(id).get();
    const profile = snapshot.exists ? parsePackagingProfile(id, snapshot.data()) : null;
    return profile?.isActive ? profile : null;
  }));
  return NextResponse.json({ profiles: profiles.filter((profile) => profile !== null) }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
