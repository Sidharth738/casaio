# Casaio Phase 4.9 — Shipment Readiness and Security Audit

**Audit date:** 2026-12-05  
**Scope:** Read-only audit of the shipment lifecycle, related checkout/payment flows, carrier trust, returns, future supplier earnings, Firestore/Storage boundaries, and installed Next.js security posture.  
**Verdict:** **Not ready for provider integration.**

## Executive verdict

The internal workflow is substantially safer than a direct carrier integration: shipping estimates are bound to a customer/cart/address, order creation consumes the quote transactionally, new shipment drafts require a current verified supplier pickup mapping, parcel claims are atomic, and shipment correction events cannot clear a reconciliation requirement. Customer shipment projections are intentionally narrower than the provider event records. Focused API, unit, Firestore Rules, and true Firestore contention tests mostly pass.

However, there is no application route that books a Shiprocket order, assigns an AWB, or requests a pickup. All shipment readiness is deliberately blocked pending MPS capability and commercial confirmation. The shared-key tracking webhook has not been validated against Shiprocket's supported webhook authentication and replay guarantees, so it must not be a supplier-earnings trigger. The accepted order does not snapshot wholesale cost or commission terms, and there is no post-delivery return or supplier-settlement ledger. The installed Next.js version also falls below the November 2026 security fix for the current 16.4 release line.

The implementation is suitable for continued isolated, non-production workflow testing. This is **not** a production-readiness assessment, and no production environment or provider account configuration was inspected.

## Audit boundaries and preserved state

- The initial Git status contained extensive pre-existing modified and untracked work, with no staged changes. It was not cleaned, stashed, reset, or otherwise restored.
- No application code, dependency, Firebase project setting, `.env.local`, or production setting was changed. The only Phase 4.9 repository addition is this report.
- `firestore-debug.log` was already modified. Its SHA-256 was `B3510558E60DCB50A24307F839F03E76A5C28D58FE135BBA9B6D20D500509FC1` before and after emulator tests; it was not modified by those tests.
- No live Shiprocket or Razorpay API calls, bookings, AWBs, pickups, cancellations, refunds, deployment, staging, or commits occurred. Emulator tests used `demo-casaio-rules`; test processes explicitly set the Shiprocket flags to `false` and Razorpay mode to `test`.
- `.env.local` and production environment values were not inspected. Therefore, this report confirms only that **this audit did not enable or invoke live operations**; it does not attest to the values configured in any deployment.

## Findings

### High — H1. Carrier delivery trust is not yet suitable for a settlement trigger

The tracking endpoint requires `x-api-key`, bounds the request body, normalizes known fields, matches one AWB, rechecks that AWB in a Firestore transaction, and records immutable event history. The key is compared using fixed-size SHA-256 digests and `timingSafeEqual`. The handler avoids logging provider payloads or AWBs. These are useful controls.

But the endpoint authenticates only possession of a static shared key. No Shiprocket signature, signed timestamp, freshness window, provider IP control, or independently verified event identity is checked. There is no webhook rate limit. Event processing matches the unique AWB but does not cross-check the optional provider order ID. Exact duplicate fingerprints are rejected, but a replay with changed meaningful fields can produce a new event identity. No unauthenticated path was found that directly updates shipment status; the risk is conditional on key disclosure, weak provider delivery configuration, or using the event as proof without confirming provider semantics.

The handler can set `carrierConfirmedDeliveredAt` from an accepted `delivered` status. That timestamp is Casaio receipt time, not independently verified proof of delivery. Until Shiprocket confirms its webhook authentication, replay behavior, event identity, and delivery semantics, this field must not authorize earnings or settlement.

**Evidence:** [tracking webhook](../src/app/api/delivery/tracking-webhook/route.ts), [webhook key comparison](../src/lib/shipments/webhook-auth.ts), [event normalization and deduplication](../src/lib/shipments/shiprocket-events.ts), [shipment status rules](../src/lib/shipments/shiprocket-events.ts).

**Required before settlement:** Obtain written confirmation of custom-header support or a supported signature scheme, signed timestamp/replay protections, provider event ID or other stable identity fields, delivery-proof semantics, event correction guarantees, and recommended source-IP controls. Establish an operational secret-generation and rotation procedure (including overlap/revocation and webhook reconfiguration). Keep settlement gated on a separately reviewed carrier-confirmation policy.

