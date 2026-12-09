'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Loader2, RefreshCw, ShieldCheck } from 'lucide-react';

type Candidate = {
  orderId: string; orderReference: string; itemId: string; title: string; supplierId: string | null;
  unitIndex: number | null; state: string; reason: string; readyAfter?: string;
  wholesaleUnitAmountPaise?: number; amountPaise?: number; earningId?: string;
};
type Settlement = { id: string; supplierId: string; amountPaise: number; currency: string; periodStart: string; periodEnd: string; settlementReference: string; recordedAt?: string; state: string };
type ActionCandidate = Candidate & { unitIndex: number; supplierId: string };

function money(value: number | undefined) {
  if (!Number.isSafeInteger(value)) return 'Amount unavailable';
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(value! / 100);
}

function utcDateTime(value: string) {
  return new Date(`${value}T00:00:00.000Z`).toISOString();
}

export default function AdminSupplierSettlementsPage() {
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [settlements, setSettlements] = useState<Settlement[]>([]);
  const [supplierFilter, setSupplierFilter] = useState('');
  const [periodStart, setPeriodStart] = useState('');
  const [periodEnd, setPeriodEnd] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [recording, setRecording] = useState<ActionCandidate | null>(null);
  const [form, setForm] = useState({ amountPaise: '', reason: '', evidenceReference: '', accountingEvidenceReference: '' });
  const [settlementForm, setSettlementForm] = useState({ reference: '', evidence: '', reason: '' });
  const [canRecord, setCanRecord] = useState(false);
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const query = new URLSearchParams();
      if (supplierFilter.trim()) query.set('supplierId', supplierFilter.trim());
      if (periodStart || periodEnd) {
        if (!periodStart || !periodEnd) throw new Error('Choose both UTC settlement period boundaries.');
        query.set('periodStart', utcDateTime(periodStart)); query.set('periodEnd', utcDateTime(periodEnd));
      }
      const response = await fetch(`/api/admin/supplier-settlements?${query}`, { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not load settlement records.');
      setCandidates(Array.isArray(data.candidates) ? data.candidates : []);
      setSettlements(Array.isArray(data.settlements) ? data.settlements : []);
      setCanRecord(data.canRecordFinanceActions === true); setConfigured(data.financeActionConfigured === true);
      setSelected([]);
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'Could not load settlement records.'); }
    finally { setLoading(false); }
  }, [supplierFilter, periodStart, periodEnd]);

  useEffect(() => { const timer = window.setTimeout(() => { void load(); }, 0); return () => window.clearTimeout(timer); }, [load]);

  const selectedCandidates = useMemo(() => candidates.filter((entry): entry is ActionCandidate =>
    Boolean(entry.earningId && entry.state === 'eligible' && entry.supplierId && selected.includes(entry.earningId))), [candidates, selected]);
  const selectedSupplier = new Set(selectedCandidates.map((entry) => entry.supplierId)).size === 1 ? selectedCandidates[0]?.supplierId : undefined;
  const totalPaise = selectedCandidates.reduce((sum, entry) => sum + (entry.amountPaise || 0), 0);

  async function recordEarning(event: React.FormEvent) {
    event.preventDefault(); if (!recording || saving) return;
    setSaving(true); setMessage('');
    try {
      const response = await fetch('/api/admin/supplier-settlements', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'record_earning', orderId: recording.orderId, itemId: recording.itemId,
          unitIndex: recording.unitIndex, amountPaise: Number(form.amountPaise), reason: form.reason,
          evidenceReference: form.evidenceReference, accountingEvidenceReference: form.accountingEvidenceReference }),
      });
      const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Earning could not be recorded.');
      setMessage('Owner-verified earning record created. No automatic calculation or transfer occurred.');
      setRecording(null); setForm({ amountPaise: '', reason: '', evidenceReference: '', accountingEvidenceReference: '' }); await load();
    } catch (caught) { setMessage(caught instanceof Error ? caught.message : 'Earning could not be recorded.'); }
    finally { setSaving(false); }
  }

  async function recordSettlement(event: React.FormEvent) {
    event.preventDefault(); if (!selectedSupplier || !selectedCandidates.length || saving) return;
    setSaving(true); setMessage('');
    try {
      const response = await fetch('/api/admin/supplier-settlements', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `supplier_settlement_${crypto.randomUUID()}` },
        body: JSON.stringify({ action: 'record_settlement', supplierId: selectedSupplier,
          earningIds: selectedCandidates.map((entry) => entry.earningId), periodStart: utcDateTime(periodStart), periodEnd: utcDateTime(periodEnd),
          settlementReference: settlementForm.reference, evidenceReference: settlementForm.evidence, reason: settlementForm.reason }),
      });
      const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Settlement record could not be saved.');
      setMessage(`Manual settlement record saved for ${money(data.amountPaise)}. Casaio did not initiate a transfer.`);
      setSettlementForm({ reference: '', evidence: '', reason: '' }); await load();
    } catch (caught) { setMessage(caught instanceof Error ? caught.message : 'Settlement record could not be saved.'); }
    finally { setSaving(false); }
  }

  return <section className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
    <header className="flex flex-wrap items-start justify-between gap-4"><div>
      <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Finance controls</p>
      <h1 className="mt-1 font-serif text-3xl font-bold text-zinc-950">Manual supplier settlements</h1>
      <p className="mt-2 max-w-3xl text-sm text-zinc-600">Only policy-versioned orders are reviewed. Carrier webhook receipt time starts the conservative seven-day hold. Amounts are never calculated from missing commission, tax, discount, shipping, or refund rules.</p>
    </div><button type="button" onClick={() => void load()} disabled={loading} className="inline-flex min-h-10 items-center gap-2 rounded-lg border px-3 text-sm disabled:opacity-50"><RefreshCw className="h-4 w-4"/>Refresh</button></header>
    {!configured && <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">Finance approver is not configured. All financial writes are disabled.</div>}
    {configured && !canRecord && <div className="rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-900">Read-only finance view. Generic admin access does not authorize settlement actions.</div>}
    {message && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">{message}</div>}
    {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
    <div className="grid gap-3 rounded-xl border bg-white p-4 md:grid-cols-4">
      <label className="text-sm">Supplier ID<input value={supplierFilter} onChange={(event) => setSupplierFilter(event.target.value)} className="mt-1 w-full rounded border p-2" /></label>
      <label className="text-sm">Period start (UTC date)<input type="date" value={periodStart} onChange={(event) => setPeriodStart(event.target.value)} className="mt-1 w-full rounded border p-2" /></label>
      <label className="text-sm">Period end (UTC date, exclusive)<input type="date" value={periodEnd} onChange={(event) => setPeriodEnd(event.target.value)} className="mt-1 w-full rounded border p-2" /></label>
      <div className="self-end text-xs text-zinc-500">Settlement periods must span exactly 14 days.</div>
    </div>
    <div className="overflow-x-auto rounded-xl border bg-white"><table className="min-w-[900px] w-full text-left text-sm"><thead className="bg-zinc-50 text-xs uppercase text-zinc-500"><tr><th className="p-3">Unit / order</th><th className="p-3">Supplier</th><th className="p-3">Wholesale snapshot</th><th className="p-3">State / reason</th><th className="p-3">Action</th></tr></thead>
      <tbody className="divide-y">{loading ? <tr><td colSpan={5} className="p-8 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin"/></td></tr> : candidates.length === 0 ? <tr><td colSpan={5} className="p-8 text-center text-zinc-500">No policy-versioned order items in the bounded review window.</td></tr> : candidates.map((row, index) => <tr key={`${row.orderId}:${row.itemId}:${row.unitIndex ?? index}`}>
        <td className="p-3"><div className="font-medium">{row.title} · unit {row.unitIndex === null ? 'review' : row.unitIndex + 1}</div><div className="text-xs text-zinc-500">{row.orderReference}</div></td>
        <td className="p-3 font-mono text-xs">{row.supplierId || 'missing'}</td><td className="p-3">{money(row.wholesaleUnitAmountPaise)}</td>
        <td className="p-3"><div className="capitalize">{row.state.replaceAll('_', ' ')}</div><div className="max-w-sm text-xs text-zinc-500">{row.reason}</div>{row.readyAfter && <div className="text-xs text-zinc-500">Window elapsed: {new Date(row.readyAfter).toLocaleString()}</div>}</td>
        <td className="p-3">{canRecord && row.state === 'eligible_for_manual_amount' && row.unitIndex !== null && row.supplierId && <button type="button" onClick={() => { setRecording(row as ActionCandidate); setMessage(''); }} className="rounded bg-zinc-950 px-3 py-2 text-xs font-semibold text-white">Record verified earning</button>}
          {canRecord && row.state === 'eligible' && row.earningId && <label className="inline-flex items-center gap-2"><input type="checkbox" checked={selected.includes(row.earningId)} onChange={(event) => setSelected((current) => event.target.checked ? [...current, row.earningId!] : current.filter((id) => id !== row.earningId))}/>Select {money(row.amountPaise)}</label>}</td>
      </tr>)}</tbody></table></div>
    {selected.length > 0 && <form onSubmit={recordSettlement} className="space-y-3 rounded-xl border border-orange-200 bg-orange-50 p-4">
      <h2 className="font-semibold">Record manually completed settlement</h2><p className="text-sm">Supplier: {selectedSupplier || 'Select units from one supplier only'} · Exact selected balance: {money(totalPaise)}</p>
      <div className="grid gap-3 md:grid-cols-3"><label className="text-sm">Settlement reference<input required minLength={8} maxLength={300} value={settlementForm.reference} onChange={(event) => setSettlementForm({ ...settlementForm, reference: event.target.value })} className="mt-1 w-full rounded border p-2"/></label>
        <label className="text-sm">Evidence reference<input required minLength={8} maxLength={300} value={settlementForm.evidence} onChange={(event) => setSettlementForm({ ...settlementForm, evidence: event.target.value })} className="mt-1 w-full rounded border p-2"/></label>
        <label className="text-sm">Reason<input required minLength={10} maxLength={500} value={settlementForm.reason} onChange={(event) => setSettlementForm({ ...settlementForm, reason: event.target.value })} className="mt-1 w-full rounded border p-2"/></label></div>
      <button disabled={!selectedSupplier || !periodStart || !periodEnd || saving} className="rounded bg-orange-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">Record external settlement</button>
      <p className="text-xs text-zinc-600">This records a settlement already completed outside Casaio. It does not send payment instructions or initiate a bank transfer.</p>
    </form>}
    <section className="space-y-3"><h2 className="font-serif text-2xl font-semibold">Recorded settlements</h2><div className="grid gap-3 md:grid-cols-2">{settlements.map((entry) => <article key={entry.id} className="rounded-xl border bg-white p-4"><div className="flex items-center gap-2 font-medium"><ShieldCheck className="h-4 w-4 text-emerald-700"/>{money(entry.amountPaise)} · {entry.state.replaceAll('_', ' ')}</div><div className="mt-2 text-sm">Supplier {entry.supplierId}</div><div className="text-xs text-zinc-500">{entry.periodStart} — {entry.periodEnd} · Ref {entry.settlementReference}</div></article>)}</div></section>
    {recording && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"><form onSubmit={recordEarning} className="w-full max-w-xl space-y-4 rounded-2xl bg-white p-6"><h2 className="text-lg font-semibold">Record externally verified unit earning</h2><p className="text-sm text-zinc-600">{recording.orderReference} · {recording.title}, unit {recording.unitIndex + 1}. Maximum source wholesale snapshot: {money(recording.wholesaleUnitAmountPaise)}. No commission or tax is calculated here.</p>
      <label className="block text-sm">Final verified eligible amount (integer INR paise)<input required type="number" min="1" max={recording.wholesaleUnitAmountPaise} step="1" value={form.amountPaise} onChange={(event) => setForm({ ...form, amountPaise: event.target.value })} className="mt-1 w-full rounded border p-2"/></label>
      <label className="block text-sm">Reason<input required minLength={10} maxLength={500} value={form.reason} onChange={(event) => setForm({ ...form, reason: event.target.value })} className="mt-1 w-full rounded border p-2"/></label>
      <label className="block text-sm">Finance evidence reference<input required minLength={8} maxLength={300} value={form.evidenceReference} onChange={(event) => setForm({ ...form, evidenceReference: event.target.value })} className="mt-1 w-full rounded border p-2"/></label>
      <label className="block text-sm">Accountant approval evidence reference<input required minLength={8} maxLength={300} value={form.accountingEvidenceReference} onChange={(event) => setForm({ ...form, accountingEvidenceReference: event.target.value })} className="mt-1 w-full rounded border p-2"/></label>
      <div className="flex justify-end gap-2"><button type="button" onClick={() => setRecording(null)} className="rounded border px-3 py-2 text-sm">Cancel</button><button disabled={saving} className="rounded bg-zinc-950 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50">{saving ? 'Saving…' : 'Record verified amount'}</button></div>
      <p className="text-xs text-amber-800"><AlertTriangle className="mr-1 inline h-3 w-3"/>Only record amounts already independently checked against finance and accountant evidence.</p>
    </form></div>}
  </section>;
}
