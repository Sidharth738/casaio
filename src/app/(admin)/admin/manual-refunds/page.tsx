'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Loader2, RefreshCw, ShieldCheck } from 'lucide-react';

type RefundCaseRow = {
  orderId: string;
  orderReference: string;
  attemptId: string;
  requestedAmountPaise: number | null;
  currency: string | null;
  attemptState: string;
  providerRefundReference: string | null;
  manualProviderRefundIdPresent: boolean;
  providerStatus: string | null;
  paymentReference: string | null;
  reconciliationState: string;
  reconciliationRequired: boolean;
  reason: string | null;
  financialPosting: string;
  activity: Array<{
    action: string;
    outcome: string;
    actorReference: string | null;
    reason: string | null;
    evidenceReference: string | null;
    providerRefundReference: string | null;
    createdAt: string | null;
  }>;
};

type Action = 'approve' | 'submission_recorded' | 'verify_processed';

function money(paise: number | null, currency: string | null) {
  return paise === null || currency !== 'INR' ? 'Amount unavailable' : new Intl.NumberFormat('en-IN', {
    style: 'currency', currency: 'INR', maximumFractionDigits: 2,
  }).format(paise / 100);
}

export default function AdminManualRefundsPage() {
  const [rows, setRows] = useState<RefundCaseRow[]>([]);
  const [canRecord, setCanRecord] = useState(false);
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<RefundCaseRow | null>(null);
  const [action, setAction] = useState<Action>('approve');
  const [reason, setReason] = useState('');
  const [evidenceReference, setEvidenceReference] = useState('');
  const [providerRefundId, setProviderRefundId] = useState('');
  const [webhookEventId, setWebhookEventId] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/admin/manual-refunds', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not load manual refund cases.');
      setRows(Array.isArray(data.cases) ? data.cases : []);
      setCanRecord(data.canRecordFinanceActions === true);
      setConfigured(data.financeActionConfigured === true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load manual refund cases.');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function submitAction(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || saving) return;
    setSaving(true);
    setMessage('');
    try {
      const response = await fetch('/api/admin/manual-refunds', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `manual_refund_${crypto.randomUUID()}` },
        body: JSON.stringify({
          orderId: selected.orderId, attemptId: selected.attemptId, action, reason, evidenceReference,
          ...(action === 'submission_recorded' && providerRefundId ? { providerRefundId } : {}),
          ...(action === 'verify_processed' ? { webhookEventId } : {}),
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok && response.status !== 409) throw new Error(data.error || 'Action could not be recorded.');
      setMessage(response.status === 409
        ? 'Evidence did not safely match. The case is frozen for reconciliation; no financial total was changed.'
        : 'Action recorded. This workflow never submits a Razorpay refund or changes order financial totals.');
      await load();
      if (response.ok) { setSelected(null); setReason(''); setEvidenceReference(''); setProviderRefundId(''); setWebhookEventId(''); }
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : 'Action could not be recorded.');
    } finally { setSaving(false); }
  }

  function availableActions(row: RefundCaseRow): Action[] {
    if (row.reconciliationRequired) return [];
    if (row.reconciliationState === 'not_recorded' && ['not_submitted', 'failed'].includes(row.attemptState)) return ['approve'];
    if (row.reconciliationState === 'approval_recorded') return ['submission_recorded'];
    if (row.reconciliationState === 'manual_submission_recorded') {
      return row.manualProviderRefundIdPresent ? ['verify_processed'] : ['submission_recorded'];
    }
    if (row.reconciliationState === 'provider_processed_verified') return ['verify_processed'];
    return [];
  }

  const actionLabel: Record<Action, string> = {
    approve: 'Record owner approval',
    submission_recorded: 'Record manual submission',
    verify_processed: 'Verify processed webhook evidence',
  };

  return <section className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6">
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div><p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Finance controls</p><h1 className="mt-1 font-serif text-3xl font-bold text-zinc-950">Manual refund records</h1>
        <p className="mt-2 max-w-3xl text-sm text-zinc-600">Record cancellation approval and dashboard activity, then attach matching signed provider evidence. Casaio does not submit refunds from this page.</p>
      </div>
      <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex min-h-10 items-center gap-2 rounded-lg border px-3 text-sm font-medium disabled:opacity-50"><RefreshCw className="h-4 w-4"/>Refresh</button>
    </header>

    <div role="note" className="flex gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950"><AlertTriangle className="h-5 w-5 shrink-0"/><div><strong>Recording only.</strong> An approval is not a submission or processed refund. A note or screenshot does not verify processing. Provider-processed status is derived only from a matching signed, persisted <code>refund.processed</code> webhook. Shared ledger posting is not integrated, so verified facts remain unposted and reconciliation remains incomplete.</div></div>

    {!configured && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">The owner finance approver is not configured. Recording actions are disabled until CASAIO_FINANCE_APPROVER_UID is set to the designated owner&apos;s Firebase UID.</div>}
    {configured && !canRecord && <div role="note" className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 text-sm text-zinc-700">You can inspect these cases, but only the configured sole finance approver can record financial decisions.</div>}
    {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
    {message && <div role="status" className="rounded-lg border border-sky-200 bg-sky-50 p-3 text-sm text-sky-950">{message}</div>}

    <div className="overflow-x-auto rounded-xl border border-zinc-200 bg-white">
      <table className="min-w-[900px] w-full text-left text-sm"><thead className="bg-zinc-50 text-xs uppercase text-zinc-500"><tr><th className="px-4 py-3">Order / payment</th><th className="px-4 py-3">Requested amount</th><th className="px-4 py-3">Attempt / provider</th><th className="px-4 py-3">Manual case</th><th className="px-4 py-3">Action</th></tr></thead>
        <tbody className="divide-y divide-zinc-100">{loading ? <tr><td colSpan={5} className="p-10 text-center text-zinc-500"><Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin"/>Loading cases</td></tr>
          : rows.length === 0 ? <tr><td colSpan={5} className="p-10 text-center text-zinc-500">No persisted cancellation refund attempts were found in the bounded case window.</td></tr>
            : rows.map((row) => <tr key={`${row.orderId}:${row.attemptId}`}>
              <td className="px-4 py-4"><div className="font-medium text-zinc-900">{row.orderReference}</div><div className="mt-1 text-xs text-zinc-500">Payment {row.paymentReference || 'unavailable'}</div><div className="text-xs text-zinc-500">Order ref {row.orderId}</div></td>
              <td className="px-4 py-4 font-medium">{money(row.requestedAmountPaise, row.currency)}</td>
              <td className="px-4 py-4"><div className="capitalize">{row.attemptState.replaceAll('_', ' ')}</div><div className="mt-1 text-xs text-zinc-500">Refund {row.providerRefundReference || 'not identified'} · {row.providerStatus || 'unverified'}</div></td>
              <td className="px-4 py-4"><div className="capitalize">{row.reconciliationState.replaceAll('_', ' ')}</div><div className="mt-1 text-xs text-zinc-500">{row.reconciliationRequired ? row.reason || 'Review required' : row.financialPosting.replaceAll('_', ' ')}</div></td>
              <td className="px-4 py-4"><div className="space-y-2">{canRecord && availableActions(row).map((nextAction) => <button key={nextAction} type="button" onClick={() => { setSelected(row); setAction(nextAction); setMessage(''); }} className="rounded-lg bg-zinc-950 px-3 py-2 text-xs font-semibold text-white">{actionLabel[nextAction]}</button>)}
                <details className="text-xs"><summary className="cursor-pointer text-zinc-600">Recorded activity ({row.activity.length})</summary><ol className="mt-2 space-y-2">{row.activity.map((entry, index) => <li key={`${entry.createdAt}:${index}`} className="rounded bg-zinc-50 p-2"><div className="font-medium">{entry.outcome.replaceAll('_', ' ')}</div><div className="text-zinc-500">{entry.action} · {entry.createdAt || 'time unavailable'} · {entry.actorReference || 'actor unavailable'}</div>{entry.reason && <div className="mt-1">Reason: {entry.reason}</div>}{entry.evidenceReference && <div>Evidence reference: {entry.evidenceReference}</div>}{entry.providerRefundReference && <div>Refund: {entry.providerRefundReference}</div>}</li>)}</ol></details>
              </div></td>
            </tr>)}</tbody>
        </table>
    </div>
    <p className="text-xs text-zinc-500">This bounded queue is based on existing cancellation refund attempts. Legacy/unmapped webhook reviews remain in <a className="underline" href="/admin/refund-webhook-review">Legacy Refund Review</a>. Return refunds remain blocked until a supported server-calculated unit refund amount exists.</p>
    <div className="flex gap-2 rounded-xl border border-zinc-200 bg-zinc-50 p-4 text-xs text-zinc-600"><ShieldCheck className="h-4 w-4 shrink-0"/><p>Generic admin access is read-only for finance actions. Approval and evidence actions are bound to the configured owner UID, server timestamps, reason, evidence reference, and idempotency key. No refund amount can be entered by the browser.</p></div>

    {selected && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"><section role="dialog" aria-modal="true" aria-labelledby="manual-refund-title" className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl">
      <h2 id="manual-refund-title" className="font-semibold text-zinc-950">{actionLabel[action]}</h2><p className="mt-1 text-sm text-zinc-600">{selected.orderReference} · {money(selected.requestedAmountPaise, selected.currency)}</p>
      <form className="mt-5 space-y-4" onSubmit={submitAction}>
        {action === 'submission_recorded' && <label className="block text-sm">Provider refund ID, if available<input value={providerRefundId} onChange={(event) => setProviderRefundId(event.target.value)} maxLength={128} className="mt-1 min-h-10 w-full rounded-lg border px-3" /></label>}
        {action === 'verify_processed' && <label className="block text-sm">Razorpay webhook event ID<input required value={webhookEventId} onChange={(event) => setWebhookEventId(event.target.value)} maxLength={200} className="mt-1 min-h-10 w-full rounded-lg border px-3" /></label>}
        <label className="block text-sm">Reason<textarea required minLength={10} maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} className="mt-1 w-full rounded-lg border p-3" rows={3}/></label>
        <label className="block text-sm">Evidence reference<textarea required minLength={3} maxLength={300} value={evidenceReference} onChange={(event) => setEvidenceReference(event.target.value)} className="mt-1 w-full rounded-lg border p-3" rows={2} placeholder="Internal evidence reference; not proof of provider processing"/></label>
        <p className="text-xs text-amber-800">This action only records evidence. It does not call Razorpay, change order totals, or post a refund to a ledger.</p>
        <div className="flex justify-end gap-2"><button type="button" onClick={() => setSelected(null)} className="rounded-lg border px-4 py-2 text-sm">Cancel</button><button disabled={saving || !canRecord} className="rounded-lg bg-zinc-950 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{saving ? 'Recording...' : 'Record action'}</button></div>
      </form>
    </section></div>}
  </section>;
}