### High — H2. Multi-parcel provider booking is explicitly unavailable and unverified

Casaio represents each product unit as a separate parcel, adds tare once per unit, and groups parcels by supplier. Drafts for different suppliers are separate. The provider capability object currently returns `mps_not_verified` and `bookingAllowed: false`. `getShipmentReadiness` adds an MPS blocker for more than one parcel and always adds `commercial_values_unconfirmed`; therefore a multi-parcel shipment cannot become shipment-ready.

The Shiprocket client contains gated mutation methods for order creation, AWB assignment, and pickup, but repository call-site search found no application route invoking them. The internal draft route creates only a Casaio draft; it does not create a Shiprocket order. There is no code proving that Casaio's per-parcel snapshot or per-parcel quote can be translated to Shiprocket's MPS payload.

Shiprocket's public [MPS support article](https://support.shiprocket.in/support/solutions/articles/152000000706-what-is-multi-packet-shipment-how-to-create-it-) says MPS activation requires training, describes a single master AWB with individual package labels, and describes combined package weight/dimensions. The public [API documentation](https://apidocs.shiprocket.in/) does not by itself establish Casaio's account activation or an account-specific MPS API contract.

**Evidence:** [MPS capability gate](../src/lib/shiprocket/mps-capability.ts), [readiness calculation](../src/lib/shipments/shipment-readiness.ts), [Shiprocket client](../src/lib/shiprocket/client.ts), [draft-only admin route](../src/app/api/admin/shipments/route.ts).

**Required before booking:** Confirm account training/activation, MPS request fields and package-to-order-item mapping, rating/serviceability behavior, package limits and weight/dimension rounding, master-AWB and label semantics, pickup/cancellation/retry behavior, and webhook coverage for MPS. Implement and test a transactional, idempotent booking workflow only after this contract is approved.

### High — H3. Future supplier earnings cannot yet be calculated reproducibly

Product data can hold private `costPerItem`, and seller profiles hold a mutable `commissionRatePercent`, but checkout deliberately does not copy wholesale cost to `OrderItem`. The order item also has no commission rate/version, line-level discount or tax allocation, or per-unit final delivered quantity. Order pricing stores aggregate subtotal, discount, shipping, tax and total. The accepted quote snapshot stores the total shipping estimate and fingerprints, but not the private per-supplier quote lanes; the `ShippingCostVariance` type is not an implemented recording workflow.

The confirmed earning policy (wholesale basis, supplier-specific commission, seven-day return window, carrier-confirmed delivery, biweekly settlement, manual external payments, and prepaid-only) is not implemented as a ledger. No supplier earnings/settlement route or post-delivery return route was found. Existing cancellation/refund behavior is a pre-fulfillment cancellation flow and does not implement the seven-day return window or post-delivery/RTO adjustments.

Supplier fulfillment can set an order item to `delivered`; `computeOverallOrderStatus` may then set the overall order to `delivered`. The customer page explicitly labels this information “Supplier-reported shipment details,” and this path does not set the separate carrier shipment timestamp. Any future settlement must use an authenticated, independently approved carrier event and a return/refund ledger—not `orderStatus` or `OrderItem.fulfillmentStatus`.

