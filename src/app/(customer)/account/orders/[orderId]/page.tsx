'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  ArrowLeft,
  MapPin,
  CreditCard,
  Banknote,
  ShoppingBag,
  Truck,
  Loader2,
  XCircle,
} from 'lucide-react';
import type { Order } from '@/types';
import { getOrderById } from '@/lib/firebase/firestore';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { formatCurrency, formatDate } from '@/lib/utils';
import { getRefundDisplay } from '@/lib/orders/refund-display';
import { isCustomerCancellationEligible } from '@/lib/orders/cancellation-eligibility';
import { getTaxPresentation } from '@/lib/orders/tax-presentation';
import { getCustomerShipmentDetails } from '@/lib/orders/customer-tracking';
import { SafeProductImage } from '@/components/product/SafeProductImage';
import { ReturnRequestForm } from '@/components/returns/ReturnRequestForm';

type CustomerCarrierShipment = {
  id: string;
  status: string;
  statusSource?: 'manual_admin' | 'shiprocket';
  courierName?: string;
  awbNumber?: string;
  trackingUrl?: string;
  bookedAt?: string;
  dispatchAt?: string;
  carrierConfirmedDeliveredAt?: string;
  itemCount: number;
  parcelCount: number;
  parcels: Array<{ id: string; title: string; unitNumber: number; status: string }>;
  contents?: Array<{ title: string; quantity: number }>;
  trackingTimeline: Array<{ receivedAt: string; currentStatus: string; shipmentStatus: string; scans: Array<{ date?: string; status?: string; activity?: string; location?: string }> }>;
};

type ManualRefundStatus = {
  status: 'approval_recorded' | 'manual_submission_recorded' | 'provider_processed_verified' | 'reconciliation_required';
  amountPaise: number | null;
  currency: string | null;
  updatedAt: string | null;
  reconciliationRequired: boolean;
};

function manualRefundMessage(refund: ManualRefundStatus) {
  if (refund.status === 'approval_recorded') return 'A refund has been approved. It has not yet been submitted to the payment provider.';
  if (refund.status === 'manual_submission_recorded') return 'Casaio recorded a manual refund submission. Provider confirmation is still pending; this is not confirmation that the refund was processed.';
  if (refund.status === 'provider_processed_verified' && refund.reconciliationRequired) return 'A signed Razorpay event reports that a refund was processed, but conflicting evidence requires further review. The financial record is not reconciled; please contact support.';
  if (refund.status === 'provider_processed_verified') return 'A matching Razorpay webhook confirms that a refund was processed. Casaio is still reconciling the financial record; this does not mean the full order was refunded.';
  return 'Refund activity needs reconciliation. Please do not request another payment or refund; contact support if you need help.';
}

