'use client';

import { useCallback, useEffect, useState } from 'react';

type InboxEvent = {
  eventKey: string; eventId: string | null; eventType: string; schemaVersion: number; receivedAt: string | null;
  state: string; attemptCount: number; generation: number; leaseUntil: string | null; leaseExpired: boolean;
  orderReference: string | null; paymentReference: string | null; refundReference: string | null;
  safeErrorCode: string | null; reconciliationStatus: string | null; reconciliationKind: string | null; outcomeClass: string | null;
  reconciledAt: string | null; integrityWarning: string | null; legacyReason: string | null; reviewVersion: number; latestReviewAction: string | null;
  latestReviewReason: string | null; latestReviewAt: string | null; latestReviewer: string | null;
};
type Invocation = {
  invocationId: string; adminReference: string | null; startedAt: string | null; completedAt: string | null;
  status: string; requestedLimit: number | null; actualBatchCount: number; resultCount: number;
  counts: Record<string, number> | null; safeErrorCode: string | null;
};
type RecoveryResult = {
  eventKey: string; eventId: string | null; previousState: string | null; resultingOutcome: string;
  category: string; outcomeClass: string; errorCode: string | null; completedAt: string | null;
};
type LegacyReceipt = {
  eventKey: string; eventId: string | null; eventType: string | null; schemaVersion: number | null;
  versionClass: 'v1' | 'missing' | 'malformed' | 'unsupported'; state: string; receivedAt: string | null; readOnly: true;
};
type ReviewAction = 'reviewed_unresolved' | 'escalated' | 'evidence_requested';

const displayDate = (value: string | null) => value ? new Date(value).toLocaleString() : 'Unavailable';

