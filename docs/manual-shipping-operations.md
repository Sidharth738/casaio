# Casaio manual shipping procedure

This procedure records shipments arranged by Casaio staff outside Shiprocket. The application does not book a carrier, create an AWB, schedule pickup, or verify delivery.

1. Confirm the order is active and its Razorpay payment is persisted as captured. Resolve any payment or cancellation review before shipping.
2. Confirm the supplier has packed the selected items. Create one manual shipment record per supplier; never combine items assigned to different suppliers.
3. Use the admin Shipments page to select the order and packed items, then create the manual record. The server claims the selected order-item units so they cannot be added to another shipment record.
4. After arranging the carrier shipment, record the carrier name, tracking/AWB number, booking date, and optional HTTPS tracking URL. Record a dispatch date and status only from Casaio's shipping records. Add internal notes only when useful for operations; they are not shown to customers.
5. Save later status/date corrections through the same form. Each save uses the loaded shipment version and creates an append-only audit record with the authenticated admin and server UTC timestamp. If the record changed, refresh and review it before saving again.
6. Do not manually set Delivered. A tracking number, carrier receipt, admin-entered status, or customer statement is not carrier-confirmed delivery. Only the existing authenticated and matched Shiprocket delivery-event path can set carrier delivery evidence. Continue existing return evidence review; do not start the return window from a manually entered date.
7. Tell customers that manually recorded statuses and dates are based on Casaio's records and may not be carrier-confirmed. Do not promise a delivery estimate or claim tracking availability unless a valid tracking link was recorded.

Manual shipment records do not change payment, order totals, supplier fulfillment states, return eligibility, refund state, or inventory. Shiprocket booking operations remain separately gated.
