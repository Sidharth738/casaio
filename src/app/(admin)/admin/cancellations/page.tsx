'use client';

import { useCallback, useEffect, useState } from 'react';

type Candidate = {
  id: string; orderNumber: string; orderStatus: string; cancellationStatus: string; paymentStatus: string; paymentMethod: string;
  reconciliationRequired: boolean; carrierConfirmedDelivered: boolean; eligible: boolean;
  items: Array<{ title: string; quantity: number | null; supplier: string; fulfillmentStatus: string }>;
};

export default function AdminCancellationsPage() {
  const [orders, setOrders] = useState<Candidate[]>([]);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    const response = await fetch('/api/admin/orders/cancellations', { cache: 'no-store' });
    const body = await response.json().catch(() => ({}));
    if (response.ok) setOrders(Array.isArray(body.orders) ? body.orders : []);
    else setMessage(body.error || 'Could not load orders.');
  }, []);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);

  const cancel = async (orderId: string) => {
    setBusy(orderId); setMessage('');
    try {
      const response = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/cancel`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `admin_cancel_${crypto.randomUUID()}` },
        body: JSON.stringify({ reason: reasons[orderId] || '' }),
      });
      const body = await response.json().catch(() => ({}));
      setMessage(body.message || body.error || (response.ok ? 'Request recorded.' : 'Cancellation was not completed.'));
      await load();
    } catch { setMessage('The result is uncertain. Refresh the order status before taking another action.'); }
    finally { setBusy(null); }
  };

  return <main className="mx-auto max-w-6xl space-y-6 p-4 sm:p-8">
    <header><h1 className="text-3xl font-semibold">Admin order cancellations</h1><p className="mt-2 text-sm text-zinc-600">Only captured Razorpay orders with no supplier work, delivery evidence, or open payment reconciliation can be cancelled here. Multi-supplier items are checked together.</p></header>
    <button type="button" onClick={() => void load()} className="rounded border px-3 py-2 text-sm">Refresh</button>
    {message && <p role="status" className="rounded border bg-white p-3 text-sm">{message}</p>}
    {orders.map((order) => <section key={order.id} className="space-y-4 rounded-xl border bg-white p-5">
      <div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="font-semibold">{order.orderNumber}</h2><p className="text-xs text-zinc-500">{order.id}</p></div><div className="text-sm">Order: {order.orderStatus} · Payment: {order.paymentMethod} / {order.paymentStatus} · Cancellation: {order.cancellationStatus}</div></div>
      <ul className="divide-y rounded border">{order.items.map((item, index) => <li key={`${item.title}:${index}`} className="flex flex-wrap justify-between gap-2 p-3 text-sm"><span>{item.title} × {item.quantity ?? '?'} <span className="text-zinc-500">· {item.supplier}</span></span><strong>{item.fulfillmentStatus}</strong></li>)}</ul>
      {order.reconciliationRequired && <p className="text-sm text-amber-800">Payment reconciliation is open; cancellation is blocked.</p>}
      {order.carrierConfirmedDelivered && <p className="text-sm text-amber-800">Carrier-confirmed delivery exists; cancellation is blocked.</p>}
      {order.eligible ? <div className="space-y-2"><label className="block text-sm font-medium" htmlFor={`reason-${order.id}`}>Required cancellation reason</label><textarea id={`reason-${order.id}`} value={reasons[order.id] || ''} onChange={(event) => setReasons((current) => ({ ...current, [order.id]: event.target.value }))} minLength={10} maxLength={500} rows={2} className="w-full rounded border p-2" /><button type="button" disabled={busy === order.id || (reasons[order.id] || '').trim().length < 10} onClick={() => void cancel(order.id)} className="rounded bg-zinc-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{busy === order.id ? 'Processing…' : order.paymentMethod === 'razorpay' ? 'Request cancellation and manual refund review' : 'Cancel historical COD order'}</button></div> : <p className="text-sm text-zinc-500">Not eligible in this workflow. Supplier work, payment state, reconciliation, or delivery may require manual review.</p>}
    </section>)}
    {orders.length === 0 && <p className="rounded border bg-white p-8 text-center text-sm text-zinc-500">No pending or confirmed orders found.</p>}
  </main>;
}
