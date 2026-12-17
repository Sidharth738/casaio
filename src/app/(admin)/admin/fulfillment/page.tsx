'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { Button } from '@/components/ui/Button';
import { formatDate } from '@/lib/utils';

type AssignmentItem = {
  itemId?: string;
  legacyItemIndex: number;
  productId: string;
  variantSku?: string;
  title: string;
  sellerId: string;
  sellerStoreName: string;
  fulfillmentStatus: string;
  assignmentHistory?: Array<{ previousSupplierId: string | null; newSupplierId: string; actorId: string; timestamp: string; reason?: string }>;
  fulfillmentHistory?: Array<{ from: string; to: string; actorId: string; timestamp: string; reason?: string }>;
};
type AssignmentOrder = { id: string; orderNumber: string; createdAt: string; customerName?: string; items: AssignmentItem[] };
type SupplierOption = { id: string; storeName: string };

export default function AdminFulfillmentPage() {
  const { user } = useAuth();
  const [orders, setOrders] = useState<AssignmentOrder[]>([]);
  const [suppliers, setSuppliers] = useState<SupplierOption[]>([]);
  const [targetSuppliers, setTargetSuppliers] = useState<Record<string, string>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/admin/orders/assignments', { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not load eligible orders');
      setOrders(data.orders || []);
      setSuppliers(data.sellers || []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load eligible orders');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => {
    if (!user) return;
    const timer = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(timer);
  }, [user, load]);

  const assign = async (order: AssignmentOrder, item: AssignmentItem, key: string) => {
    const supplierId = targetSuppliers[key] || item.sellerId;
    if (!supplierId) { setError('Select an approved, active supplier.'); return; }
    setBusy(key); setError(''); setMessage('');
    try {
      const response = await fetch(`/api/admin/orders/${encodeURIComponent(order.id)}/assignments`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(item.itemId ? { itemId: item.itemId } : {
            legacyItemIndex: item.legacyItemIndex,
            expectedProductId: item.productId,
            expectedVariantSku: item.variantSku || '',
          }),
          supplierId,
          reason: reasons[key] || '',
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Assignment failed');
      setMessage(`Updated assignment for ${item.title}.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Assignment failed');
    } finally { setBusy(null); }
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-zinc-200 pb-5">
        <div>
          <h1 className="font-serif text-2xl font-bold text-zinc-950">Supplier Fulfillment Assignment</h1>
          <p className="mt-1 text-xs text-zinc-500">Only persisted captured Razorpay orders are listed.</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} leftIcon={<RefreshCw className="h-3.5 w-3.5" />}>Refresh</Button>
      </header>
      {error && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{error}</div>}
      {message && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">{message}</div>}
      {loading ? <div className="flex justify-center py-16"><Loader2 className="h-7 w-7 animate-spin text-orange-600" /></div> : orders.length === 0 ? (
        <div className="rounded-xl border border-zinc-200 bg-white p-10 text-center text-sm text-zinc-500">No captured orders require assignment or reassignment.</div>
      ) : orders.map((order) => (
        <section key={order.id} className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs">
          <div className="mb-4 flex flex-wrap justify-between gap-2 border-b border-zinc-100 pb-3">
            <div><h2 className="font-mono text-sm font-bold">{order.orderNumber}</h2><p className="text-xs text-zinc-500">{order.customerName || 'Customer'} · {formatDate(order.createdAt)}</p></div>
            <span className="text-xs text-emerald-700">Razorpay captured</span>
          </div>
          <div className="space-y-4">
            {order.items.map((item) => {
              const key = `${order.id}:${item.itemId || `legacy-${item.legacyItemIndex}`}`;
              const selectedSupplier = targetSuppliers[key] || item.sellerId || '';
              const assignable = ['awaiting_assignment', 'pending', 'assigned', 'rejected'].includes(item.fulfillmentStatus);
              const isReassignment = Boolean(item.sellerId && selectedSupplier && item.sellerId !== selectedSupplier && item.fulfillmentStatus !== 'awaiting_assignment');
              const sameExistingAssignment = item.fulfillmentStatus === 'assigned' && item.sellerId === selectedSupplier;
              return <article key={key} className="rounded-lg border border-zinc-100 bg-zinc-50/60 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div><h3 className="text-sm font-semibold text-zinc-900">{item.title}</h3><p className="text-xs text-zinc-500">{item.variantSku || 'Standard'} · {item.fulfillmentStatus}</p><p className="mt-1 text-xs text-zinc-600">{item.fulfillmentStatus === 'awaiting_assignment' ? `Product supplier (not assigned): ${item.sellerStoreName}` : `Current supplier: ${item.sellerStoreName}`}</p></div>
                  <span className="font-mono text-[10px] text-zinc-400">{item.itemId ? `Item ${item.itemId.slice(0, 8)}` : 'Legacy item (ID created on assignment)'}</span>
                </div>
                <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                  <select aria-label={`Supplier for ${item.title}`} disabled={!assignable} value={selectedSupplier} onChange={(event) => setTargetSuppliers((prev) => ({ ...prev, [key]: event.target.value }))} className="h-9 rounded-md border border-zinc-200 bg-white px-2 text-xs">
                    <option value="">Select approved supplier</option>
                    {suppliers.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.storeName}</option>)}
                  </select>
                  <input aria-label={`Assignment reason for ${item.title}`} disabled={!assignable} value={reasons[key] || ''} onChange={(event) => setReasons((prev) => ({ ...prev, [key]: event.target.value }))} placeholder={isReassignment ? 'Reassignment reason (required)' : 'Assignment note (optional)'} className="h-9 rounded-md border border-zinc-200 bg-white px-2 text-xs" />
                  <Button size="sm" disabled={!assignable || !selectedSupplier || sameExistingAssignment || Boolean(busy)} isLoading={busy === key} onClick={() => void assign(order, item, key)}>{item.fulfillmentStatus === 'awaiting_assignment' || item.fulfillmentStatus === 'pending' ? 'Assign' : 'Reassign'}</Button>
                </div>
                {item.assignmentHistory?.length ? <div className="mt-3 border-t border-zinc-200 pt-2"><p className="text-[10px] font-semibold uppercase text-zinc-500">Assignment history</p><ul className="mt-1 space-y-1">{item.assignmentHistory.map((entry, index) => <li key={`${entry.timestamp}-${index}`} className="text-[11px] text-zinc-600">{entry.previousSupplierId ? `${entry.previousSupplierId} → ` : ''}{suppliers.find((supplier) => supplier.id === entry.newSupplierId)?.storeName || entry.newSupplierId} · actor {entry.actorId} · {formatDate(entry.timestamp)}{entry.reason ? ` · ${entry.reason}` : ''}</li>)}</ul></div> : null}
                {item.fulfillmentHistory?.length ? <div className="mt-2"><p className="text-[10px] font-semibold uppercase text-zinc-500">Supplier action history</p><ul className="mt-1 space-y-1">{item.fulfillmentHistory.map((entry, index) => <li key={`${entry.timestamp}-${index}`} className="text-[11px] text-zinc-600">{entry.from} → {entry.to} · actor {entry.actorId} · {formatDate(entry.timestamp)}{entry.reason ? ` · ${entry.reason}` : ''}</li>)}</ul></div> : null}
              </article>;
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
