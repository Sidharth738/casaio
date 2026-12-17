# Phase 5.3.5.4.4.10 — Finalizer Schema-Version Guard

## Summary

Added an independent persisted-schema-version guard to `finishRazorpayWebhookInboxEvent`. Inside the Firestore transaction, finalization now requires the parent receipt's `schemaVersion` to be the exact numeric value `2` before claim validation can reach receipt conflict, quarantine, retry, marker, or history writes. Other values return `legacy_excluded` with their classification and leave all stored records untouched.

The normal v2 claim, identity, generation, and fencing checks remain in place. No provider operation or shared refund ledger was added.

## Files changed

- `src/lib/payment/razorpay-webhook-inbox.ts`
- `src/lib/payment/razorpay-webhook-inbox.test.mjs`
- `docs/customer-returns-refunds-phase-5.3.5.4.4.10-finalizer-schema-version-guard.md`

Caller inspection: `finishRazorpayWebhookInboxEvent` is called by `processInboxEvent` in `src/lib/payment/razorpay-webhook-processing.ts:707`. That caller first obtains a claim through the version-checked `claimRazorpayWebhookInboxEvent`; the new finalizer guard independently protects the mutation boundary even if a current-looking claim is supplied by another internal caller or the persisted version changes after claim acquisition. No caller code change was needed.

## Guard behavior

At `src/lib/payment/razorpay-webhook-inbox.ts:524-535`, the transaction:

1. Reads the parent receipt.
2. Returns `stale_claim` if the document is absent.
3. Classifies the trusted persisted `schemaVersion` using `classifyRazorpayWebhookReceiptVersion`.
4. Returns `{ kind: 'legacy_excluded', versionClass }` unless the value is exactly numeric `2`.
5. Only then validates the current claim and continues to evidence identity, effect marker identity, financial evidence, and finalization logic.

Rejected versions include numeric `1`, missing, `null`, malformed/non-numeric values, string `"2"`, fractional values, and unsupported future versions. The early return performs no transaction writes: no receipt state/timestamp/attempt/lease/due-field changes, quarantine, history entry, effect-marker mutation, or retry scheduling.

## Tests added and inspected

`src/lib/payment/razorpay-webhook-inbox.test.mjs` now covers:

- Finalizer rejection for v1 through the prior conflict-path setup.
- Missing, null, string `"2"`, fractional, non-numeric, and unsupported versions.
- Field-for-field preservation of the parent receipt, evidence document, effect marker, and all fake-database records for every rejected version.
- Valid v2 finalization through the existing finalization tests.
- Concurrent finalization: exactly one write wins; the second caller is stale and cannot alter the completed records.
- Existing expired-lease/stale-generation behavior remains covered: a stale worker cannot finalize after reclaim, while the current fenced worker can.

Payment lifecycle regressions were run from `src/lib/payment/refund-lifecycle.test.mjs`, including webhook/refund idempotency and recovery cases.

## Validation results

- Focused webhook inbox and payment lifecycle tests: **101 passed, 0 failed, 0 skipped** (83 top-level tests, including nested cases).
- TypeScript (`tsc --noEmit`): passed.
- Targeted ESLint for the changed TypeScript and test files: passed with no warnings after cleanup.
- Scoped `git diff --check`: passed.
- The initial test invocation hit this environment's `os.userInfo()` `uv_os_get_passwd: ENOMEM` failure in `tsx`. The suite passed after rerunning with a temporary process-only preload outside the repository; the preload was removed. No project configuration was changed for it.
- Tests used in-memory/fake Firestore; no Firestore Rules emulator was needed or run for this code-only change.

## Remaining risks and safeguards

- This change does not deploy code or indexes, and it does not verify production index availability or production data.
- Existing v1/malformed receipts remain untouched and require separate manual review; this phase does not migrate or process them.
- The shared refund ledger remains unimplemented. The webhook receipt and coordination markers remain insufficient authority for future financial posting.
- `firestore-debug.log` was not modified. Its SHA-256 before and after validation was `FF85821C95978EA6A0FFCDB877335B08FC22500BFFF4F4BF4D46EC0C1E1CEE05`.
- `.env.local`, credentials, production data, provider configuration, and unrelated working-tree changes were preserved. No Razorpay or Shiprocket calls, migration, index deployment, staging, commit, push, or production deployment occurred.
