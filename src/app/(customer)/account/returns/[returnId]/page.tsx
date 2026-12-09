'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { CustomerReturnApiError, fetchCustomerReturn } from '@/lib/returns/customer-api';
import { getReturnStatusPresentation, RETURN_REASON_OPTIONS } from '@/lib/returns/customer-view';
import type { ReturnCaseState } from '@/types/returns';

type DetailData = {
  returnRequest: { id: string; orderId: string; orderNumber: string; state: ReturnCaseState; reasonCode: string; description?: string; createdAt?: string; updatedAt?: string };
  items: Array<{ title: string; variantSku?: string; unitIndex?: number }>;
  history: Array<{ state: ReturnCaseState; createdAt?: string }>;
};

function dateLabel(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Date unavailable';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export default function CustomerReturnDetailsPage() {
  const params = useParams();
  const returnId = params?.returnId as string;
  const [data, setData] = useState<DetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    if (!returnId) return;
    setLoading(true);
    setError(null);
    try { setData(await fetchCustomerReturn(returnId) as unknown as DetailData); }
    catch (cause) { setError(cause instanceof CustomerReturnApiError ? cause.message : 'Return details could not be loaded.'); }
    finally { setLoading(false); }
  };
  useEffect(() => {
    if (!returnId) return;
    let active = true;
    void fetchCustomerReturn(returnId).then((result) => {
      if (active) setData(result as unknown as DetailData);
    }).catch((cause) => {
      if (active) setError(cause instanceof CustomerReturnApiError ? cause.message : 'Return details could not be loaded.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [returnId]);

  if (loading) return <div className="flex min-h-40 items-center justify-center gap-2 text-zinc-600" role="status"><Loader2 className="h-6 w-6 animate-spin text-orange-700" />Loading return details…</div>;
  if (error || !data?.returnRequest) return <section className="space-y-4" role="alert"><h2 className="font-serif text-2xl font-bold text-zinc-950">Return request unavailable</h2><p className="text-sm text-zinc-700">{error || 'This return request could not be found.'}</p><button type="button" onClick={() => void load()} className="min-h-10 rounded-md border border-zinc-300 px-3 text-sm font-semibold text-zinc-800">Try again</button><Link href="/account/returns" className="inline-flex min-h-10 items-center text-orange-800 underline">Back to Return History</Link></section>;

  const request = data.returnRequest;
  const current = getReturnStatusPresentation(request.state);
  const reasonLabel = RETURN_REASON_OPTIONS.find((option) => option.value === request.reasonCode)?.label || 'Other reason';

  return <div className="space-y-6">
    <Link href="/account/returns" className="inline-flex min-h-10 items-center gap-2 text-sm font-medium text-orange-800 underline"><ArrowLeft className="h-4 w-4" />Back to Return History</Link>
    <header className="space-y-2 border-b border-zinc-100 pb-5">
      <p className="text-xs uppercase tracking-wide text-zinc-500">Return reference</p>
      <h2 className="break-all font-mono text-lg font-bold text-zinc-950">{request.id}</h2>
      <p className="text-sm text-zinc-700">Related order: <Link href={`/account/orders/${encodeURIComponent(request.orderId)}`} className="text-orange-800 underline">{request.orderNumber || request.orderId}</Link></p>
    </header>
    <section className="rounded-xl border border-amber-200 bg-amber-50 p-4 sm:p-5" aria-labelledby="current-return-status">
      <h3 id="current-return-status" className="font-semibold text-amber-950">{current.label}</h3>
      <p className="mt-1 text-sm text-amber-950">{current.message}</p>
      {request.state === 'approved' && <p className="mt-2 text-sm font-medium text-amber-950">An approved request does not mean a refund has been issued.</p>}
    </section>
    <section className="space-y-3 rounded-xl border border-zinc-200 p-4 sm:p-5">
      <h3 className="font-semibold text-zinc-900">Requested items</h3>
      <ul className="list-disc space-y-2 pl-5 text-sm text-zinc-700">{data.items.map((item, index) => <li key={`${item.title}-${item.unitIndex ?? index}-${index}`}>{item.title}{item.variantSku ? ` (${item.variantSku})` : ''}{Number.isSafeInteger(item.unitIndex) ? ` · unit ${(item.unitIndex as number) + 1}` : ''}</li>)}</ul>
      <p className="text-sm"><span className="font-medium text-zinc-800">Reason:</span> <span className="text-zinc-700">{reasonLabel}</span></p>
      {request.description && <p className="whitespace-pre-wrap text-sm text-zinc-700">{request.description}</p>}
      <p className="text-xs text-zinc-500">Submitted {dateLabel(request.createdAt)} · Last updated {dateLabel(request.updatedAt || request.createdAt)}</p>
    </section>
    <section className="rounded-xl border border-zinc-200 p-4 sm:p-5" aria-labelledby="return-timeline-title">
      <h3 id="return-timeline-title" className="font-semibold text-zinc-900">Status timeline</h3>
      {data.history.length ? <ol className="mt-4 space-y-4 border-l-2 border-zinc-200 pl-5">{data.history.map((event, index) => {
        const presentation = getReturnStatusPresentation(event.state);
        return <li key={`${event.state}-${event.createdAt || index}`} className="relative"><span aria-hidden="true" className="absolute -left-[1.65rem] top-1 h-3 w-3 rounded-full bg-orange-700 ring-4 ring-white" /><p className="text-sm font-semibold text-zinc-900">{presentation.label}</p><p className="text-sm text-zinc-700">{presentation.message}</p>{event.createdAt && <time dateTime={event.createdAt} className="text-xs text-zinc-500">{dateLabel(event.createdAt)}</time>}</li>;
      })}</ol> : <p className="mt-3 text-sm text-zinc-600">{current.message}</p>}
    </section>
    <p className="text-xs text-zinc-600">This page does not initiate a refund or arrange return shipping. Contact Casaio support if you need help.</p>
  </div>;
}
