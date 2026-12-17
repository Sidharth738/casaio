export const POLICY_ACKNOWLEDGEMENT_DEFAULT = false;

// These date identifiers tag the current published page content as of this
// implementation. They are content revision identifiers, not legal effective dates.
export const CURRENT_POLICY_VERSIONS = {
  terms: '2026-12-02',
  privacy: '2026-12-02',
} as const;

export type PolicyAcceptanceMethod = 'email_password' | 'google';

export function assertPolicyAcknowledged(accepted: boolean): void {
  if (!accepted) {
    throw Object.assign(new Error('Please review and acknowledge the Terms of Service and Privacy Policy.'), {
      code: 'auth/policy-acceptance-required',
    });
  }
}

export function getPolicyAcceptanceDocumentId(uid: string): string {
  return `${uid}__terms-${CURRENT_POLICY_VERSIONS.terms}__privacy-${CURRENT_POLICY_VERSIONS.privacy}`;
}
