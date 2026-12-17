'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, Loader2, RefreshCw } from 'lucide-react';
import type { ReturnCaseState } from '@/types/returns';
import { APPROVED_RETURN_WARNING, eligibilityReasonLabel, RETURN_TRANSITIONS, returnReasonLabel, returnStateLabel } from '@/lib/returns/admin-view';

type Evidence = { outcome: string; reason: string; timestampSource?: string; deliveryTimestamp?: string; evaluatedAt?: string; shipmentId?: string; parcelId?: string };
type ReturnDetail = {
  returnRequest: { id: string; orderId: string; orderNumber: string; state: ReturnCaseState; stateVersion: number; reasonCode: string; description?: string; createdAt: string | null; updatedAt: string | null; eligibility: Evidence[]; decision?: { state?: string; reason?: string; actorUid?: string; decidedAt?: string | null } };
  customer: { name: string; email?: string; phone?: string };
  items: Array<{ title: string; variantSku?: string; unitIndex?: number; supplierId?: string; supplierName?: string; shipmentId?: string; parcelId?: string; deliveryEvidence: Evidence; supplierReportedDeliveredAt?: string | null }>;
  shipments: Array<{ id: string; unavailable?: boolean; status?: string; reconciliationRequired?: boolean; reconciliationResolutionReason?: string; carrierConfirmedDeliveredAt?: string | null; providerDeliveryTimestamp?: string; latestProviderEventAt?: string | null; awbNumber?: string; courierName?: string; trackingUrl?: string; parcels?: Array<{ id?: string; orderItemId?: string; unitIndex?: number; status?: string }> }>;
  events: Array<{ eventId: string; previousState: string | null; nextState: string; previousVersion: number; nextVersion: number; actorUid: string; actorRole: string; reason: string; evidenceReference?: string; createdAt: string | null }>;
};
type DecisionTarget = ReturnCaseState;

