# Shiprocket Phase 3: parcel-based shipping estimates

## Scope and gates

Checkout quotes use the read-only Shiprocket Courier Serviceability endpoint. This phase creates no Shiprocket order, shipment, AWB, label, or pickup. `SHIPROCKET_OPERATIONS_ENABLED` remains `false`. Rate reads have their own `SHIPROCKET_RATE_LOOKUPS_ENABLED` gate, defaulting to `false`; quotes remain unavailable until an operator explicitly enables this read-only capability in a runtime environment. `SHIPROCKET_QUOTE_TTL_SECONDS` defaults to 900 seconds and accepts values from 60 to 3600 seconds. These code defaults do not change production configuration.

The authenticated server accepts a saved delivery-address reference. It reloads the user's saved cart and address, current product records, private package assignments, active packaging profiles, and verified supplier pickup mappings. It does not accept client-supplied rates, dimensions, weights, supplier IDs, pickup PINs, or shipping amounts.

## Parcel model

Option A remains in effect: each product unit is estimated as a separate parcel. Different products and units are never combined. The parcel uses its profile's centimetre dimensions and has gross weight `contents weight + one tare weight`. The implementation rejects fractional-centimetre dimensions because the documented rate fields are integer centimetres; it does not round. Weight is sent in kilograms as a decimal string without arbitrary rounding. Each supplier is a separate group, and every parcel gets an independent rate lookup.

One product unit is one estimated parcel. The current implementation permits at most **30 parcels per quote**, with at most **five concurrent provider lookups**. The overall quote-request deadline is **90 seconds** and the route declares `maxDuration = 120` seconds as a platform ceiling. This is an operational limit, not a delivery or response-time promise; confirm the deployed Vercel plan supports the route duration before enabling rate lookups. Product profile dimensions are estimates for rate requests; final outer dimensions can differ after packing material and handling. Admins record final measured packages on shipment drafts.

The authenticated user may request at most **5 quote requests per 5 minutes**. The distributed global limit is **120 serviceability HTTP requests per 60 seconds**. A per-user distributed lease allows only one active provider-fan-out calculation at a time and lasts **125 seconds**. Each actual serviceability HTTP request is charged immediately before it is sent, including a single safe GET retry after HTTP 401; a second 401 is not retried. Production rate-limit failures fail closed. These controls require a shared production Upstash configuration; the repository does not verify production settings.

Quote lifetime defaults to **15 minutes** (`SHIPROCKET_QUOTE_TTL_SECONDS`), configurable from 60 to 3600 seconds. Expired quotes cannot be used to place an order.

The deadline bounds waiting for Firestore reads using a timeout race, but the Firestore Admin SDK does not expose cancellation for those reads. Such a read may finish in the background; its late result is ignored. The quote-writing Firestore transaction is not abandoned via `Promise.race`: the transaction checks the deadline before and after its read and before scheduling writes. If the transaction or its final commit itself stalls, the SDK cannot be forcibly cancelled; the route checks the deadline after it completes and does not return the quote unless it completed within the deadline.

## Rate lookup and selection

The read-only request is `GET /v1/external/courier/serviceability/` with pickup PIN, delivery PIN, `cod=0` (prepaid query), weight, and integer length, breadth, and height. Shiprocket's public documentation describes scalar package inputs for a parcel and lists available courier companies and freight charges; the implementation issues one lookup per parcel. It requires provider status 200, an available-courier array, a positive courier ID, a name, `blocked=0`, and a positive INR freight charge with at most paise precision. It selects the lowest eligible returned freight amount, breaking ties by courier ID. Missing or malformed fields fail closed; there is no zero-charge fallback and no delivery-date claim. This feature estimates customer shipping only; it does not create a Shiprocket order, shipment, AWB, label or pickup request.

Reference: [Shiprocket Courier Serviceability API](https://apidocs.shiprocket.in/). Verify the API contract and Casaio account behavior before enabling rate lookups.

## Quote persistence and checkout

Quotes are server-created in private `shippingQuotes` documents with a random ID, owner, creation/expiry timestamps, INR total, private per-supplier and per-parcel rate snapshots, courier identity, package and pickup snapshots, and cart/address fingerprints. Client Firestore access is denied. The customer response contains only quote ID, combined INR amount, parcel count, and expiry.

Checkout displays one combined estimated shipping charge. It obtains a replacement quote when cart inputs or the selected address change and refreshes at expiry. A changed shipping amount requires explicit acknowledgement before a new order. The create-order API verifies quote ownership, address, cart/package fingerprint, expiry, currency, positive fee, and unused status again. Order creation and `shippingQuoteConsumptions/{quoteId}` are committed in one Firestore transaction. Replaying the same checkout request returns its existing order; the consumed quote cannot create another order. The order stores an accepted quote summary and the shipping fee in its pricing. Razorpay uses the persisted order total in INR.

Tax calculation remains unchanged. This phase does not decide whether shipping is taxable or how item tax, invoice declarations, discounts, or declared value should be allocated among supplier shipments.

## Actual freight variance

The accepted shipping fee is never changed after checkout. A separate `shippingCostVariance` structure can record estimated and actual freight amount, currency, supplier shipment reference, cost source/reference, and timestamp after an authoritative actual cost is available. It does not trigger a customer charge or modify the order total. Confirm the authoritative actual-cost field in the Shiprocket account/API before recording it.

## Fail-closed behavior and dependencies

Quote creation and new-order checkout stop when a profile or contents weight is missing or invalid, a profile is inactive, a pickup mapping is not active/verified, a PIN is invalid, a parcel exceeds its configured gross weight, dimensions are fractional, no eligible courier is returned, the provider fails, or a quote is expired, mismatched, or consumed. Checkout does not fall back to free shipping.

Before enabling rate lookups, Casaio still needs to verify pickup mappings, confirm rate behavior and eligible courier methods with Shiprocket, and confirm invoice/declared-value and tax allocation with the owner and a qualified tax adviser. Live serviceability, account permissions, provider rate limits, and Vercel function duration were not verified here. Tracking and live shipment operations remain outside this phase.
