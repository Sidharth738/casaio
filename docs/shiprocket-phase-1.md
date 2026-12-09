# Shiprocket integration foundation (Phase 1)

## Runtime configuration

Set these server environment variables when enabling the integration. Values are intentionally blank in `.env.example`:

- `SHIPROCKET_EMAIL`
- `SHIPROCKET_PASSWORD`
- `SHIPROCKET_WEBHOOK_TOKEN` — same shared key configured for the provider webhook's `x-api-key` header.
- `SHIPROCKET_API_TIMEOUT_MS` — optional, defaults to 10 seconds and is bounded to 1–60 seconds.
- `SHIPROCKET_OPERATIONS_ENABLED` — stays `false` until the owner approves live shipment mutations and the missing shipment inputs are added.

Shiprocket access tokens are held server-side and cached only in a warm server process. Safe reads may authenticate again after a 401. Mutating requests are never automatically replayed after ambiguous responses. Do not log credentials, tokens, webhook headers, or provider payloads.

## Pickup locations

The admin page `/admin/shipments` can verify an already registered provider pickup location and map it to one approved, active supplier. The server checks that the provider location is active and phone verified, then matches supplier contact and address fields before saving an immutable address snapshot. Suppliers cannot choose a location. This flow only reads the provider's existing location list; it does not register or update a location. Mapping changes affect future shipment drafts only.

The Shiprocket pickup location API requires a pickup name and contact/address fields including email, phone, address, city, state, country, and PIN code. Provider documentation also lists latitude/longitude as parameters for location creation. Casaio does not implement location creation in this phase.

## Shipment records and provider operations

Shipment documents live in the server-owned `shipments` collection, with immutable events in each shipment's `events` subcollection. A shipment groups one or more packed order item IDs for a single supplier; separate suppliers require separate shipments. A transaction creates item claim records so an order item cannot be placed in two shipment drafts. Only non-cancelled orders with persisted captured Razorpay payment qualify.

The server-only provider client has separate typed functions for adhoc order creation, AWB assignment, pickup request, tracking lookup, and pickup-location lookup. The admin UI currently creates only an internal draft. Casaio's product/order data does not contain parcel weight/dimensions or an approved per-line carrier invoice/tax/discount allocation, so no provider order, AWB, pickup, label, or manifest operation is exposed. Do not enable provider mutations until those values and an operator review step are implemented.

## Tracking webhook

Configure Shiprocket to POST to `/api/delivery/tracking-webhook` and send the configured token in `x-api-key`; confirm directly with Shiprocket that this custom-header authentication is supported for Casaio's account. The handler accepts the observed envelope fields `awb`, `courier_name`, `current_status`, `current_status_id`, `shipment_status`, `shipment_status_id`, `current_timestamp`, order identifiers, and bounded `scans`. It fails closed when the server token is missing, compares fixed-size SHA-256 digests with `timingSafeEqual`, validates and bounds the body, requires exactly one known AWB, and records an immutable event. Events with scans use normalized statuses and sorted scan identity while ignoring the envelope timestamp; events without scans retain that timestamp to avoid collapsing potentially distinct events. Provider event IDs are not assumed because none has been confirmed in the documented envelope. Duplicate events are acknowledged idempotently. Unknown or ambiguous AWBs do not change a shipment.

The token is a server-only shared secret and is never logged or returned in errors. Use a randomly generated secret with at least 256 bits of entropy in a secret manager; do not put it in client-prefixed environment variables or source control. Rotation requires coordination: provision a new secret, update the provider's configured header and the server secret as one controlled operation, then verify delivery and retire the old value. The current receiver has no dual-token overlap window, signature verification, timestamp/replay check, or provider IP allowlist. Confirm with Shiprocket whether it supports signed payloads, timestamped signatures, source IP ranges, custom-header rotation/overlap, and documented stable event IDs before relying on webhook authenticity beyond the shared key.

For the overall shipment state Casaio uses `shipment_status_id` (rather than the scan/current-status code). Known statuses include delivered (7), cancelled (8), RTO initiated/delivered (9/10), out for delivery (17), in transit (18), undelivered (21), and partial delivery (23). Unknown values are retained as exceptions for review. Late lower-rank updates do not regress the projection. Cancellation, return-to-origin, and delivery-review corrections require reconciliation; later carrier events cannot clear that flag. Only the server-authorized admin reconciliation action can clear it, and that action records the admin, time, reason, previous state, and expected shipment version. No proof-of-delivery field is assumed. Provider date text is retained verbatim; the server receipt timestamp is used for carrier-confirmed delivery because provider timezone semantics are not established.

The customer endpoint returns only carrier name, AWB, status, safe HTTPS tracking URL, dispatch/delivery timestamps, and item count for the authenticated order owner. Supplier-entered fulfilment status and tracking remain separate and are labeled as supplier reported.

Carrier delivery events are not a supplier earnings or settlement signal. Before one can affect earnings or settlement, obtain Shiprocket's written confirmation for Casaio's account of authenticated event delivery, stable event identity, status meanings and correction/return behavior, delivery proof availability and integrity, retry/order guarantees, timezone semantics, and courier-specific behavior. Independently define and validate the Casaio financial policy for when earnings become payable, how disputes/returns/reversals are handled, and how the event maps to an actual provider settlement record. Do not trigger payouts from a delivered status or tracking webhook alone.

## Remaining operational checks

Before production setup, the owner must configure the webhook and secret, confirm active/phone-verified pickup locations, verify address matching, and confirm provider event formats/status IDs against Casaio's account and enabled courier services. Webhook delivery retries, ordering guarantees, and account-specific event variations should be confirmed with Shiprocket. Admin event history shows accepted events; authentication failures and unknown-AWB deliveries are intentionally not stored with untrusted payloads.

Official references: [Shiprocket API documentation](https://apidocs.shiprocket.in/) and [Shiprocket public API workspace](https://www.postman.com/shiprocketdev/shiprocket-dev-s-public-workspace/documentation/qu05zax/shiprocket-api).