function dateLabel(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Unavailable';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export default function AdminReturnDetailPage() {
  const params = useParams();
  const returnId = params?.returnId as string;
  const [detail, setDetail] = useState<ReturnDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [dialogTarget, setDialogTarget] = useState<DecisionTarget | null>(null);
  const [reason, setReason] = useState('');
  const [evidenceReference, setEvidenceReference] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submitLock = useRef(false);

  const load = useCallback(async () => {
    if (!returnId) return;
    setLoading(true); setError(null);
    try {
      const response = await fetch(`/api/admin/returns/${encodeURIComponent(returnId)}`, { cache: 'no-store', credentials: 'same-origin' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Return details could not be loaded.');
      setDetail(body as ReturnDetail);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Return details could not be loaded.'); }
    finally { setLoading(false); }
  }, [returnId]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  function openDecision(target: DecisionTarget) {
    setReason(''); setEvidenceReference(''); setFeedback(null); setDialogTarget(target);
  }

  async function confirmDecision(event: React.FormEvent) {
    event.preventDefault();
    if (!detail || !dialogTarget || submitLock.current) return;
    if (reason.trim().length < 10 || reason.trim().length > 500) return;
    if (detail.returnRequest.state === 'evidence_review' && dialogTarget === 'under_review' && (evidenceReference.trim().length < 8 || evidenceReference.trim().length > 300)) return;
    submitLock.current = true; setSubmitting(true); setFeedback(null);
    try {
      const response = await fetch(`/api/admin/returns/${encodeURIComponent(returnId)}/decision`, {
        method: 'POST', cache: 'no-store', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nextState: dialogTarget, expectedVersion: detail.returnRequest.stateVersion, reason: reason.trim(), ...(evidenceReference.trim() ? { evidenceReference: evidenceReference.trim() } : {}) }),
      });
      const body = await response.json().catch(() => ({}));
      if (response.status === 409) {
        setDialogTarget(null);
        setFeedback('This request changed while you were reviewing it. The latest version is being loaded; review it again before deciding.');
        await load();
        return;
      }
      if (!response.ok) throw new Error(body.error || 'Decision was not recorded. Refresh the request before trying again.');
      setDialogTarget(null);
      setFeedback(`Server confirmed the request is now ${returnStateLabel(body.state)} (version ${body.stateVersion}).`);
      await load();
    } catch (cause) {
      setDialogTarget(null);
      setFeedback(cause instanceof Error ? `${cause.message} Refresh the request before making another decision.` : 'The decision outcome is uncertain. Refresh the request before making another decision.');
      await load();
    } finally { submitLock.current = false; setSubmitting(false); }
  }

  if (loading && !detail) return <div role="status" className="flex min-h-48 items-center justify-center gap-2 text-zinc-600"><Loader2 className="h-6 w-6 animate-spin text-orange-700" />Loading return review…</div>;
  if (error && !detail) return <section className="space-y-4 rounded-xl border border-red-200 bg-red-50 p-5" role="alert"><h1 className="text-xl font-bold">Return request unavailable</h1><p>{error}</p><button type="button" onClick={() => void load()} className="min-h-11 rounded border border-red-300 px-4">Try again</button><Link href="/admin/returns" className="ml-4 underline">Back to queue</Link></section>;
  if (!detail) return null;

  const request = detail.returnRequest;
  const allowedTargets = RETURN_TRANSITIONS[request.state] || [];
  const evidenceRefRequired = request.state === 'evidence_review' && dialogTarget === 'under_review';
  const canSubmitDecision = reason.trim().length >= 10 && reason.trim().length <= 500 && (!evidenceRefRequired || (evidenceReference.trim().length >= 8 && evidenceReference.trim().length <= 300));

  return <main className="space-y-6 p-4 sm:p-6">
    <Link href="/admin/returns" className="inline-flex min-h-10 items-center gap-2 text-sm text-orange-800 underline"><ArrowLeft className="h-4 w-4" />Return queue</Link>
    <header className="flex flex-col gap-3 border-b border-zinc-200 pb-5 sm:flex-row sm:items-start sm:justify-between">
      <div><p className="text-xs uppercase tracking-wide text-zinc-500">Return reference</p><h1 className="break-all font-mono text-xl font-bold text-zinc-950">{request.id}</h1><p className="mt-2 text-sm text-zinc-700">Order <Link href="/admin/orders" className="text-orange-800 underline">{request.orderNumber}</Link> · requested {dateLabel(request.createdAt)}</p></div>
      <div className="flex items-center gap-3"><span className="rounded-full bg-amber-50 px-3 py-1.5 text-sm font-semibold text-amber-950">{returnStateLabel(request.state)}</span><span className="text-sm text-zinc-600">Version {request.stateVersion}</span><button type="button" onClick={() => void load()} disabled={loading} aria-label="Refresh return details" className="inline-flex min-h-10 items-center gap-2 rounded border px-3 text-sm disabled:opacity-50"><RefreshCw className="h-4 w-4" />Refresh</button></div>
    </header>
    {feedback && <p role="status" className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-950">{feedback}</p>}
    {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</p>}

    {request.state === 'approved' && <aside role="status" className="sticky top-2 z-10 rounded-lg border-2 border-amber-400 bg-amber-50 p-4 text-sm font-semibold text-amber-950 shadow">{APPROVED_RETURN_WARNING}</aside>}
    <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <article className="rounded-xl border border-zinc-200 bg-white p-4 sm:p-5"><h2 className="font-semibold text-zinc-950">Customer and request</h2><dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2"><div><dt className="text-xs text-zinc-500">Name</dt><dd>{detail.customer.name}</dd></div><div><dt className="text-xs text-zinc-500">Email</dt><dd className="break-all">{detail.customer.email || 'Unavailable'}</dd></div><div><dt className="text-xs text-zinc-500">Phone</dt><dd>{detail.customer.phone || 'Unavailable'}</dd></div><div><dt className="text-xs text-zinc-500">Reason category</dt><dd>{returnReasonLabel(request.reasonCode)}</dd></div></dl><h3 className="mt-4 text-sm font-semibold">Customer-reported explanation</h3><p className="mt-1 whitespace-pre-wrap text-sm text-zinc-700">{request.description || 'No additional explanation provided.'}</p><p className="mt-3 text-xs text-zinc-500">Updated {dateLabel(request.updatedAt)}</p></article>
      <article className="rounded-xl border border-zinc-200 bg-white p-4 sm:p-5"><h2 className="font-semibold text-zinc-950">Server-recorded eligibility</h2><p className="mt-1 text-xs text-zinc-500">This is the outcome recorded when the request was submitted; this page does not recalculate eligibility.</p><div className="mt-3 space-y-3">{request.eligibility.map((evidence, index) => <div key={`${evidence.shipmentId || 'none'}-${evidence.parcelId || 'none'}-${index}`} className="rounded-lg border border-zinc-200 p-3"><p className="text-sm font-semibold capitalize">{evidence.outcome.replace(/_/g, ' ')}</p><p className="mt-1 text-sm text-zinc-700">{evidence.reason || eligibilityReasonLabel(undefined)}</p><p className="mt-1 text-xs text-zinc-600">Timestamp source: {evidence.timestampSource || 'No source recorded'}</p>{evidence.deliveryTimestamp && <p className="text-xs text-zinc-600">Recorded delivery time: {dateLabel(evidence.deliveryTimestamp)}</p>}{evidence.shipmentId && <p className="break-all text-xs text-zinc-600">Shipment reference: {evidence.shipmentId}</p>}{evidence.parcelId && <p className="break-all text-xs text-zinc-600">Parcel reference: {evidence.parcelId}</p>}</div>)}</div></article>
    </section>

    <section className="space-y-3"><h2 className="text-lg font-semibold text-zinc-950">Selected units and shipping evidence</h2>{detail.items.map((item, index) => <article key={`${item.shipmentId || 'no-shipment'}-${item.unitIndex ?? index}-${index}`} className="rounded-xl border border-zinc-200 bg-white p-4 sm:p-5"><div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between"><div><h3 className="font-semibold text-zinc-900">{item.title}{item.variantSku ? ` · ${item.variantSku}` : ''}</h3><p className="text-sm text-zinc-600">Unit {typeof item.unitIndex === 'number' ? item.unitIndex + 1 : 'unknown'}</p></div><p className="text-sm text-zinc-700">Supplier: {item.supplierName || item.supplierId || 'Association unavailable'}</p></div>
      <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2"><div><dt className="text-xs text-zinc-500">Eligibility evidence</dt><dd>{item.deliveryEvidence?.reason || 'Evidence is missing or malformed; manual review required.'}</dd></div><div><dt className="text-xs text-zinc-500">Evidence source</dt><dd>{item.deliveryEvidence?.timestampSource || 'No trusted source recorded'}</dd></div><div><dt className="text-xs text-zinc-500">Shipment reference</dt><dd className="break-all">{item.shipmentId || item.deliveryEvidence?.shipmentId || 'Unavailable'}</dd></div><div><dt className="text-xs text-zinc-500">Parcel reference</dt><dd className="break-all">{item.parcelId || item.deliveryEvidence?.parcelId || 'Unavailable'}</dd></div></dl>
      {item.supplierReportedDeliveredAt && <p className="mt-3 rounded bg-zinc-50 p-3 text-sm text-zinc-700"><strong>Supplier-reported delivery:</strong> {dateLabel(item.supplierReportedDeliveredAt)}. This is not carrier proof.</p>}
    </article>)}</section>

    <section className="space-y-3"><h2 className="text-lg font-semibold text-zinc-950">Current shipment records</h2>{detail.shipments.length ? detail.shipments.map((shipment) => <article key={shipment.id} className="rounded-xl border border-zinc-200 bg-white p-4 sm:p-5"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="break-all font-mono text-sm font-semibold">Shipment {shipment.id}</h3><span className="rounded bg-zinc-100 px-2 py-1 text-xs font-medium">{shipment.unavailable ? 'Record unavailable' : shipment.status}</span></div>{shipment.reconciliationRequired && <div role="alert" className="mt-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"><p className="font-semibold">Shipment reconciliation is required.</p><p>{shipment.reconciliationResolutionReason || 'Review the shipment event history before relying on delivery evidence.'}</p><Link href="/admin/shipments" className="mt-2 inline-flex min-h-9 items-center font-semibold underline">Open shipment reconciliation</Link></div>}<dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2"><div><dt className="text-xs text-zinc-500">Carrier-confirmed delivery marker</dt><dd>{shipment.carrierConfirmedDeliveredAt ? `${dateLabel(shipment.carrierConfirmedDeliveredAt)} (Casaio webhook receipt time)` : 'No marker recorded'}</dd></div><div><dt className="text-xs text-zinc-500">Provider-reported timestamp</dt><dd>{shipment.providerDeliveryTimestamp || 'Unavailable'} (semantics/timezone unverified)</dd></div><div><dt className="text-xs text-zinc-500">Latest carrier event received</dt><dd>{dateLabel(shipment.latestProviderEventAt)}</dd></div><div><dt className="text-xs text-zinc-500">Carrier / AWB</dt><dd>{shipment.courierName || 'Unavailable'} · {shipment.awbNumber || 'AWB unavailable'}</dd></div></dl>{shipment.trackingUrl && <a href={shipment.trackingUrl} target="_blank" rel="noreferrer" className="mt-2 inline-flex min-h-9 items-center text-sm text-orange-800 underline">Open carrier tracking</a>}{shipment.parcels?.length ? <ul className="mt-3 list-disc pl-5 text-sm text-zinc-700">{shipment.parcels.map((parcel, parcelIndex) => <li key={`${parcel.id || 'parcel'}-${parcelIndex}`}>Parcel {parcel.id || 'reference unavailable'} · unit {typeof parcel.unitIndex === 'number' ? parcel.unitIndex + 1 : 'unknown'} · {parcel.status || 'status unavailable'}</li>)}</ul> : null}</article>) : <p className="rounded-lg border border-dashed p-4 text-sm text-zinc-600">No linked shipment records are available for this request.</p>}</section>

    <section className="rounded-xl border border-zinc-200 bg-white p-4 sm:p-5"><h2 className="text-lg font-semibold text-zinc-950">Administrative audit history</h2><ol className="mt-4 space-y-4">{detail.events.map((event) => <li key={event.eventId} className="border-l-2 border-zinc-300 pl-4"><div className="flex flex-wrap justify-between gap-2"><p className="font-semibold">{event.previousState || 'Created'} → {returnStateLabel(event.nextState)} · version {event.nextVersion}</p><time className="text-xs text-zinc-500">{dateLabel(event.createdAt)}</time></div><p className="mt-1 text-sm text-zinc-700">{event.reason}</p><p className="text-xs text-zinc-500">Actor: {event.actorRole} · {event.actorUid}</p>{event.evidenceReference && <p className="break-all text-xs text-zinc-600">Evidence reference: {event.evidenceReference}</p>}</li>)}</ol></section>

    {allowedTargets.length > 0 && <section className="rounded-xl border border-zinc-200 bg-white p-4 sm:p-5"><h2 className="font-semibold text-zinc-950">Available review actions</h2><p className="mt-1 text-xs text-zinc-600">Each action is checked against the current state version on the server. Decisions do not issue refunds or arrange return shipping.</p><div className="mt-3 flex flex-wrap gap-2">{allowedTargets.map((target) => <button key={target} type="button" onClick={() => openDecision(target)} className="min-h-11 rounded-md border border-zinc-300 px-4 text-sm font-semibold hover:bg-zinc-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-700">{target === 'under_review' ? 'Move to under review' : target === 'evidence_review' ? 'Flag for evidence review' : target === 'approved' ? 'Approve return request' : target === 'rejected' ? 'Reject return request' : 'Close request'}</button>)}</div></section>}

    {dialogTarget && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"><section role="dialog" aria-modal="true" aria-labelledby="return-decision-title" className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-xl sm:p-6"><h2 id="return-decision-title" className="text-lg font-bold">Confirm {returnStateLabel(dialogTarget).toLowerCase()}</h2><p className="mt-2 text-sm text-zinc-700">Current status: <strong>{returnStateLabel(request.state)}</strong> · version <strong>{request.stateVersion}</strong>. The server will reject this action if the case has changed.</p>{dialogTarget === 'approved' && <p className="mt-3 rounded bg-amber-50 p-3 text-sm font-semibold text-amber-950">{APPROVED_RETURN_WARNING}</p>}<form onSubmit={confirmDecision} className="mt-4 space-y-3"><label htmlFor="return-decision-reason" className="block text-sm font-medium">Decision reason (10–500 characters)</label><textarea id="return-decision-reason" value={reason} onChange={(event) => setReason(event.target.value)} minLength={10} maxLength={500} required rows={4} className="w-full rounded-md border border-zinc-300 p-3 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-700" />{evidenceRefRequired && <><label htmlFor="return-evidence-reference" className="block text-sm font-medium">Reviewed evidence reference (8–300 characters)</label><input id="return-evidence-reference" value={evidenceReference} onChange={(event) => setEvidenceReference(event.target.value)} minLength={8} maxLength={300} required className="min-h-11 w-full rounded-md border border-zinc-300 px-3" /><p className="text-xs text-zinc-600">Record the source reviewed. Do not invent a delivery time or change provider evidence.</p></>}<div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end"><button type="button" disabled={submitting} onClick={() => setDialogTarget(null)} className="min-h-11 rounded border px-4 disabled:opacity-50">Cancel</button><button type="submit" disabled={submitting || !canSubmitDecision} className="min-h-11 rounded bg-zinc-900 px-4 font-semibold text-white disabled:opacity-50">{submitting ? 'Saving decision…' : `Confirm ${returnStateLabel(dialogTarget).toLowerCase()}`}</button></div></form></section></div>}
  </main>;
}
