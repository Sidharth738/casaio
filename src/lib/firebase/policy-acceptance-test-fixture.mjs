export function currentPolicyAcceptanceCollection() {
  return {
    doc: () => ({
      get: async () => ({
        exists: true,
        data: () => ({ termsVersion: '2026-12-02', privacyVersion: '2026-12-02' }),
      }),
    }),
  };
}
