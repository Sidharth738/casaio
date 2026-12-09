'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { Loader2, RotateCcw } from 'lucide-react';
import { CustomerReturnApiError, fetchCustomerReturns, type CustomerReturnSummary } from '@/lib/returns/customer-api';
import { getReturnStatusPresentation } from '@/lib/returns/customer-view';
import type { ReturnCaseState } from '@/types/returns';

function dateLabel(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Date unavailable';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export default function CustomerReturnHistoryPage() {
  const [returns, setReturns] = useState<CustomerReturnSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try { setReturns(await fetchCustomerReturns()); }
    catch (cause) { setError(cause instanceof CustomerReturnApiError ? cause.message : 'Return history could not be loaded.'); }
    finally { setLoading(false); }
  };

  useEffect(() => {
    let active = true;
    void fetchCustomerReturns().then((result) => {
      if (active) setReturns(result);
    }).catch((cause) => {
      if (active) setError(cause instanceof CustomerReturnApiError ? cause.message : 'Return history could not be loaded.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, []);

  return <div className="space-y-6">
    <header className="border-b border-zinc-100 pb-5">
      <h2 className="font-serif text-2xl font-bold text-zinc-950">Return History</h2>
      <p className="mt-1 text-sm text-zinc-600">Review your return requests and their latest status.</p>
    </header>
    {loading ? <div className="flex min-h-40 flex-col items-center justify-center text-zinc-500" role="status"><Loader2 className="mb-2 h-7 w-7 animate-spin text-orange-700" /><span>Loading return history…</span></div>
      : error ? <div className="space-y-3 rounded-lg border border-red-200 bg-red-50 p-4" role="alert"><p className="text-sm text-red-800">{error}</p><button type="button" onClick={() => void load()} className="min-h-10 rounded-md border border-red-300 px-3 text-sm font-semibold text-red-900">Try again</button></div>
        : returns.length === 0 ? <div className="rounded-xl border-2 border-dashed border-zinc-200 px-5 py-12 text-center"><RotateCcw className="mx-auto h-8 w-8 text-zinc-400" /><h3 className="mt-3 font-semibold text-zinc-900">No return requests yet</h3><p className="mt-1 text-sm text-zinc-600">Requests you submit from an order will appear here.</p><Link href="/account/orders" className="mt-4 inline-flex min-h-10 items-center font-semibold text-orange-800 underline">View orders</Link></div>
          : <ul className="space-y-4" aria-label="Your return requests">{returns.map((entry) => {
            const presentation = getReturnStatusPresentation(entry.state as ReturnCaseState);
            return <li key={entry.id} className="rounded-xl border border-zinc-200 p-4 sm:p-5">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div><p className="text-xs uppercase tracking-wide text-zinc-500">Return reference</p><p className="break-all font-mono text-sm font-semibold text-zinc-900">{entry.id}</p></div>
                <span className="w-fit rounded-full bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-900">{presentation.label}</span>
              </div>
              <dl className="mt-4 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                <div><dt className="text-xs text-zinc-500">Related order</dt><dd><Link href={`/account/orders/${encodeURIComponent(entry.orderId)}`} className="font-medium text-orange-800 underline">{entry.orderNumber || entry.orderId}</Link></dd></div>
                <div><dt className="text-xs text-zinc-500">Requested</dt><dd className="text-zinc-800">{dateLabel(entry.createdAt)}</dd></div>
                <div><dt className="text-xs text-zinc-500">Last updated</dt><dd className="text-zinc-800">{dateLabel(entry.updatedAt || entry.createdAt)}</dd></div>
              </dl>
              <div className="mt-4"><p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Selected products</p><ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-zinc-700">{entry.items?.map((item, index) => <li key={`${item.title}-${item.variantSku || ''}-${index}`}>{item.title}{item.variantSku ? ` (${item.variantSku})` : ''} · quantity {item.quantity}</li>)}</ul></div>
              <p className="mt-3 text-sm text-zinc-700">{presentation.message}</p>
              <Link href={`/account/returns/${encodeURIComponent(entry.id)}`} className="mt-3 inline-flex min-h-10 items-center font-semibold text-orange-800 underline">View status timeline</Link>
            </li>;
          })}</ul>}
  </div>;
}
