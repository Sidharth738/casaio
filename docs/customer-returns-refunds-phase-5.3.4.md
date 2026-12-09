# Casaio Phase 5.3.4 — Admin Return Management

## Delivered

- Added **Returns** to the shared admin navigation, a return queue at `/admin/returns`, and a case detail page at `/admin/returns/{returnId}`.
- The queue covers all six existing states and provides status, request-date, order-reference, return-reference, and reason filters. Status totals come from server-side Firestore aggregate counts. Results use stable cursor pagination, a selectable 10/25/50 page size, and a bounded scan (up to 500 candidate cases per request) for text/reason filters.
- The detail page shows the return/order references, request date, current state and version, customer name/email/phone, selected units and variants, supplier association, customer reason/explanation, persisted eligibility outcomes, shipment/parcel references, and chronological audit events.
- Evidence distinguishes the saved case eligibility snapshot, the authenticated carrier webhook receipt marker, provider-reported timestamps whose semantics remain unverified, and supplier-reported delivery timestamps. Supplier-reported delivery is explicitly labeled as not carrier proof. Reconciliation warnings link to the existing Shipments reconciliation interface; no duplicate reconciliation logic was added.
- Existing `POST /api/admin/returns/{returnId}/decision` is used for decisions. The confirmation dialog displays current state/version, requires a 10–500 character reason, requires an evidence reference for the existing `evidence_review → under_review` transition, and submits the expected version. A synchronous lock prevents repeated clicks. A 409 closes the dialog, reloads the latest case, and requires a fresh review. A success message is shown only after server confirmation.
- Approved cases show the persistent warning: “Return approved. This does not mean a refund has been issued.” Approval preserves unit claims.

## API and security

- `GET /api/admin/returns` now validates status/date/reason/search/page-size/cursor parameters, reports server-side state counts, and returns bounded cursor-paginated results with minimal item summaries.
- `GET /api/admin/returns/{returnId}` now returns explicit allowlisted fields. It supplies only the customer contact details needed for review, order-time supplier association, relevant shipment/parcel details, selected delivery evidence, and audit events. It does not return payment details, return-unit claims, allocation IDs, raw provider payloads, or request fingerprints. Tracking links are limited to HTTPS.
- Both GET endpoints and the existing decision POST independently call `requireServerRole` for an active admin. Customer and supplier denial is covered by route tests. Customer-facing return projections remain separate and continue omitting administrative notes/actor identities.
- The decision endpoint and transactional repository remain authoritative for state transitions, reason/evidence validation, expected-version compare-and-set, and immutable event recording. No browser Firestore writes were added.

## Files changed

- `src/app/(admin)/admin/layout.tsx`
- `src/app/(admin)/admin/returns/page.tsx`
- `src/app/(admin)/admin/returns/[returnId]/page.tsx`
- `src/app/api/admin/returns/route.ts`
- `src/app/api/admin/returns/[returnId]/route.ts`
- `src/lib/returns/admin-view.ts`
- `src/lib/returns/admin-routes.test.mjs`
- `src/lib/returns/admin-ui.test.mjs`
- `src/lib/returns/repository.test.mjs`
- `src/lib/returns/routes.test.mjs`
- `docs/customer-returns-refunds-phase-5.3.4.md`

No dependency, environment, Firestore Rules, order/payment, cancellation, or customer-return UI files were changed in this phase.

## Validation

- Focused return API, domain, repository, customer-projection, admin UI-structure, and admin route tests: **41 passed, 0 failed**.
- Coverage includes active-admin authorization; customer/supplier/inactive-admin denial; filters and cursor pagination; details/evidence allowlisting; customer projection boundaries; concurrent stale decisions; approval preserving active unit claims; and status wording.
- TypeScript (`tsc --noEmit --incremental false`): **passed**.
- Targeted ESLint: **passed with 0 warnings**.
- `git diff --check` on tracked changed files and trailing-whitespace scan of new files: **passed**. Git reported no whitespace errors.
- No returns-specific browser-test setup exists in the current Playwright configuration; no browser test was run. Responsive/accessibility structure is covered by targeted UI tests.
- Firestore Rules emulator tests were not run. Phase 5.3.2 documented Firebase CLI `EPERM` when reading the protected user-level Firebase CLI configuration; no permission workaround was attempted. Rules remain unverified.

## Out of scope and limitations

No Razorpay refund submission, refund calculation, payment/order/cancellation status changes, inventory changes, reverse shipment creation, supplier earnings, settlements, or approval-based unit-claim release were implemented. Existing rejected-case claim handling remains unchanged. Carrier timestamp semantics remain unverified, and cases with missing/ambiguous evidence continue to require manual review. Deployment, production settings, `.env.local`, and `firestore-debug.log` were not changed.