export default function AdminWebhookInboxPage() {
  const [events, setEvents] = useState<InboxEvent[]>([]);
  const [invocations, setInvocations] = useState<Invocation[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [actions, setActions] = useState<Record<string, ReviewAction>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [selectedInvocation, setSelectedInvocation] = useState<string | null>(null);
  const [recoveryResults, setRecoveryResults] = useState<RecoveryResult[]>([]);
  const [resultCursor, setResultCursor] = useState<string | null>(null);
  const [resultHasMore, setResultHasMore] = useState(false);
  const [legacyReceipts, setLegacyReceipts] = useState<LegacyReceipt[]>([]);
  const [legacyCursor, setLegacyCursor] = useState<string | null>(null);
  const [legacyHasMore, setLegacyHasMore] = useState(false);
  const [legacyLoaded, setLegacyLoaded] = useState(false);

  const load = useCallback(async () => {
    const response = await fetch('/api/admin/webhook-inbox', { cache: 'no-store', credentials: 'same-origin' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || 'Could not load webhook review data.');
    setEvents(Array.isArray(body.events) ? body.events : []);
    setInvocations(Array.isArray(body.invocations) ? body.invocations : []);
    setTruncated(body.eventsMayBeTruncated === true || body.invocationsMayBeTruncated === true);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load().catch((error) => setMessage(error instanceof Error ? error.message : 'Could not load webhook review data.'));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const runRecovery = async () => {
    setBusy('recovery'); setMessage('');
    try {
      const response = await fetch('/api/admin/refund-webhook-review/recover', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limit: 20 }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`${body.error || 'Recovery was not confirmed.'}${body.invocationId ? ` Invocation ${body.invocationId} remains under review.` : ''}`);
      setMessage(`Recovery invocation ${body.invocationId} completed. ${body.selected} receipt(s) considered; ${body.unavailable} unavailable.`);
      await load();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Recovery status is uncertain. Refresh the queue before retrying.'); }
    finally { setBusy(null); }
  };

  const recordReview = async (event: InboxEvent) => {
    setBusy(event.eventKey); setMessage('');
    try {
      const response = await fetch('/api/admin/webhook-inbox', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventKey: event.eventKey, expectedState: event.state, expectedSchemaVersion: event.schemaVersion,
          expectedVersion: event.reviewVersion, action: actions[event.eventKey] || 'reviewed_unresolved',
          reason: reasons[event.eventKey] || '',
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Review action was not recorded.');
      setMessage('Review note recorded. The receipt and financial state remain unchanged.');
      await load();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Review state is uncertain. Refresh before retrying.'); }
    finally { setBusy(null); }
  };

  const loadRecoveryResults = async (invocationId: string, cursor?: string, append = false) => {
    setBusy(`results-${invocationId}`); setMessage('');
    try {
      const query = new URLSearchParams({ invocationId, limit: '25' });
      if (cursor) query.set('cursor', cursor);
      const response = await fetch(`/api/admin/webhook-inbox?${query}`, { cache: 'no-store', credentials: 'same-origin' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Could not load recovery results.');
      const items = Array.isArray(body.results) ? body.results as RecoveryResult[] : [];
      setSelectedInvocation(invocationId);
      setRecoveryResults((prior) => append ? [...prior, ...items] : items);
      setResultCursor(typeof body.nextCursor === 'string' ? body.nextCursor : null);
      setResultHasMore(body.hasMore === true);
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not load recovery results.'); }
    finally { setBusy(null); }
  };

  const loadLegacyReceipts = async (cursor?: string, append = false) => {
    setBusy('legacy'); setMessage('');
    try {
      const query = new URLSearchParams({ view: 'legacy', limit: '25' });
      if (cursor) query.set('cursor', cursor);
      const response = await fetch(`/api/admin/webhook-inbox?${query}`, { cache: 'no-store', credentials: 'same-origin' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Could not load legacy receipts.');
      const items = Array.isArray(body.receipts) ? body.receipts as LegacyReceipt[] : [];
      setLegacyReceipts((prior) => append ? [...prior, ...items] : items);
      setLegacyCursor(typeof body.nextCursor === 'string' ? body.nextCursor : null);
      setLegacyHasMore(body.hasMore === true);
      setLegacyLoaded(true);
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not load legacy receipts.'); }
    finally { setBusy(null); }
  };

  return <section className="mx-auto max-w-6xl space-y-6 p-4 sm:p-8">
    <header className="space-y-2">
      <h1 className="text-3xl font-semibold">Razorpay webhook inbox</h1>
      <p className="text-sm text-zinc-600">Review notes never change provider evidence or financial state. Conflicts cannot be forced to applied, and no refund can be initiated here.</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => void load().catch((e) => setMessage(e.message))} className="rounded border px-3 py-2 text-sm">Refresh inbox</button>
        <button type="button" disabled={busy !== null} onClick={() => void runRecovery()} className="rounded bg-zinc-900 px-3 py-2 text-sm font-medium text-white disabled:opacity-50">{busy === 'recovery' ? 'Recovering…' : 'Recover eligible events'}</button>
      </div>
    </header>
    {message && <p role="status" className="rounded border bg-white p-3 text-sm">{message}</p>}
    {truncated && <p className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">The review list is capped. Older records may exist; use the operator runbook or escalate for a narrower server-side query.</p>}

    <section className="space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h2 className="text-lg font-semibold">Legacy / unversioned receipts</h2>
          <p className="text-sm text-amber-950">Read-only inventory. Version 1, missing, malformed and unsupported versions are excluded from automatic recovery. This view does not change receipts, migrate records or infer payment/refund success.</p></div>
        <button type="button" disabled={busy !== null} onClick={() => void loadLegacyReceipts()} className="rounded border border-amber-700 px-3 py-2 text-sm disabled:opacity-50">{legacyLoaded ? 'Refresh legacy view' : 'Load legacy view'}</button>
      </div>
      {legacyReceipts.map((receipt) => <article key={receipt.eventKey} className="rounded border border-amber-200 bg-white p-3 text-sm">
        <p className="font-medium">{receipt.versionClass} · {receipt.eventType || 'unknown event'} · {receipt.state}</p>
        <p className="break-all text-xs text-zinc-600">Receipt {receipt.eventKey} · event {receipt.eventId || 'unavailable'} · schema {receipt.schemaVersion ?? 'missing or invalid'} · received {displayDate(receipt.receivedAt)}</p>
        <p className="mt-1 text-xs text-amber-900">No processing or review mutation is available from this view.</p>
      </article>)}
      {legacyLoaded && legacyReceipts.length === 0 && <p className="text-sm text-zinc-700">No legacy or unversioned receipts were found in the scanned range.</p>}
      {legacyHasMore && legacyCursor && <button type="button" disabled={busy !== null} onClick={() => void loadLegacyReceipts(legacyCursor, true)} className="rounded border border-amber-700 px-3 py-2 text-sm disabled:opacity-50">Scan next legacy page</button>}
    </section>

    <div className="space-y-4">
      <h2 className="text-xl font-semibold">Receipts needing review</h2>
      {events.map((event) => <article key={event.eventKey} className="space-y-4 rounded-xl border bg-white p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div><h3 className="font-semibold">{event.eventType} · {event.state}</h3><p className="break-all text-xs text-zinc-500">Event ID: {event.eventId || 'Unavailable'} · schema v{event.schemaVersion} · received {displayDate(event.receivedAt)}</p></div>
          {event.leaseExpired && <span className="rounded bg-amber-100 px-2 py-1 text-xs font-medium">Expired processing claim</span>}
        </div>
        <dl className="grid gap-2 text-sm sm:grid-cols-2">
          <div>Attempts / generation: {event.attemptCount} / {event.generation}</div><div>Lease until: {displayDate(event.leaseUntil)}</div>
          <div>Order reference: {event.orderReference || 'Unverified / unmapped'}</div><div>Payment reference: {event.paymentReference || 'Unverified / unavailable'}</div>
          <div>Refund reference: {event.refundReference || 'Unverified / unavailable'}</div><div>Safe error: {event.safeErrorCode || 'None recorded'}</div>
          <div>Processing coordination: {event.reconciliationStatus || 'Not recorded'}{event.reconciliationKind ? ` (${event.reconciliationKind})` : ''}</div><div>Reconciliation outcome (not a ledger posting): {event.outcomeClass || 'Unavailable'} · last finalized {displayDate(event.reconciledAt)}</div>
        </dl>
        {event.legacyReason && <p className="rounded bg-amber-50 p-3 text-sm text-amber-950">{event.legacyReason} Original receipt evidence is preserved and has not been migrated.</p>}
        {event.integrityWarning && <p className="rounded bg-amber-50 p-3 text-sm text-amber-950">{event.integrityWarning}</p>}
        {event.latestReviewAction && <p className="rounded bg-zinc-50 p-3 text-sm">Latest note ({event.latestReviewAction}, {displayDate(event.latestReviewAt)}, {event.latestReviewer || 'admin'}): {event.latestReviewReason}</p>}
        <div className="grid gap-2 sm:grid-cols-[220px_1fr_auto]">
          <label className="sr-only" htmlFor={`action-${event.eventKey}`}>Review action</label>
          <select id={`action-${event.eventKey}`} value={actions[event.eventKey] || 'reviewed_unresolved'} onChange={(e) => setActions((s) => ({ ...s, [event.eventKey]: e.target.value as ReviewAction }))} className="rounded border p-2 text-sm">
            <option value="reviewed_unresolved">Reviewed, unresolved</option><option value="evidence_requested">Marked: evidence needed (no request sent)</option><option value="escalated">Escalated</option>
          </select>
          <label className="sr-only" htmlFor={`reason-${event.eventKey}`}>Required review reason</label>
          <textarea id={`reason-${event.eventKey}`} value={reasons[event.eventKey] || ''} onChange={(e) => setReasons((s) => ({ ...s, [event.eventKey]: e.target.value }))} maxLength={2000} minLength={10} rows={2} placeholder="Required reason (10–2000 characters)" className="rounded border p-2 text-sm" />
          <button type="button" disabled={busy !== null || (reasons[event.eventKey] || '').trim().length < 10} onClick={() => void recordReview(event)} className="rounded border px-3 py-2 text-sm disabled:opacity-50">{busy === event.eventKey ? 'Saving…' : 'Record review'}</button>
        </div>
      </article>)}
      {events.length === 0 && <p className="rounded border bg-white p-6 text-sm text-zinc-600">No waiting, expired, conflicting, failed or legacy receipts are in the current review window.</p>}
    </div>

    <section className="space-y-3">
      <h2 className="text-xl font-semibold">Recovery invocation history</h2>
      {invocations.map((item) => <article key={item.invocationId} className="rounded-lg border bg-white p-4 text-sm">
        <div className="flex flex-wrap justify-between gap-2"><strong>{item.status}</strong><span>Invocation {item.invocationId}</span></div>
        <p className="mt-1 text-zinc-600">Admin {item.adminReference || 'unknown'} · started {displayDate(item.startedAt)} · completed {displayDate(item.completedAt)}</p>
        <p className="mt-1 text-zinc-600">Requested limit {item.requestedLimit ?? 'unknown'} · considered {item.actualBatchCount} · per-event results {item.resultCount}{item.safeErrorCode ? ` · ${item.safeErrorCode}` : ''}</p>
        {item.counts && <p className="mt-1 text-zinc-600">{Object.entries(item.counts).map(([key, count]) => `${key}: ${count}`).join(' · ')}</p>}
        <button type="button" disabled={busy !== null} onClick={() => void loadRecoveryResults(item.invocationId)} className="mt-3 rounded border px-3 py-2 text-xs disabled:opacity-50">View per-receipt outcomes</button>
        {selectedInvocation === item.invocationId && <div className="mt-3 space-y-2 rounded bg-zinc-50 p-3" aria-live="polite">
          {recoveryResults.map((result) => <div key={result.eventKey} className="break-all border-b pb-2 text-xs last:border-0">
            <strong>{result.category}: {result.resultingOutcome}</strong> · reconciliation (not ledger posting): {result.outcomeClass}<br />
            Event {result.eventId || 'unavailable'} · prior state {result.previousState || 'unknown'} · {displayDate(result.completedAt)}
            {result.errorCode ? ` · ${result.errorCode}` : ''}
          </div>)}
          {recoveryResults.length === 0 && <p className="text-xs text-zinc-600">No per-receipt result is recorded yet. The invocation may be incomplete.</p>}
          {resultHasMore && resultCursor && <button type="button" disabled={busy !== null} onClick={() => void loadRecoveryResults(item.invocationId, resultCursor, true)} className="rounded border px-3 py-2 text-xs disabled:opacity-50">Load more results</button>}
        </div>}
      </article>)}
      {invocations.length === 0 && <p className="rounded border bg-white p-5 text-sm text-zinc-600">No recovery invocations recorded.</p>}
    </section>
  </section>;
}
