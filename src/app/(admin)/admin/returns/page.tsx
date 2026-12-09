'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Loader2, RefreshCw } from 'lucide-react';
import type { ReturnCaseState } from '@/types/returns';
import { RETURN_CASE_STATES, returnReasonLabel, returnStateLabel } from '@/lib/returns/admin-view';

type QueueItem = { title: string; variantSku?: string };
type QueueEntry = {
  id: string; orderId: string; orderNumber: string; state: ReturnCaseState; stateVersion: number;
  reasonCode: string; description?: string; createdAt: string | null; updatedAt: string | null; items: QueueItem[];
};
type Filters = { state: string; from: string; to: string; orderReference: string; returnReference: string; reason: string; pageSize: string };
type QueueResponse = { returns: QueueEntry[]; counts: Record<string, number>; nextCursor: string | null };
const initialFilters: Filters = { state: 'all', from: '', to: '', orderReference: '', returnReference: '', reason: '', pageSize: '25' };

function dateLabel(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Date unavailable';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export default function AdminReturnsQueuePage() {
  const [filters, setFilters] = useState(initialFilters);
  const [applied, setApplied] = useState(initialFilters);
  const [data, setData] = useState<QueueResponse | null>(null);
  const [currentCursor, setCurrentCursor] = useState<string | null>(null);
  const [previousCursors, setPreviousCursors] = useState<Array<string | null>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestLock = useRef(false);

  const load = useCallback(async (nextFilters: Filters, cursor: string | null) => {
    if (requestLock.current) return;
    requestLock.current = true;
    setLoading(true); setError(null);
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(nextFilters)) if (value) query.set(key, value);
    if (cursor) query.set('cursor', cursor);
    try {
      const response = await fetch(`/api/admin/returns?${query}`, { cache: 'no-store', credentials: 'same-origin' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Return queue could not be loaded.');
      setData(body as QueueResponse);
      setCurrentCursor(cursor);
      setApplied(nextFilters);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Return queue could not be loaded.'); }
    finally { setLoading(false); requestLock.current = false; }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => { void load(initialFilters, null); }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  function updateFilter(key: keyof Filters, value: string) { setFilters((current) => ({ ...current, [key]: value })); }
  function submitFilters(event: React.FormEvent) {
    event.preventDefault(); setPreviousCursors([]); void load(filters, null);
  }
  function nextPage() {
    if (!data?.nextCursor) return;
    setPreviousCursors((current) => [...current, currentCursor]);
    void load(applied, data.nextCursor);
  }
  function previousPage() {
    if (previousCursors.length === 0) return;
    const cursor = previousCursors[previousCursors.length - 1];
    setPreviousCursors((current) => current.slice(0, -1));
    void load(applied, cursor);
  }

  return <main className="space-y-6 p-4 sm:p-6">
    <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div><h1 className="font-serif text-2xl font-bold text-zinc-950 sm:text-3xl">Return management</h1><p className="mt-1 text-sm text-zinc-600">Review customer requests and the server-recorded eligibility evidence.</p></div>
      <button type="button" onClick={() => void load(applied, currentCursor)} disabled={loading} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-zinc-300 bg-white px-3 text-sm font-medium disabled:opacity-60"><RefreshCw className="h-4 w-4" />Refresh</button>
    </header>

    <section aria-label="Return request counts" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
      {RETURN_CASE_STATES.map((state) => <button key={state} type="button" onClick={() => { const next = { ...filters, state }; setFilters(next); setPreviousCursors([]); void load(next, null); }} className="min-h-16 rounded-lg border border-zinc-200 bg-white p-3 text-left hover:border-orange-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-700"><span className="block text-xs text-zinc-600">{returnStateLabel(state)}</span><span className="mt-1 block text-xl font-bold text-zinc-950">{data?.counts?.[state] ?? '—'}</span></button>)}
    </section>

    <form onSubmit={submitFilters} className="grid grid-cols-1 gap-3 rounded-xl border border-zinc-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-4" aria-label="Filter return requests">
      <label className="text-sm font-medium text-zinc-800">Status<select value={filters.state} onChange={(e) => updateFilter('state', e.target.value)} className="mt-1 min-h-11 w-full rounded border border-zinc-300 bg-white px-3"><option value="all">All statuses</option>{RETURN_CASE_STATES.map((state) => <option key={state} value={state}>{returnStateLabel(state)}</option>)}</select></label>
      <label className="text-sm font-medium text-zinc-800">From date<input type="date" value={filters.from} onChange={(e) => updateFilter('from', e.target.value)} className="mt-1 min-h-11 w-full rounded border border-zinc-300 px-3" /></label>
      <label className="text-sm font-medium text-zinc-800">To date<input type="date" value={filters.to} onChange={(e) => updateFilter('to', e.target.value)} className="mt-1 min-h-11 w-full rounded border border-zinc-300 px-3" /></label>
      <label className="text-sm font-medium text-zinc-800">Reason category<select value={filters.reason} onChange={(e) => updateFilter('reason', e.target.value)} className="mt-1 min-h-11 w-full rounded border border-zinc-300 bg-white px-3"><option value="">All reasons</option><option value="damaged">Damaged</option><option value="defective">Defective</option><option value="wrong_item">Wrong item</option><option value="other">Other</option></select></label>
      <label className="text-sm font-medium text-zinc-800">Order reference<input value={filters.orderReference} onChange={(e) => updateFilter('orderReference', e.target.value)} maxLength={100} className="mt-1 min-h-11 w-full rounded border border-zinc-300 px-3" /></label>
      <label className="text-sm font-medium text-zinc-800">Return reference<input value={filters.returnReference} onChange={(e) => updateFilter('returnReference', e.target.value)} maxLength={100} className="mt-1 min-h-11 w-full rounded border border-zinc-300 px-3" /></label>
      <label className="text-sm font-medium text-zinc-800">Rows per page<select value={filters.pageSize} onChange={(e) => updateFilter('pageSize', e.target.value)} className="mt-1 min-h-11 w-full rounded border border-zinc-300 bg-white px-3"><option value="10">10</option><option value="25">25</option><option value="50">50</option></select></label>
      <div className="flex items-end"><button type="submit" disabled={loading} className="min-h-11 w-full rounded-md bg-zinc-900 px-4 font-semibold text-white disabled:opacity-60">Apply filters</button></div>
    </form>

    {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</div>}
    {loading && <div role="status" className="flex items-center gap-2 rounded-lg border bg-white p-5 text-sm text-zinc-600"><Loader2 className="h-5 w-5 animate-spin" />Loading return requests…</div>}
    {!loading && !error && data?.returns.length === 0 && <div className="rounded-xl border-2 border-dashed border-zinc-200 bg-white p-10 text-center text-sm text-zinc-600">No return requests match these filters.{data.nextCursor && <span className="block mt-2">More records are available; continue to scan the next page.</span>}</div>}
    {!loading && !error && data?.returns && data.returns.length > 0 && <div className="space-y-3">{data.returns.map((entry) => <article key={entry.id} className="rounded-xl border border-zinc-200 bg-white p-4 sm:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"><div><h2 className="break-all font-mono text-sm font-semibold text-zinc-950">{entry.id}</h2><p className="mt-1 text-sm text-zinc-700">Order <Link href="/admin/orders" className="text-orange-800 underline">{entry.orderNumber}</Link> · {dateLabel(entry.createdAt)}</p></div><span className="w-fit rounded-full bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-950">{returnStateLabel(entry.state)} · v{entry.stateVersion}</span></div>
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-zinc-700"><span>Reason: {returnReasonLabel(entry.reasonCode)}</span><span>Units: {entry.items.length}</span></div>
      <ul className="mt-2 list-disc pl-5 text-sm text-zinc-600">{entry.items.slice(0, 5).map((item, index) => <li key={`${item.title}-${item.variantSku || ''}-${index}`}>{item.title}{item.variantSku ? ` (${item.variantSku})` : ''}</li>)}</ul>
      <Link href={`/admin/returns/${encodeURIComponent(entry.id)}`} className="mt-4 inline-flex min-h-10 items-center font-semibold text-orange-800 underline">Review request details</Link>
    </article>)}</div>}

    {!loading && !error && <nav aria-label="Return request pages" className="flex flex-wrap items-center justify-between gap-3"><button type="button" disabled={previousCursors.length === 0} onClick={previousPage} className="min-h-11 rounded-md border px-4 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50">Previous page</button><p className="text-xs text-zinc-600">{previousCursors.length ? `Page ${previousCursors.length + 1}` : 'Page 1'} · Counts show all requests by status.</p><button type="button" disabled={!data?.nextCursor} onClick={nextPage} className="min-h-11 rounded-md border px-4 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50">Next page</button></nav>}
  </main>;
}
