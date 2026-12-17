import type { PolicyAcceptanceMethod } from './policy-acceptance';

export async function persistPolicyAcceptance(
  idToken: string,
  method: PolicyAcceptanceMethod,
  request: typeof fetch = fetch,
): Promise<void> {
  let response: Response;
  try {
    response = await request('/api/auth/policy-acceptance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken, method }),
    });
  } catch {
    throw Object.assign(new Error('Your account was created, but we could not save the policy acknowledgement.'), {
      code: 'auth/policy-acceptance-save-failed',
    });
  }

  if (!response.ok) {
    throw Object.assign(new Error('Your account was created, but we could not save the policy acknowledgement.'), {
      code: 'auth/policy-acceptance-save-failed',
    });
  }
}
