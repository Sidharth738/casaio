import type { NextRequest } from 'next/server';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import { CURRENT_POLICY_VERSIONS, getPolicyAcceptanceDocumentId } from '@/lib/auth/policy-acceptance';

export type ServerUser = { uid: string; email?: string; role: string };

export async function getServerUser(request: NextRequest): Promise<ServerUser | null> {
  const sessionCookie = request.cookies?.get?.('casaio_session')?.value ?? request.cookies?.get('casaio_session')?.value;
  if (!sessionCookie) return null;

  try {
    const decoded = await adminAuth.verifySessionCookie(sessionCookie, true);
    const [userSnap, acceptanceSnap] = await Promise.all([
      adminDb.collection('users').doc(decoded.uid).get(),
      adminDb.collection('policyAcceptances').doc(getPolicyAcceptanceDocumentId(decoded.uid)).get(),
    ]);
    const user = userSnap.data();
    const acceptance = acceptanceSnap.data();
    if (!userSnap.exists || !acceptanceSnap.exists ||
        acceptance?.termsVersion !== CURRENT_POLICY_VERSIONS.terms ||
        acceptance?.privacyVersion !== CURRENT_POLICY_VERSIONS.privacy ||
        user?.status !== 'active') return null;
    return { uid: decoded.uid, email: decoded.email, role: user?.role || 'customer' };
  } catch {
    return null;
  }
}

export async function requireServerUser(request: NextRequest) {
  const user = await getServerUser(request);
  return user;
}

export async function requireServerRole(request: NextRequest, roles: string[]) {
  const user = await getServerUser(request);
  return user && roles.includes(user.role) ? user : null;
}