export default function OrderDetailPage() {
  const params = useParams();
  const orderId = params?.orderId as string;

  const [order, setOrder] = useState<Order | null>(null);
  const [carrierShipments, setCarrierShipments] = useState<CustomerCarrierShipment[]>([]);
  const [manualRefundStatuses, setManualRefundStatuses] = useState<ManualRefundStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [cancelling, setCancelling] = useState(false);
  const [cancellationMessage, setCancellationMessage] = useState<string | null>(null);
  const [cancellationError, setCancellationError] = useState<string | null>(null);
  const paymentDisplay = order
    ? getRefundDisplay(order.payment.status, order.payment.razorpayRefundId)
    : null;

  useEffect(() => {
    async function fetchOrder() {
      if (!orderId) return;
      try {
        setLoading(true);
        const data = await getOrderById(orderId);
        setOrder(data);
        const refundResponse = await fetch(`/api/orders/${encodeURIComponent(orderId)}/manual-refund-status`, { cache: 'no-store' });
        if (refundResponse.ok) {
          const refundData = await refundResponse.json();
          setManualRefundStatuses(Array.isArray(refundData.refunds) ? refundData.refunds : []);
        }
        const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}/shipments`, { cache: 'no-store' });
        if (response.ok) {
          const result = await response.json();
          setCarrierShipments(Array.isArray(result.shipments) ? result.shipments : []);
        }
      } catch {
        // Fallback
      } finally {
        setLoading(false);
      }
    }

    fetchOrder();
  }, [orderId]);

  const canCancel = isCustomerCancellationEligible(order);

  const handleCancelOrder = async () => {
    if (!order || !canCancel) return;
    const confirmed = window.confirm(
      order.payment.method === 'razorpay'
        ? 'Submit a cancellation request for manual review? No refund will be submitted automatically, and the order will not be cancelled until the request is reviewed.'
        : 'Cancel this order?'
    );
    if (!confirmed) return;

    setCancelling(true);
    setCancellationError(null);
    setCancellationMessage(null);
    try {
      const response = await fetch(`/api/orders/${order.id}/cancel`, { method: 'POST' });
      const data = await response.json();
      const updatedOrder = await getOrderById(order.id);
      if (updatedOrder) setOrder(updatedOrder);
      if (!response.ok) throw new Error(data.error || 'Could not cancel this order.');

      setCancellationMessage(data.message || (data.reconciliationRequired
        ? 'Refund status requires review. Do not submit another payment or refund request.'
        : 'Order cancellation status updated.'));
    } catch (error) {
      setCancellationError(error instanceof Error ? error.message : 'Could not cancel this order.');
    } finally {
      setCancelling(false);
    }
  };

  if (loading) {
    return (
      <div className="py-24 flex flex-col items-center justify-center text-zinc-400">
        <Loader2 className="w-8 h-8 animate-spin mb-3 text-orange-600" />
        <p className="text-xs">Loading order details...</p>
      </div>
    );
  }

  if (!order) {
    return (
      <div className="py-16 text-center space-y-4">
        <div className="w-14 h-14 rounded-full bg-zinc-100 flex items-center justify-center text-zinc-400 mx-auto">
          <ShoppingBag className="w-6 h-6" />
        </div>
        <h3 className="font-serif text-lg font-bold text-zinc-900">Order Not Found</h3>
        <p className="text-xs text-zinc-500 max-w-sm mx-auto">
          We could not find the specified order or you may not have permission to view it.
        </p>
        <Link href="/account/orders">
          <Button variant="outline" size="sm" leftIcon={<ArrowLeft className="w-3.5 h-3.5" />}>
            Back to Orders
          </Button>
        </Link>
      </div>
    );
  }

  const taxPresentation = getTaxPresentation(order.shippingAddress.country, order.pricing.taxRate);

  return (
    <div className="space-y-6">
      {/* Top Navigation */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-6 border-b border-zinc-100 gap-4">
        <div className="flex items-center gap-3">
          <Link href="/account/orders">
            <button className="w-8 h-8 rounded-full border border-zinc-200 flex items-center justify-center text-zinc-500 hover:text-zinc-950 hover:border-zinc-300 transition-colors">
              <ArrowLeft className="w-4 h-4" />
            </button>
          </Link>
          <div>
            <div className="flex items-center gap-2.5">
              <h2 className="font-serif text-xl sm:text-2xl font-bold text-zinc-950">
                Order {order.orderNumber}
              </h2>
              <Badge variant="accent" size="sm" className="capitalize">
                {order.orderStatus.replace(/_/g, ' ')}
              </Badge>
            </div>
            <p className="text-xs text-zinc-500 mt-0.5">
              Placed on {formatDate(order.createdAt)}
            </p>
          </div>
        </div>

        <div className="text-right self-start sm:self-auto">
          <span className="text-[10px] text-zinc-400 uppercase tracking-wider block">
            Order Total
          </span>
          <span className="font-mono font-bold text-lg text-zinc-950">
            {formatCurrency(order.pricing.totalAmount)}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-orange-100 bg-orange-50/60 px-4 py-3">
        <p className="text-sm text-zinc-700">Need help with an item? Return requests are reviewed by Casaio.</p>
        <Link href="/account/returns" className="min-h-10 inline-flex items-center text-sm font-semibold text-orange-800 underline">View Return History</Link>
      </div>

      {cancellationError && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {cancellationError}
        </div>
      )}
      {order.payment.method === 'razorpay' && order.payment.status === 'pending' && (
        <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Online payment is still pending, so cancellation is unavailable until its status is confirmed. If the status is uncertain, do not pay again; contact support for help.
        </div>
      )}
      {cancellationMessage && (
        <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {cancellationMessage}
        </div>
      )}
      {order.cancellationStatus === 'processing' && !manualRefundStatuses.some((status) => status.status === 'provider_processed_verified') && (
        <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {order.payment.reconciliationRequired
            ? 'Cancellation and refund status require review. Do not request another payment or refund.'
            : order.payment.status === 'captured'
              ? 'Your cancellation request is under manual review. No refund has been submitted and the order is not yet cancelled. Casaio will update you after review.'
            : order.payment.status === 'refund_pending'
              ? 'Refund is processing. Your bank or payment method controls when it appears.'
              : 'Cancellation is being processed. Refund status will update after it is verified.'}
        </div>
      )}
      {order.cancellationStatus === 'completed' && (
        <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          Order cancelled. {order.payment.method === 'razorpay' && order.payment.status === 'refunded'
            ? 'Razorpay confirmed the refund; bank and payment-method posting times vary.'
            : 'No payment refund was needed for this cash-on-delivery order.'}
        </div>
      )}
      {order.payment.status === 'refund_failed' && order.cancellationStatus !== 'completed' &&
        !manualRefundStatuses.some((status) => status.status === 'provider_processed_verified') && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          The refund was not completed and the order remains active. Please contact support.
        </div>
      )}
      {manualRefundStatuses.map((status) => (
        <div key={`${status.status}:${status.updatedAt || ''}`} role="status" className={`rounded-lg border px-4 py-3 text-sm ${status.status === 'provider_processed_verified' ? 'border-sky-200 bg-sky-50 text-sky-950' : status.status === 'reconciliation_required' ? 'border-amber-200 bg-amber-50 text-amber-950' : 'border-zinc-200 bg-zinc-50 text-zinc-800'}`}>
          <p>{manualRefundMessage(status)}</p>
          {status.amountPaise !== null && <p className="mt-1 text-xs">Requested refund amount: {formatCurrency(status.amountPaise / 100)}</p>}
        </div>
      ))}
      {canCancel && (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={cancelling}
            isLoading={cancelling}
            leftIcon={!cancelling ? <XCircle className="w-4 h-4" /> : undefined}
            onClick={handleCancelOrder}
          >
            Cancel Order
          </Button>
        </div>
      )}

      {/* Shipment & Timeline Section */}
      <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/50 p-6 space-y-4">
        <h3 className="font-serif font-bold text-sm text-zinc-900 flex items-center gap-2">
          <Truck className="w-4 h-4 text-zinc-700" />
          <span>Fulfillment & Order Updates</span>
        </h3>

        <div className="relative pl-6 space-y-6 before:absolute before:left-2.5 before:top-2 before:bottom-2 before:w-0.5 before:bg-zinc-200">
          {order.statusTimeline && order.statusTimeline.length > 0 ? (
            order.statusTimeline.map((event, idx) => (
              <div key={idx} className="relative">
                <div className="absolute -left-6 top-0.5 w-3 h-3 rounded-full bg-zinc-950 ring-4 ring-white" />
                <p className="text-xs font-bold text-zinc-900 capitalize">
                  {event.status.replace(/_/g, ' ')}
                </p>
                <p className="text-xs text-zinc-600 mt-0.5">{event.note}</p>
                <p className="text-[10px] text-zinc-400 font-mono mt-1">
                  {formatDate(event.timestamp)}
                </p>
              </div>
            ))
          ) : (
            <div className="relative">
              <div className="absolute -left-6 top-0.5 w-3 h-3 rounded-full bg-zinc-950 ring-4 ring-white" />
              <p className="text-xs font-bold text-zinc-900">Order Confirmed</p>
              <p className="text-xs text-zinc-600 mt-0.5">
                Order received. Shipment status and any tracking details recorded for this order are shown below.
              </p>
              <p className="text-[10px] text-zinc-400 font-mono mt-1">
                {formatDate(order.createdAt)}
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Ordered Items Grid */}
      <section className="rounded-xl border border-zinc-200/80 bg-white p-6 space-y-3" aria-label="Carrier shipments">
          <h3 className="font-serif font-bold text-base text-zinc-950">Shipment tracking</h3>
          {carrierShipments.length === 0
            ? <p role="status" className="text-sm text-zinc-600">Shipping details have not been recorded yet. They will appear here when Casaio records the shipment.</p>
            : carrierShipments.map((shipment) => (
            <div key={shipment.id} className="border-t border-zinc-100 pt-3 text-sm text-zinc-700">
              <p className="font-medium capitalize">{shipment.status.replace(/_/g, ' ')} · {shipment.itemCount} item(s)</p>
              {shipment.statusSource === 'manual_admin' && <p className="text-xs text-zinc-500">Shipping status and dates recorded by Casaio from its shipping records; carrier confirmation may not be available.</p>}
              {shipment.courierName && <p>Courier: {shipment.courierName}</p>}
              {shipment.awbNumber && <p>Shipment master AWB: {shipment.awbNumber}</p>}
              {shipment.bookedAt && <p>Booking date recorded: {formatDate(shipment.bookedAt)}</p>}
              {shipment.dispatchAt && <p>{shipment.statusSource === 'manual_admin' ? 'Dispatch date recorded' : 'Dispatched'}: {formatDate(shipment.dispatchAt)}</p>}
              {shipment.carrierConfirmedDeliveredAt && <p>Carrier reported delivered: {formatDate(shipment.carrierConfirmedDeliveredAt)}</p>}
              {shipment.trackingUrl && <a href={shipment.trackingUrl} target="_blank" rel="noreferrer" className="text-orange-700 underline">Track shipment</a>}
              {shipment.parcels?.length > 0 && <ul className="mt-2 list-disc pl-5">{shipment.parcels.map((parcel) => <li key={parcel.id}>{parcel.title} · unit {parcel.unitNumber} · {parcel.status === 'measured' ? 'Packed and measured' : 'Preparing package'}</li>)}</ul>}
              {shipment.contents?.map((item, index) => <p key={`${item.title}-${index}`} className="mt-2">{item.title} · quantity {item.quantity}</p>)}
              {shipment.trackingTimeline?.length > 0 && <div className="mt-3"><p className="font-medium">Carrier updates</p>{shipment.trackingTimeline.map((event, index) => <div key={`${event.receivedAt}-${index}`} className="mt-1 text-xs"><p>{formatDate(event.receivedAt)} · {event.shipmentStatus || event.currentStatus}</p>{event.scans.map((scan, scanIndex) => <p key={scanIndex} className="pl-3 text-zinc-500">{scan.activity || scan.status}{scan.location ? ` · ${scan.location}` : ''}</p>)}</div>)}</div>}
            </div>
          ))}
      </section>
      <div className="rounded-xl border border-zinc-200/80 bg-white p-6 space-y-4">
        <h3 className="font-serif font-bold text-base text-zinc-950 pb-3 border-b border-zinc-100">
          Order Items ({order.items.length})
        </h3>

        <div className="divide-y divide-zinc-100">
          {order.items.map((item, idx) => {
            const shipment = getCustomerShipmentDetails(item);
            return (
            <div key={idx} className="py-4 first:pt-0 last:pb-0 flex items-center justify-between gap-4">
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="relative w-16 h-16 rounded-lg bg-zinc-100 overflow-hidden shrink-0 border border-zinc-200">
                  <SafeProductImage
                    productId={item.productId}
                    src={item.imageUrl}
                    alt={item.title}
                    sizes="64px"
                    fallbackIconClassName="h-6 w-6"
                  />
                </div>

                <div className="min-w-0">
                  <Link href={`/products/${item.slug}`}>
                    <h4 className="font-bold text-xs text-zinc-900 truncate hover:text-orange-700 transition-colors">
                      {item.title}
                    </h4>
                  </Link>
                  <p className="text-[11px] text-zinc-400">Sold by: {item.sellerStoreName}</p>
                  <p className="text-[11px] text-zinc-500 mt-1">
                    Qty: {item.quantity} × {formatCurrency(item.unitPrice)}
                  </p>
                </div>
              </div>

              <div className="text-right shrink-0">
                <span className="font-mono text-xs font-bold text-zinc-950">
                  {formatCurrency(item.totalPrice)}
                </span>
                <span className="block text-[10px] text-zinc-400 uppercase mt-0.5">
                  Supplier status: {item.fulfillmentStatus}
                </span>
                {shipment && (
                  <div className="mt-2 space-y-0.5 text-[10px] text-zinc-500">
                    <p>Supplier-reported shipment details</p>
                    {shipment.carrier && <p>Courier: {shipment.carrier}</p>}
                    {shipment.trackingNumber && <p>Tracking: {shipment.trackingNumber}</p>}
                    {shipment.dispatchedAt && <p>Dispatched: {formatDate(shipment.dispatchedAt)}</p>}
                    {shipment.deliveredAt && <p>Delivered: {formatDate(shipment.deliveredAt)}</p>}
                    {shipment.trackingUrl && <a href={shipment.trackingUrl} target="_blank" rel="noreferrer" className="text-orange-700 underline">Track shipment</a>}
                  </div>
                )}
                <ReturnRequestForm orderId={order.id} itemId={item.itemId} title={item.title} quantity={item.quantity} />
              </div>
            </div>
          );
          })}
        </div>
      </div>

      {/* 2-Column: Delivery Address & Pricing Breakdown */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Shipping & Payment Card */}
        <div className="rounded-xl border border-zinc-200/80 bg-white p-6 space-y-4">
          <div>
            <h4 className="font-serif font-bold text-sm text-zinc-950 flex items-center gap-2 mb-2">
              <MapPin className="w-4 h-4 text-zinc-700" />
              <span>Delivery Address</span>
            </h4>
            <div className="text-xs text-zinc-700 space-y-0.5">
              <p className="font-bold text-zinc-900">{order.shippingAddress.fullName}</p>
              <p className="text-zinc-500 font-mono">+91 {order.shippingAddress.phoneNumber}</p>
              <p className="pt-1">{order.shippingAddress.addressLine1}</p>
              {order.shippingAddress.addressLine2 && <p>{order.shippingAddress.addressLine2}</p>}
              <p>
                {order.shippingAddress.city}, {order.shippingAddress.state} —{' '}
                {order.shippingAddress.postalCode}
              </p>
            </div>
          </div>

          <div className="pt-4 border-t border-zinc-100">
            <h4 className="font-serif font-bold text-sm text-zinc-950 flex items-center gap-2 mb-2">
              {order.payment.method === 'razorpay' ? (
                <CreditCard className="w-4 h-4 text-zinc-700" />
              ) : (
                <Banknote className="w-4 h-4 text-zinc-700" />
              )}
              <span>Payment Details</span>
            </h4>
            <div className="text-xs space-y-1.5">
              <div className="flex justify-between">
                <span className="text-zinc-500">Method</span>
                <span className="font-medium text-zinc-900 uppercase">
                  {order.payment.method === 'razorpay' ? 'Online Payment' : 'Cash on Delivery'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-zinc-500">Status</span>
                <span className={`capitalize font-medium ${paymentDisplay?.tone === 'success'
                  ? 'text-emerald-700'
                  : paymentDisplay?.tone === 'error'
                    ? 'text-red-700'
                    : 'text-amber-700'}`}>
                  {paymentDisplay?.label}
                </span>
              </div>
              {paymentDisplay?.notice && (
                <p className="text-zinc-600" role={order.payment.status === 'refund_failed' ? 'alert' : 'status'}>
                  {paymentDisplay.notice}
                </p>
              )}
              {paymentDisplay?.reference && (
                <div className="flex justify-between gap-3">
                  <span className="text-zinc-500">Refund reference</span>
                  <span className="font-mono text-zinc-700 text-[11px]">{paymentDisplay.reference}</span>
                </div>
              )}
              {order.payment.razorpayPaymentId && (
                <div className="flex justify-between">
                  <span className="text-zinc-500">Transaction ID</span>
                  <span className="font-mono text-zinc-700 text-[11px]">
                    {order.payment.razorpayPaymentId}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Pricing Summary Card */}
        <div className="rounded-xl border border-zinc-200/80 bg-white p-6 space-y-3">
          <h4 className="font-serif font-bold text-sm text-zinc-950 pb-2 border-b border-zinc-100">
            Payment Summary
          </h4>

          <div className="space-y-2 text-xs">
            <div className="flex justify-between text-zinc-600">
              <span>{taxPresentation.itemsSubtotalLabel}</span>
              <span className="font-mono font-medium text-zinc-900">
                {formatCurrency(order.pricing.subtotal)}
              </span>
            </div>

            {order.pricing.discountAmount > 0 && (
              <div className="flex justify-between text-emerald-700 font-medium">
                <span>Discount ({order.couponApplied?.code})</span>
                <span className="font-mono">-{formatCurrency(order.pricing.discountAmount)}</span>
              </div>
            )}

            <div className="flex justify-between text-zinc-600">
              <span>Shipping charge</span>
              <span className="text-emerald-700 font-bold uppercase text-[11px]">
                {order.pricing.shippingFee > 0 ? formatCurrency(order.pricing.shippingFee) : 'No shipping charge recorded'}
              </span>
            </div>

            {typeof order.pricing.taxRate === 'number' && typeof order.pricing.taxAmount === 'number' && (
              <div className="flex justify-between text-zinc-400 text-[11px]">
                <span>{taxPresentation.taxLabel}</span>
                <span className="font-mono">{formatCurrency(order.pricing.taxAmount)}</span>
              </div>
            )}

            <div className="pt-3 border-t border-zinc-200 flex justify-between items-baseline font-bold text-zinc-950">
              <span className="font-serif text-base">Grand Total</span>
              <span className="font-serif text-xl font-mono">
                {formatCurrency(order.pricing.totalAmount)}
              </span>
            </div>
          </div>

          <div className="pt-4 border-t border-zinc-100">
            <Link href="/products" className="block w-full">
              <Button variant="outline" size="sm" className="w-full text-xs">
                Continue Shopping
              </Button>
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
