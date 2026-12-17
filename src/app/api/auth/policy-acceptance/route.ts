import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '@/lib/firebase/admin';
import {
  CURRENT_POLICY_VERSIONS,
  getPolicyAcceptanceDocumentId,
  type PolicyAcceptanceMethod,
} from '@/lib/auth/policy-acceptance';
import {
  buildCurrentPolicyAcceptanceMirror,
  isCurrentPolicyAcceptanceMirror,
  isValidCurrentPolicyAcceptanceRecord,
} from '@/lib/auth/policy-acceptance-mirror';
import { readBoundedBody } from '@/lib/security/bounded-body';

export const runtime = 'nodejs';

type AcceptanceRequest = {
  idToken?: unknown;
  method?: unknown;
};

export async function POST(request: Request) {
  const body = await readBoundedBody(request, 8_000);
  if (!body) return Response.json({ error: 'Request is too large.' }, { status: 413 });

  let payload: AcceptanceRequest;
  try {
    payload = JSON.parse(new TextDecoder().decode(body)) as AcceptanceRequest;
  } catch {
    return Response.json({ error: 'Invalid request.' }, { status: 400 });
  }

  if (typeof payload.idToken !== 'string' || payload.idToken.length < 20 || payload.idToken.length > 6_000) {
    return Response.json({ error: 'A valid sign-in token is required.' }, { status: 400 });
  }
  if (payload.method !== 'email_password' && payload.method !== 'google') {
    return Response.json({ error: 'Invalid registration method.' }, { status: 400 });
  }

  try {
    const decoded = await adminAuth.verifyIdToken(payload.idToken);
    const expectedProvider = payload.method === 'google' ? 'google.com' : 'password';
    if (decoded.firebase.sign_in_provider !== expectedProvider) {
      return Response.json({ error: 'Registration method does not match the authenticated account.' }, { status: 403 });
    }

    const method = payload.method as PolicyAcceptanceMethod;
    const acceptanceRef = adminDb.collection('policyAcceptances').doc(getPolicyAcceptanceDocumentId(decoded.uid));
    const userRef = adminDb.collection('users').doc(decoded.uid);
    await adminDb.runTransaction(async (transaction) => {
      const [existingAcceptance, existingProfile] = await Promise.all([
        transaction.get(acceptanceRef),
        transaction.get(userRef),
      ]);
      const existingRecord = existingAcceptance.data();
      const hasValidCurrentRecord = existingAcceptance.exists &&
        isValidCurrentPolicyAcceptanceRecord(decoded.uid, acceptanceRef.id, existingRecord);
      const acceptedAt = hasValidCurrentRecord
        ? existingRecord.acceptedAt
        : FieldValue.serverTimestamp();

      if (!hasValidCurrentRecord) {
        transaction.set(acceptanceRef, {
          uid: decoded.uid,
          termsVersion: CURRENT_POLICY_VERSIONS.terms,
          privacyVersion: CURRENT_POLICY_VERSIONS.privacy,
          acceptedAt,
          method,
        });
      }

      const policyAcceptance = buildCurrentPolicyAcceptanceMirror();
      // Email registration records acceptance before the profile is bootstrapped
      // after verification. Never create an account profile here; the session
      // route mirrors this record atomically when it creates that profile.
      if (existingProfile.exists &&
          !isCurrentPolicyAcceptanceMirror(existingProfile.data()?.policyAcceptance)) {
        // Update only the trusted mirror field; preserve every other profile field.
        transaction.update(userRef, { policyAcceptance });
      }
    });

    return Response.json({ success: true });
  } catch {
    return Response.json({ error: 'Policy acknowledgement could not be saved.' }, { status: 503 });
  }
}
