'use client';

import { useCallback, useEffect, useState } from 'react';

type ReviewEvent = {
  id: string; orderReference: string | null; paymentReference: string | null; refundReference: string | null;
  amountPaise: number | null; currency: string | null; providerStatus: string | null; event: string;
  reason: string; receivedAt: string | null; reviewed: boolean; reviewVersion: number;
  reviewNote: string | null; reviewedAt: unknown; reviewedBy: string | null;
  remainingBalanceAvailable: boolean; remainingPaise: number | null;
};

const money = (paise: number | null, currency: string | null) => paise === null ? 'Unavailable' : `${currency || ''} ${(paise / 100).toFixed(2)}`;

export default function AdminRefundWebhookReviewPage() {
  const [events, setEvents] = useState<ReviewEvent[]>([]);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    const response = await fetch('/api/admin/refund-webhook-review', { cache: 'no-store' });
    const body = await response.json().catch(() => ({}));
    if (response.ok) setEvents(Array.isArray(body.events) ? body.events : []);
    else setMessage(body.error || 'Could not load refund review events.');
  }, []);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);

  const markReviewed = async (event: ReviewEvent) => {
    setBusy(event.id); setMessage('');
    try {
      const response = await fetch('/api/admin/refund-webhook-review', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId: event.id, expectedVersion: event.reviewVersion, note: notes[event.id] || '' }),
      });
      const body = await response.json().catch(() => ({}));
      setMessage(body.error || (response.ok ? 'Review note saved. The financial state remains unresolved.' : 'Review was not saved.'));
      await load();
    } catch { setMessage('Review could not be confirmed. Refresh the queue before retrying.'); }
    finally { setBusy(null); }
  };

  return <main className="mx-auto max-w-6xl space-y-6 p-4 sm:p-8">
    <header><h1 className="text-3xl font-semibold">Legacy refund webhook review</h1><p className="mt-2 text-sm text-zinc-600">Review notes are append-only. Marking an event reviewed does not confirm a refund, change an order, calculate a missing balance, or submit a refund.</p></header>
    <button type="button" onClick={() => void load()} className="rounded border px-3 py-2 text-sm">Refresh</button>
    {message && <p role="status" className="rounded border bg-white p-3 text-sm">{message}</p>}
    {events.map((event) => <article key={event.id} className="space-y-4 rounded-xl border bg-white p-5">
      <div className="flex flex-wrap justify-between gap-3"><div><h2 className="font-semibold">{event.orderReference || 'Order not mapped'}</h2><p className="text-xs text-zinc-500">Event {event.event} · {event.receivedAt || 'timestamp unavailable'}</p></div><span className="rounded bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-900">{event.reviewed ? 'Reviewed · still unresolved' : 'Unreviewed'}</span></div>
      <dl className="grid gap-2 text-sm sm:grid-cols-2"><div>Payment ref: {event.paymentReference || 'Unavailable'}</div><div>Refund ref: {event.refundReference || 'Unavailable'}</div><div>Recorded amount: {money(event.amountPaise, event.currency)}</div><div>Stored provider status: {event.providerStatus || 'Unavailable'}</div><div>Review reason: {event.reason}</div><div>Remaining balance: {event.remainingBalanceAvailable ? money(event.remainingPaise, event.currency) : 'Unavailable from trusted stored data'}</div></dl>
      {event.reviewed && <div className="rounded bg-zinc-50 p-3 text-sm"><p>{event.reviewNote || 'Review note unavailable.'}</p><p className="mt-1 text-xs text-zinc-500">{event.reviewedBy || 'Admin'} · {String(event.reviewedAt || 'timestamp unavailable')}</p></div>}
      {!event.reviewed && <div className="space-y-2"><label className="block text-sm font-medium" htmlFor={`review-note-${event.id}`}>Investigation note (10–2000 characters)</label><textarea id={`review-note-${event.id}`} value={notes[event.id] || ''} onChange={(e) => setNotes((current) => ({ ...current, [event.id]: e.target.value }))} rows={3} maxLength={2000} className="w-full rounded border p-2" /><button type="button" disabled={busy === event.id || (notes[event.id] || '').trim().length < 10} onClick={() => void markReviewed(event)} className="rounded bg-zinc-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{busy === event.id ? 'Saving…' : 'Save note and mark reviewed'}</button></div>}
    </article>)}
    {events.length === 0 && <p className="rounded border bg-white p-8 text-center text-sm text-zinc-500">No legacy refund webhook review events found.</p>}
  </main>;
}