**Evidence:** [order item and pricing types](../src/types/order.ts), [checkout order record](../src/app/api/orders/create/route.ts), [checkout validation's wholesale-cost exclusion](../src/lib/orders/checkout-validation.ts), [seller fulfillment route](../src/app/api/seller/orders/[orderId]/fulfillment/route.ts), [customer order details](../src/app/(customer)/account/orders/[orderId]/page.tsx), [refund attempt logic](../src/lib/payment/refund-attempts.ts).

**Required before settlements:** Define and approve the commercial allocation rules without inferring tax or discount treatment; snapshot the chosen wholesale basis and commission/version at order time; record item/unit delivery evidence, return-window dates, returns/refunds and adjustments; explicitly exclude historical COD; and build an auditable manual-settlement ledger with no bank-transfer automation.

### Medium — M1. Installed Next.js 16.4.2 is below the November 2026 patch

Both `package-lock.json` and the installed `node_modules/next/package.json` resolve to **Next.js 16.4.2**. The official November 2026 release lists **16.4.5** as patched for the 16.4 line; the current package registry reported **16.5.0** as latest when checked on the audit date.

The most directly relevant advisory is [GHSA-7qx7-33qx-rqx2](https://github.com/vercel/next.js/security/advisories/GHSA-7qx7-33qx-rqx2), a moderate SVG rejection bypass in the self-hosted Next Image optimizer. It affects Next.js 16.0.0–16.4.4 and is patched in 16.4.5. Casaio uses `next/image`, allows `firebasestorage.googleapis.com` as a remote image host, and the seller product-image Storage rule accepts any `image/*` MIME type. Thus an approved seller can potentially bypass the UI's raster-only upload checks by writing an SVG directly through the Firebase client; if production is self-hosted and uses the affected image optimizer, that creates the advisory's preconditions. The advisory describes parser/availability exposure; it does not establish direct RCE from this Casaio path.

Other November advisories are conditionally applicable but were not demonstrated in the current app: the Edge-cookie advisory requires setting cookies through `NextResponse` on an Edge route (the inspected Edge exchange-rate route does not set cookies); the fetched-response framing advisory requires returning a fetched response unchanged (the Telegram media proxy constructs a new response and does not forward upstream framing headers); cache-component advisories require cache features not found in `src` or `next.config.ts`. The October critical image-optimizer RCE and typed-array `use cache` RCE were patched in 16.4.1; the installed 16.4.2 is beyond those affected ranges.

**Upgrade options, not applied:** The lowest-change same-line fix is **16.4.5**. **16.5.0** was the latest published version checked; moving to that minor line requires normal App Router, image optimizer, TypeScript, and browser regression testing. The official [December security release notice](https://nextjs.org/blog/upcoming-nextjs-security-release-december-2026) scheduled another security release for December 15, with fixes expected on 16.5.x; recheck and apply that patch when published. No dependency was changed in this audit.

**Evidence:** [package manifest](../package.json), lockfile (`package-lock.json`), installed `node_modules/next/package.json`, [Next image configuration](../next.config.ts), [product image allowlist](../src/lib/products/image-source.ts), [seller product image component](../src/components/product/SafeProductImage.tsx), [Storage Rules](../storage.rules). Official release sources: [November 2026 release](https://nextjs.org/blog/november-2026-security-release), [October 14 update](https://nextjs.org/blog/nextjs-security-update-october-14-2026), [Next.js advisories](https://github.com/vercel/next.js/security/advisories?state=published).

### Medium — M2. Order history contradicts the charged shipping amount

Checkout computes and persists `pricing.shippingFee`, adds the accepted estimate to the payable total, and stores a quote snapshot. The customer order detail page nevertheless labels shipping “Complimentary.” This is a display inconsistency, not evidence that the customer is charged twice or that the saved total changes after checkout. It can mislead customers about the amount paid and weaken support/reconciliation records.

**Evidence:** [order creation and pricing](../src/app/api/orders/create/route.ts), [order pricing type](../src/types/order.ts), [customer order detail](../src/app/(customer)/account/orders/[orderId]/page.tsx).

### Low — L1. Server-side role authorization accepts a missing status on a privileged profile

`getServerUser` verifies the session cookie with revocation checking, requires current policy acceptance, reads the authoritative user document, and rejects `status === 'suspended'`. It does not require `status === 'active'` before returning an admin role. `UserStatus` currently only permits `active | suspended`, and no ordinary user write path can grant an admin role, so this is not an observed customer-to-admin escalation. However, a malformed/imported admin profile with a missing status could be accepted by Admin-SDK-backed routes; Firestore Rules reject a missing field during rule evaluation.

**Evidence:** [server authentication](../src/lib/firebase/server-auth.ts), [user status type](../src/types/user.ts), [Firestore role helpers](../firestore.rules).

**Recommendation:** Make server role authorization fail closed unless the user document has `status === 'active'`; add a focused missing/invalid-status route test.

### Low — L2. Legacy readiness test expects a more specific issue than the implementation emits

The failing test “missing pickup mapping, invalid address, and undersized parcel are separately reported” supplies a legacy parcel whose measured weight is **0.2 kg**, below the captured contents weight of **0.3 kg**, and expects `invalid_package_dimensions`. `getLegacyShipmentParcel` validates the measurement first and returns `null` on failure. `getShipmentReadiness` then treats the absent legacy parcel projection as ambiguous and emits `packaging_combination_requires_review`.

This behavior fails closed: the invalid parcel is not projected, physical readiness is false, and shipment readiness remains false. It does not silently convert invalid data into a valid parcel or rewrite historical records. The test's issue-code expectation is stale relative to that conservative legacy path. Do not merely change the expected issue: add regression coverage distinguishing (a) structurally unambiguous legacy data with invalid measurement from (b) ambiguous legacy package meaning; both must remain blocked, and neither may fabricate parcel tracking. A follow-up could report a specific invalid-measurement issue while retaining the fail-closed behavior.

**Evidence:** [legacy parcel projection](../src/lib/shipments/parcel-model.ts), [readiness issue selection](../src/lib/shipments/shipment-readiness.ts), [failing test](../src/lib/shipments/shipment-readiness.test.mjs), [customer projection tests](../src/lib/shipments/customer-projection.test.ts).

### Low — L3. Fingerprinting cannot distinguish some same-status events without scans or provider time

The fingerprint sorts normalized scans and ignores the envelope provider time when scans are present; tests confirm reordered scans and changed envelope timestamps dedupe while corrections remain distinct. If a valid provider event has no scans and no provider timestamp, two same-AWB events with the same status fields produce the same fingerprint. That is a conservative replay choice, but it can collapse a genuinely distinct status refresh. Conversely, scan dates remain part of the fingerprint, so provider revisions to scan timestamps can create a new event. Without a documented provider event ID or stable event contract, this ambiguity cannot be resolved safely by inventing one.

**Evidence:** [event identity](../src/lib/shipments/shiprocket-events.ts), [event identity tests](../src/lib/shipments/shiprocket-events.test.ts).

## Lifecycle trace

| Stage | Actual behavior and controls | Remaining gap / failure behavior |
|---|---|---|
| 1. Cart and shipping quote | The authenticated quote route reloads the customer's saved cart/address and current product, package, supplier, and pickup data. It calculates one parcel per unit, uses prepaid (`cod=0`) serviceability lookups, selects eligible quotes, and stores a private quote bound to user/cart/address fingerprints with an expiry. Per-user and aggregate lookup budgets, request deadlines, and default-off rate lookup gating are present. | No fallback quote is created when rate lookup is unavailable. The private quote contains supplier groups/rates; customers receive only the combined amount. |
| 2. Checkout and payment | `/api/orders/create` accepts only Razorpay for new orders, rejects client price authority, validates address/products/packages, requires terms and a current quote, and coordinates a checkout request/payment attempt. Payment capture is verified by HMAC signature and, outside simulation mode, a Razorpay payment fetch; the Razorpay webhook verifies its signature. | Live provider calls occur only if the corresponding production route is invoked; none occurred in this audit. Historical COD remains representable, not accepted for new checkout. |
| 3. Order and quote snapshot | In one Firestore transaction, the order, quote-consumption marker, active payment attempt, checkout request, stock, and applicable coupon state are committed. The order stores aggregate pricing and an accepted quote snapshot (quote ID, total shipping, currency, dates, destination PIN, fingerprints). The quote is consumed once. | The order snapshot intentionally omits per-supplier courier lanes and actual carrier cost. No line-level wholesale/commission/tax/discount allocation is retained for later earnings. |
| 4. Admin supplier assignment | Admin-only assignment validates captured payment, cancellability, item identity, supplier approval and active user status, then writes the item assignment and history transactionally. A reassignment requires a reason. | No explicit request idempotency key; transaction/state validation prevents invalid assignments, but retries depend on current state and caller refresh. |
| 5. Supplier acceptance and processing | Seller/admin route validates role; seller profile approval and user activity are checked; a Firestore transaction rechecks the order, captured payment, line identity and seller ownership, validates status transition, and writes timeline/history. Seller projections avoid exposing unrelated supplier lines. | Repeating an allowed same-status operation can create another history/timeline record. The pre-transaction seller-status read is not part of the order transaction. |
| 6. Packing and supplier dispatch | Supplier can move assigned items through processing/packed and provide carrier/tracking details. Customer UI explicitly labels this as supplier-reported. Supplier can also set `delivered`, which updates the order item and potentially overall order status. | Supplier tracking URL validation requires HTTPS but does not restrict host. Supplier-delivered state is not carrier confirmation and is unsafe as a future settlement trigger. |
| 7. Admin shipment draft | Admin-only route validates order/payment, packed items, stable line IDs, single-supplier ownership, active supplier profile, and pickup mapping inside a Firestore transaction. It snapshots destination, pickup address, mapping version, package data and creates shipment, line claims, unit claims and history atomically. Failed validation writes none. | Duplicate request after a committed response loss returns a claim conflict rather than the prior shipment; admin must refresh to recover. This is safe against duplicate booking but not a fully idempotent API response. |
| 8. Per-unit parcels | Each order item quantity expands to one stable parcel per unit, keyed by line and zero-based unit index. Package profile snapshots are immutable; contents weight and tare are retained per parcel. Claims prevent the same line/unit from joining another shipment. Different suppliers create separate shipments. | Package support is internal only; it does not establish provider MPS compatibility. |
| 9. Admin parcel measurement | Admin-only route validates a parcel's dimensions/gross weight and packaging-material confirmation, checks order/payment/supplier/mapping state, then transactionally updates the draft and records actor, time, and prior state. Transaction contention retries preserve distinct parcel changes. | No provider call follows measurement. There is no accepted commercial/invoice treatment yet, so a valid physical measurement alone cannot make the shipment ready. |
| 10. Shiprocket booking, AWB and pickup | The client has gated create-order, assign-AWB and pickup methods; the two feature gates are separate from read-only serviceability. No app route calls these mutation methods. | No live booking/AWB/pickup flow exists. Multi-parcel MPS and commercial readiness are explicitly blocked. |
| 11. Carrier webhook | Header key is checked before bounded JSON parsing. The event is normalized to an allowlist, matched to exactly one AWB, rechecked transactionally, deduplicated by a stable normalized fingerprint, and written to immutable event history. Server errors do not log payloads. | Shiprocket authentication support, event ID, replay/timestamp semantics, delivery proof, and source controls are unconfirmed. No webhook rate limit or freshness window is implemented. |
| 12. Shipment/parcel/customer tracking | Shipment status and master AWB are stored at shipment level. Customer route authorizes order owner/admin and returns a sanitized projection; it omits supplier IDs, pickup details, raw provider payload, actor IDs and internal audit data. Malformed legacy parcels are omitted without inventing parcel/tracking records. | Provider scans do not create independent parcel tracking. For MPS the public support article describes one master AWB; confirm whether package-level tracking is available/needed for Casaio. |
| 13. Carrier-confirmed delivery | A normalized delivery event can set shipment status and `carrierConfirmedDeliveredAt` using Casaio receive time, with optional provider timestamp retained separately. Supplier fulfillment does not set this shipment field. | Token-only webhook authenticity and lack of documented delivery proof mean this is not yet a safe financial trigger. |
| 14. Corrections and reconciliation | Carrier cancellation/RTO/review corrections set reconciliation required. Later events preserve the flag. Only the admin reconciliation endpoint can clear it; it requires a 10–1000 character reason and current `updatedAt`, checks both in a transaction, and records admin identity/time/reason/previous state. Concurrent stale reconciliation returns 409 rather than overwriting a newer carrier correction. | Reconciliation records an admin decision but does not itself verify external evidence. Any settlement integration needs an explicit policy for correction outcomes. |
| 15. Cancellation, returns and refunds | Customer cancellation is limited to eligible pre-supplier-work states. Online cancellation uses a durable, idempotent Razorpay refund attempt and verifies provider state; uncertain outcomes require reconciliation. Historical COD remains supported in old records. | No post-delivery return endpoint, seven-day return-window state machine, partial item/unit return workflow, or carrier RTO-to-refund linkage was found. New orders are prepaid-only. |
| 16. Future supplier earnings | No earnings, settlement, or payout API/ledger was found. Supplier payout details and commission percentage are mutable profile data; product wholesale cost is private product data, not an order-time item snapshot. | Do not use order delivered status, current product cost, or current commission rate to calculate settlements. Manual payment evidence, adjustment history, return closure and COD exclusion need separate audited records. |

## Multi-parcel and commercial integrity

| Requirement | Assessment |
|---|---|
| One parcel per product unit; stable line/unit link | Implemented internally and covered by tests. |
| Independent package snapshot per parcel; tare once per parcel | Implemented and covered by parcel-calculation tests. |
| Multiple parcels in one supplier shipment | Supported for Casaio drafts; blocked from Shiprocket booking until MPS is confirmed and implemented. |
| Separate suppliers create separate shipments | Implemented; verified by Firestore emulator test. |
| Master AWB and customer tracking | Shipment-level projection supports a master AWB; provider booking and actual event delivery remain unimplemented/unverified. |
| Customer's combined shipping quote and no post-checkout surcharge | Quote is combined and immutable order total includes the accepted shipping amount. No route changes customer total after checkout. Actual carrier-cost variance is not yet recorded. |
| MPS provider proof | Not established by internal parcels. Shiprocket account training/activation and the exact API, serviceability, labels, weight/dimension, pickup, cancellation, and tracking contract remain required. |

## Webhook and delivery security review

- **Token configuration:** handler reads `SHIPROCKET_WEBHOOK_TOKEN` from server environment and expects `x-api-key`. No production value was read. No rotation runbook or overlapping-key versioning mechanism was found.
- **Comparison:** hashes both supplied and expected strings with SHA-256 and uses `timingSafeEqual` on equal-length digests. Missing values fail closed.
- **Payload/error handling:** maximum body is 256,000 bytes; schema validates key fields and scan count; stored provider fields are bounded/selected; errors avoid provider payload logging. No configured request-rate limit or timestamp freshness window was found.
- **Deduplication/history:** normalized event identity sorts scans and does not invent a provider event ID. Event documents are created transactionally and retained as immutable history. Exact repeats dedupe. Same-status events without scans/time remain ambiguous.
- **Ordering/corrections:** lower-ranked late scans are retained but do not regress state; correction statuses set reconciliation. A replay with a materially different normalized identity may be accepted as a new event.
- **AWB correlation:** requires exactly one matching AWB and rechecks it in the transaction. Optional provider order IDs are retained but not cross-validated against the Casaio order/Shiprocket order.
- **Supplier delivery:** a supplier can write supplier fulfillment `delivered`; it remains separately labeled and must never be treated as carrier-confirmed.
- **Provider confirmation:** public API documentation describes Bearer authorization for Casaio's outbound API calls; it does not establish how Shiprocket signs or authenticates inbound webhooks. Confirm custom header support, signatures/timestamps, IPs, stable event identity, replay, and proof-of-delivery semantics with Shiprocket before relying on webhook delivery.

## Next.js version and advisory assessment

| Evidence/advisory | Assessment for installed 16.4.2 |
|---|---|
| Installed and locked version | `16.4.2` in both lockfile and installed package. |
| [GHSA-7qx7-33qx-rqx2](https://github.com/vercel/next.js/security/advisories/GHSA-7qx7-33qx-rqx2), Nov 3 2026 | **Affected** (16.0.0–16.4.4); patch is **16.4.5**. Conditional self-hosted Next Image SVG processing exposure; Casaio's remote image allowlist and permissive seller `image/*` Storage rule provide a plausible attacker-controlled SVG path. |
| [GHSA-f3mh-rxg3-f5g2](https://github.com/vercel/next.js/security/advisories/GHSA-f3mh-rxg3-f5g2), Nov 3 2026 | Version range affected through 16.4.4; patched 16.4.5. Not demonstrated in app: the inspected Edge route returns JSON and does not set cookies through `NextResponse`. |
| [GHSA-pc58-hwjq-p385](https://github.com/vercel/next.js/security/advisories/GHSA-pc58-hwjq-p385), Nov 3 2026 | Version range affected through 16.4.4; patched 16.4.5. Self-hosted HTTP/1.1 proxy preconditions and unchanged upstream response forwarding are required. The Telegram proxy builds a new response with selected headers; no matching vulnerable pattern was found. |
| November cache advisories | Patched in 16.4.5. No `'use cache'`, `unstable_cache`, Cache Components configuration, or relevant cache usage was found in application source. |
| [GHSA-2464-fhr4-w9xw](https://github.com/vercel/next.js/security/advisories/GHSA-2464-fhr4-w9xw) and [GHSA-673q-mjm6-r5xr](https://github.com/vercel/next.js/security/advisories/GHSA-673q-mjm6-r5xr), Oct 14 2026 | Critical advisories affected through 16.4.0 and patched in 16.4.1. Installed 16.4.2 is outside those published affected ranges. |
| [December security release notice](https://nextjs.org/blog/upcoming-nextjs-security-release-december-2026) | As of audit date, another release was scheduled for Dec 15, with fixes expected on 16.5.x. Recheck then. |
| Upgrade option | Lowest-risk patch within current 16.4 line: 16.4.5. Registry latest checked: 16.5.0. No upgrade was made. A 16.5 minor update should be regression-tested against App Router handlers, `next/image`, payment flows, and browser tests. |

The project's deployment target was not established during this audit. The SVG advisory's practical exposure therefore depends on whether production is self-hosted with Next's image optimizer; regardless, patch to a fixed version and constrain Storage MIME types to the image formats actually accepted by the product workflow.

## Readiness matrix

| Area | Status | Basis |
|---|---|---|
| Checkout shipping quote | **Ready with controls** | Server recalculation, quote expiry/fingerprints, acknowledgement, rate limits, default-off read-only provider gate. |
| Order shipping snapshot | **Ready for customer total** | Accepted combined shipping amount and quote identity are saved transactionally; supplier lanes/actual cost are not part of the order snapshot. |
| Supplier pickup mapping | **Ready for internal drafts** | Supplier ownership, active/verified state, address/PIN and version are checked within draft transaction. |
| Parcel creation | **Ready internally** | One parcel/unit; immutable snapshots and line/unit claims are transactional. |
| Parcel measurement | **Ready internally** | Admin-only transactional measurement and history; no provider booking follows. |
| Multi-supplier shipments | **Ready internally** | Separate supplier shipments verified against Firestore emulator. |
| Shiprocket MPS | **Blocked** | Account training/activation, request/response semantics, and operational capability unverified; code blocks booking. |
| AWB assignment | **Not implemented** | Gated client method exists; no application call site/route found. |
| Tracking webhook | **Not ready for production financial reliance** | Shared static key, provider auth/replay/event semantics unconfirmed; no timestamp/signature/IP verification. |
| Delivery confirmation | **Not ready for settlement** | Receipt timestamp is derived from accepted webhook; no independently verified proof-of-delivery policy. |
| Reconciliation | **Ready as an admin state transition** | Admin authorization, required reason, optimistic concurrency and immutable audit history. |
| Returns/refunds | **Partial** | Pre-fulfillment cancellation/refund attempts exist; post-delivery seven-day returns and RTO integration absent. |
| Supplier earnings | **Not implemented** | Missing order-time commercial basis, delivery/return ledger, settlement ledger and manual payout evidence. |
| Production security configuration | **Unverified / blocked** | Next.js patch required; hosting, secrets, webhook support, production flags and account settings were not inspected. |

## Remediation roadmap

| Phase | Dependencies | Acceptance criteria |
|---|---|---|
| 1. Patch framework and close upload-type gap | No provider dependency | Upgrade to at least 16.4.5 (or a reviewed later fixed version); restrict product Storage uploads to allowed raster MIME types; typecheck, targeted lint, unit/API/browser regression pass. |
| 2. Confirm provider contracts and credentials | Shiprocket account owner/support | Written MPS enablement, exact API fields/responses, rate semantics, labels, AWB, pickup/cancel/retry, webhook auth, event identity, replay and delivery proof documented. No operations flag enabled until approved. |
| 3. Harden carrier event trust | Phase 2 | Supported provider authentication and replay controls verified in tests; key rotation runbook; distinct event identity policy; AWB/order correlation; immutable history; no supplier/status-only settlement path. |
| 4. Implement MPS booking and recovery | Phases 1–3 | Idempotent booking state machine, request fingerprint/provider reference, safe timeout reconciliation, master AWB handling, labels, pickup/cancellation recovery, emulator and mocked-provider tests. Controlled non-production account verifies exact payloads before enabling live operations. |
| 5. Approve financial/return rules and snapshots | Product, finance and tax review | Approved allocation rules; immutable order-time wholesale/commission versions; discounts/tax/shipping allocations; return/refund adjustments and seven-day window; carrier-confirmed delivered quantity; prepaid-only historical policy. |
| 6. Add supplier settlement ledger | Phase 5 | Auditable biweekly manual settlement batches, immutable line-level evidence, reconciliation workflow, proof of external payment, and explicit exclusion of historical COD; no automatic bank transfer. |
| 7. Final controlled go-live gate | All earlier phases | Re-run Firestore/Storage Rules, contention, API authorization, Playwright, typecheck/lint and build in isolated output; independently verify production flags/secrets/account configuration and incident/rotation procedures. |

## Explicit blockers before live Shiprocket booking

1. Shiprocket MPS training/activation and the account-specific API contract are unconfirmed.
2. No booking/AWB/pickup route or idempotent provider recovery state machine exists.
3. Shipment readiness intentionally blocks MPS and unconfirmed commercial/invoice treatment.
4. Production webhook authentication, timestamp/replay defenses, stable event identity, delivery proof semantics, and token rotation are unconfirmed.
5. Next.js 16.4.2 should be patched to at least 16.4.5 (or a reviewed later patched release); production hosting topology is unknown.
6. The seven-day return process and future supplier-earnings snapshots/ledger are not implemented. Carrier events must not trigger settlement before these controls exist.
7. Production feature-flag values, Shiprocket credentials/account, webhook registration, and Razorpay configuration were intentionally not inspected; they remain separate operational verification gates.

## Validation results

| Check | Result |
|---|---|
| Shipment model/readiness/webhook tests | **38 passed, 1 failed.** The one failure is the existing legacy issue-code expectation described in L2. |
| Reconciliation UI helper tests | **6 passed, 0 failed.** |
| Shipping quote, parcel calculation and Shiprocket client/MPS tests | **31 passed, 0 failed.** |
| Shipment/order/payment API and authorization tests | **135 passed, 0 failed.** |
| Firestore Rules emulator tests | **36 passed, 0 failed.** Used the local `demo-casaio-rules` Firestore emulator. |
| True Firestore shipment contention emulator tests | **6 passed, 0 failed.** Covered simultaneous same-line draft requests, simultaneous same-unit claims, failed transaction atomicity, separate suppliers, and concurrent correction/reconciliation. |
| Phase 4.8 browser suite | **6/6 passed in the prior Phase 4.8.1 run**, covering warning/dialog, successful resolution and persisted history, stale update, failed request/retry, duplicate submission, and unauthenticated/customer denial. **Not rerun in this audit** because its configured `.next/shipment-playwright` and `.playwright-output/shipment-reconciliation` destinations already contain artifacts and the config hard-codes those paths. |
| TypeScript | `npx tsc --noEmit` — **passed**. |
| Targeted ESLint | **Passed** for shipment, shipping, tracking, order/payment, and server-auth paths. |
| Storage Rules emulator tests | **Not rerun**; Storage rules were inspected read-only. |
| Production build | **Not run** to avoid overwriting existing `.next` artifacts. |

An initial combined emulator invocation ran the Firestore Rules and shipment emulator suites against the same database concurrently; database clearing caused lock/time-out failures. The suites were rerun separately against the local demo Firestore emulator and each passed. Emulator output/logs were isolated under the session directory, ports were stopped afterward, and the repository `firestore-debug.log` hash remained unchanged.

## Remaining risks

- The audit did not inspect production settings, account permissions, provider credentials, network topology, or deployed Next.js hosting.
- Shiprocket's webhook and MPS account-specific behavior requires provider confirmation; public docs are not a substitute for account validation.
- The legacy readiness test is still red and should receive a behavior-focused regression update only after the desired issue-code semantics are agreed.
- The `Complimentary` shipping display and non-active/missing-status authorization hardening remain unchanged pending approval.
- No production readiness claim is made.
