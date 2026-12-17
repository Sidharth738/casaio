# Casaio Phase 5.3.3 — Customer Returns Experience

## Implemented

- Added an item-level Request return form to the customer order details page. Stable order item IDs expose unit checkboxes, support partial quantity selection, and collect the backend-supported reasons: damaged, defective, wrong item, and other. “Other” requires an explanation of at least 10 characters; descriptions are limited to 1,000 characters and each request to 20 units.
- Legacy order items without a stable ID show a support-review message and cannot submit an ambiguous request.
- The form posts only reason, optional description, item ID and selected zero-based unit indexes to `POST /api/orders/{orderId}/returns`. It does not submit eligibility, delivery time, customer ID, state, or amount. An idempotency key is retained on uncertain transport/server outcomes; repeat submission reuses the same key and frozen payload. A synchronous ref prevents rapid duplicate clicks.
- Added account Return History and return-detail routes, plus account navigation. The pages display the reference, related order, request and update dates, selected products/quantities, customer-safe status, and a status timeline. `evidence_review` is explained as manual delivery-information verification. Approved requests explicitly do not imply a refund.
- Customer list and detail APIs remain authenticated and owner-scoped. The list now adds minimal title/SKU/quantity summaries. Detail history omits internal audit reasons, and the customer projection omits decision notes/actor IDs. Browser code does not query return collections directly.

## Files changed

- `src/app/(customer)/account/orders/[orderId]/page.tsx`
- `src/app/(customer)/account/layout.tsx`
- `src/app/(customer)/account/returns/page.tsx`
- `src/app/(customer)/account/returns/[returnId]/page.tsx`
- `src/app/api/returns/route.ts`
- `src/app/api/returns/[returnId]/route.ts`
- `src/components/returns/ReturnRequestForm.tsx`
- `src/lib/returns/customer-api.ts`
- `src/lib/returns/customer-view.ts`
- `src/lib/returns/domain.ts`
- `src/lib/returns/customer-api.test.mjs`
- `src/lib/returns/customer-view.test.mjs`
- `src/lib/returns/domain.test.mjs`
- `src/lib/returns/routes.test.mjs`
- `docs/customer-returns-refunds-phase-5.3.3.md`

## Security and behavior boundaries

The existing POST API continues to enforce authentication, current policy acceptance, order ownership, request schema, eligibility/evidence review, and server-side unit claims/idempotency. Customer pages only call these APIs. Unauthorized or missing return details both use the API's not-found response. No supplier access was added.

This work does not approve a return, initiate or retry Razorpay refunds, calculate refunds, arrange reverse shipping, change inventory, release unit claims from the browser, or modify cancellation behavior. Return eligibility is never decided in the browser. No payment, shipping provider, environment, or production configuration was changed.

## Validation

- Focused return domain, repository, API-route, customer-view, and customer-API tests: **32 passed, 0 failed**.
- TypeScript (`tsc --noEmit --incremental false`): **passed**.
- Targeted ESLint: **passed with 0 warnings**.
- `git diff --check` on changed files: **passed**; Git emitted only existing LF-to-CRLF working-copy notices for two files.
- Responsive/accessibility coverage checks semantic labels and fieldsets, focus-visible styles, and responsive classes. No customer-return Playwright/browser test was available in the existing browser test configuration, so no browser test was run.
- Firestore Rules emulator was not run in this phase. Phase 5.3.2 reported that Firebase CLI could not start the emulator because it received `EPERM` reading the protected user-level Firebase CLI config. Rules must not be described as emulator-verified.

## Remaining limitations

- Delivery evidence currently requires manual review because provider delivery timestamp semantics remain unconfirmed, as documented in Phase 5.3.2.
- Historical items without stable IDs require support review.
- Return approval remains a review state only; refunds and reverse logistics are out of scope.
- A successful Firestore Rules emulator run remains outstanding.
