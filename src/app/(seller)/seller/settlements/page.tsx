'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';

type Earning = { id: string; state: string; amountPaise: number; currency: string; orderId: string; itemId: string; unitIndex: number; readyAfter?: string; settledAt?: string };
type Settlement = { id: string; amountPaise: number; currency: string; periodStart: string; periodEnd: string; settlementReference: string; recordedAt?: string; state: string; earningIds: string[] };
type Pending = { orderId: string; itemId: string; title: string; unitIndex: number | null; state: 'pending' | 'review_required'; readyAfter?: string };

function money(value: number, currency: string) {
  return currency === 'INR' && Number.isSafeInteger(value)
    ? new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(value / 100)
    : 'Amount unavailable';
}

export default function SellerSettlementsPage() {
  const [earnings, setEarnings] = useState<Earning[]>([]);
  const [settlements, setSettlements] = useState<Settlement[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const response = await fetch('/api/seller/settlements', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Settlement history could not be loaded.');
      setEarnings(Array.isArray(data.earnings) ? data.earnings : []);
      setSettlements(Array.isArray(data.settlements) ? data.settlements : []);
      setPending(Array.isArray(data.pending) ? data.pending : []);
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'Settlement history could not be loaded.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { const timer = window.setTimeout(() => { void load(); }, 0); return () => window.clearTimeout(timer); }, [load]);

  return <section className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-6">
    <header className="flex items-start justify-between gap-4"><div><p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Supplier finance</p><h1 className="mt-1 font-serif text-3xl font-bold text-zinc-950">Earnings & settlements</h1><p className="mt-2 text-sm text-zinc-600">Only your own order-item earnings and manual settlement records are shown. Earnings remain pending until carrier-confirmed delivery and the seven-day return window have elapsed.</p></div>
      <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex min-h-10 items-center gap-2 rounded-lg border px-3 text-sm disabled:opacity-50"><RefreshCw className="h-4 w-4"/>Refresh</button></header>
    {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
    {loading ? <div className="rounded-xl border bg-white p-10 text-center"><Loader2 className="mx-auto h-6 w-6 animate-spin"/></div> : <>
      <section className="space-y-3"><h2 className="font-serif text-2xl font-semibold">Earning units</h2>{earnings.length === 0 ? <p className="rounded-xl border bg-white p-6 text-sm text-zinc-500">No verified earnings have been recorded yet.</p> : <div className="grid gap-3 md:grid-cols-2">{earnings.map((earning) => <article key={earning.id} className="rounded-xl border bg-white p-4"><div className="flex justify-between gap-3"><span className="font-medium">{earning.state === 'settled' ? 'Settled' : 'Eligible for manual settlement'}</span><span className="font-semibold">{money(earning.amountPaise, earning.currency)}</span></div><div className="mt-2 text-xs text-zinc-500">Order {earning.orderId} · unit {earning.unitIndex + 1} · ready after {earning.readyAfter ? new Date(earning.readyAfter).toLocaleDateString() : 'review'}</div></article>)}</div>}</section>
      <section className="space-y-3"><h2 className="font-serif text-2xl font-semibold">Pending or under review</h2>{pending.length === 0 ? <p className="rounded-xl border bg-white p-6 text-sm text-zinc-500">No pending supplier earning units were found.</p> : <div className="grid gap-3 md:grid-cols-2">{pending.map((entry) => <article key={`${entry.orderId}:${entry.itemId}:${entry.unitIndex}`} className="rounded-xl border bg-white p-4"><div className="font-medium">{entry.title} · unit {entry.unitIndex === null ? 'review' : entry.unitIndex + 1}</div><div className="mt-1 text-xs text-zinc-500">Order {entry.orderId} · {entry.state.replaceAll('_', ' ')}{entry.readyAfter ? ` · ready after ${new Date(entry.readyAfter).toLocaleDateString()}` : ''}</div></article>)}</div>}</section>
      <section className="space-y-3"><h2 className="font-serif text-2xl font-semibold">Settlement history</h2>{settlements.length === 0 ? <p className="rounded-xl border bg-white p-6 text-sm text-zinc-500">No manual settlement records have been posted.</p> : <div className="overflow-x-auto rounded-xl border bg-white"><table className="min-w-[650px] w-full text-left text-sm"><thead className="bg-zinc-50 text-xs uppercase text-zinc-500"><tr><th className="p-3">Amount</th><th className="p-3">Biweekly period</th><th className="p-3">Reference</th><th className="p-3">Recorded</th></tr></thead><tbody className="divide-y">{settlements.map((entry) => <tr key={entry.id}><td className="p-3 font-medium">{money(entry.amountPaise, entry.currency)}</td><td className="p-3">{new Date(entry.periodStart).toLocaleDateString()} – {new Date(entry.periodEnd).toLocaleDateString()}</td><td className="p-3">{entry.settlementReference}</td><td className="p-3">{entry.recordedAt ? new Date(entry.recordedAt).toLocaleDateString() : 'Recorded'}</td></tr>)}</tbody></table></div>}</section>
    </>}
    <p className="text-xs text-zinc-500">Casaio records manual settlements only. No bank transfer is initiated by this portal.</p>
  </section>;
}
