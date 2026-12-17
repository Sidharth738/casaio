'use client';

import { useEffect, useRef, useState } from 'react';
import {
  createShipmentReconciliationSubmitter,
  ReconciliationFeedback,
  ShipmentReconciliationWarning,
} from '@/lib/shipments/reconciliation-ui';
import type { ShipmentParcelPackageSnapshot } from '@/types/shipment';

type Supplier = { id: string; storeName: string };
type Mapping = { id: string; supplierId: string; pickupLocationName: string; pickupLocationId: string; status: string };
type Parcel = {
  id: string; orderItemId: string; unitIndex: number; supplierId: string; legacy?: boolean;
  status: string; packageSnapshot?: ShipmentParcelPackageSnapshot | null;
  measuredPackage?: { weightKg: number; lengthCm: number; widthCm: number; heightCm: number; includesPackagingMaterial: true; measuredAt?: string; measuredBy?: string };
};
type Shipment = {
  id: string; orderNumber: string; itemIds: string[]; pickupLocationName?: string; status: string; awbNumber?: string;
  courierName?: string; trackingUrl?: string; bookedAt?: string; dispatchAt?: string; manualInternalNote?: string;
  manualOperations?: boolean; statusSource?: string; updatedAt: string; reconciliationRequired?: boolean; reconciliationResolvedAt?: string; reconciliationResolvedBy?: string;
  reconciliationResolutionReason?: string; latestProviderEventAt?: string; latestProviderStatusId?: number; carrierConfirmedDeliveredAt?: string;
  parcels: Parcel[]; providerCapabilityStatus?: string;
  readiness?: { physicalRequirementsReady: boolean; readyForShipment: boolean; issues: Array<{ code: string; message: string; itemId?: string }> };
};
type EligibleOrder = { orderId: string; orderNumber: string; items: Array<{ itemId: string; title: string; supplierId: string; quantity: number; packageReady: boolean }> };
type ShipmentEvent = { id: string; receivedAt: string; shipmentStatus: string; shipmentStatusId?: number; appliedToShipment: boolean; ignoredReason?: string };
type MeasurementHistory = {
  id: string; action?: string; actorId?: string; timestamp?: string; parcelId?: string; orderItemId?: string; unitIndex?: number;
  previousMeasurement?: Parcel['measuredPackage'] | null; measuredPackage?: Parcel['measuredPackage']; reason?: string;
  manualInternalNote?: string; newState?: { status?: string; courierName?: string; awbNumber?: string; trackingUrl?: string | null; bookedAt?: string; dispatchAt?: string | null; manualInternalNote?: string | null };
  previousState?: { status?: string; reconciliationRequired?: boolean; carrierConfirmedDeliveredAt?: string; providerDeliveryTimestamp?: string; latestProviderEventAt?: string };
};
type ReconciliationFeedbackState = { shipmentId: string; kind: 'success' | 'error'; message: string };

function dateTimeLocal(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return '';
  const date = new Date(value);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function ManualShipmentForm({ shipment, busy, onSave }: {
  shipment: Shipment; busy: boolean; onSave: (shipment: Shipment, values: Record<string, unknown>) => void;
}) {
  const [courierName, setCourierName] = useState(shipment.courierName || '');
  const [awbNumber, setAwbNumber] = useState(shipment.awbNumber || '');
  const [trackingUrl, setTrackingUrl] = useState(shipment.trackingUrl || '');
  const [bookedAt, setBookedAt] = useState(dateTimeLocal(shipment.bookedAt));
  const [dispatchAt, setDispatchAt] = useState(dateTimeLocal(shipment.dispatchAt));
  const [status, setStatus] = useState(shipment.status === 'draft' ? 'awb_assigned' : shipment.status);
  const [internalNote, setInternalNote] = useState(shipment.manualInternalNote || '');
  return <form onSubmit={(event) => {
    event.preventDefault();
    onSave(shipment, {
      expectedUpdatedAt: shipment.updatedAt, courierName, awbNumber, trackingUrl,
      bookedAt: bookedAt ? new Date(bookedAt).toISOString() : '',
      dispatchAt: dispatchAt ? new Date(dispatchAt).toISOString() : '', status, internalNote,
    });
  }} className="mt-3 grid gap-2 rounded border bg-zinc-50 p-3 sm:grid-cols-2">
    <label className="text-xs">Courier / carrier<input aria-label={`Courier for shipment ${shipment.id}`} required minLength={2} maxLength={100} value={courierName} onChange={(event) => setCourierName(event.target.value)} className="mt-1 w-full rounded border bg-white px-2 py-2 text-sm" /></label>
    <label className="text-xs">Tracking / AWB number<input aria-label={`Tracking number for shipment ${shipment.id}`} required minLength={2} maxLength={100} value={awbNumber} onChange={(event) => setAwbNumber(event.target.value)} className="mt-1 w-full rounded border bg-white px-2 py-2 text-sm" /></label>
    <label className="text-xs">Tracking URL (HTTPS only)<input aria-label={`Tracking URL for shipment ${shipment.id}`} type="url" value={trackingUrl} onChange={(event) => setTrackingUrl(event.target.value)} className="mt-1 w-full rounded border bg-white px-2 py-2 text-sm" /></label>
    <label className="text-xs">Carrier booking date<input aria-label={`Booking date for shipment ${shipment.id}`} required type="datetime-local" value={bookedAt} onChange={(event) => setBookedAt(event.target.value)} className="mt-1 w-full rounded border bg-white px-2 py-2 text-sm" /></label>
    <label className="text-xs">Dispatch date (required once dispatched)<input aria-label={`Dispatch date for shipment ${shipment.id}`} type="datetime-local" value={dispatchAt} onChange={(event) => setDispatchAt(event.target.value)} className="mt-1 w-full rounded border bg-white px-2 py-2 text-sm" /></label>
    <label className="text-xs">Recorded status<select aria-label={`Status for shipment ${shipment.id}`} value={status} onChange={(event) => setStatus(event.target.value)} className="mt-1 w-full rounded border bg-white px-2 py-2 text-sm">
      {[shipment.status === 'draft' ? 'awb_assigned' : shipment.status, 'awb_assigned', 'picked_up', 'in_transit', 'out_for_delivery', 'exception', 'return_to_origin'].filter((value, index, values) => values.indexOf(value) === index).map((value) => <option key={value} value={value}>{value.replace(/_/g, ' ')}</option>)}
    </select></label>
    <label className="text-xs sm:col-span-2">Internal admin note (not shown to customers)<textarea aria-label={`Internal note for shipment ${shipment.id}`} maxLength={2000} rows={2} value={internalNote} onChange={(event) => setInternalNote(event.target.value)} className="mt-1 w-full rounded border bg-white px-2 py-2 text-sm" /></label>
    <p className="text-xs text-zinc-600 sm:col-span-2">Dates and status are entered from Casaio’s shipping records. Saving does not verify carrier events or mark delivery.</p>
    <div className="sm:col-span-2"><button disabled={busy || !bookedAt} className="rounded bg-zinc-900 px-3 py-2 text-sm text-white disabled:opacity-50">{busy ? 'Saving…' : 'Save shipment update'}</button></div>
  </form>;
}

function ParcelMeasurementForm({ parcel, busy, onSave }: { parcel: Parcel; busy: boolean; onSave: (parcelId: string, values: Record<string, unknown>) => void }) {
  const [weight, setWeight] = useState(parcel.measuredPackage?.weightKg?.toString() || '');
  const [length, setLength] = useState(parcel.measuredPackage?.lengthCm?.toString() || '');
  const [width, setWidth] = useState(parcel.measuredPackage?.widthCm?.toString() || '');
  const [height, setHeight] = useState(parcel.measuredPackage?.heightCm?.toString() || '');
  const [includesMaterial, setIncludesMaterial] = useState(Boolean(parcel.measuredPackage?.includesPackagingMaterial));
  return <form onSubmit={(event) => { event.preventDefault(); onSave(parcel.id, {
    weightKg: Number(weight), lengthCm: Number(length), widthCm: Number(width), heightCm: Number(height), includesPackagingMaterial: includesMaterial,
  }); }} className="mt-3 space-y-3 rounded border p-3">
    <h4 className="font-medium">Measure packed parcel · cm/kg</h4>
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      <input aria-label={`Parcel ${parcel.id} gross weight kg`} required type="number" min="0.001" max="100" step="any" value={weight} onChange={(event) => setWeight(event.target.value)} placeholder="Gross kg" className="rounded border px-2 py-2" />
      <input aria-label={`Parcel ${parcel.id} length cm`} required type="number" min="0.501" max="300" step="any" value={length} onChange={(event) => setLength(event.target.value)} placeholder="Length cm" className="rounded border px-2 py-2" />
      <input aria-label={`Parcel ${parcel.id} width cm`} required type="number" min="0.501" max="300" step="any" value={width} onChange={(event) => setWidth(event.target.value)} placeholder="Width cm" className="rounded border px-2 py-2" />
      <input aria-label={`Parcel ${parcel.id} height cm`} required type="number" min="0.501" max="300" step="any" value={height} onChange={(event) => setHeight(event.target.value)} placeholder="Height cm" className="rounded border px-2 py-2" />
    </div>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={includesMaterial} onChange={(event) => setIncludesMaterial(event.target.checked)} />Measurements include packing materials</label>
    <button disabled={busy || !includesMaterial} className="rounded bg-zinc-900 px-3 py-2 text-white disabled:opacity-50">{busy ? 'Saving…' : 'Save parcel measurement'}</button>
  </form>;
}

export default function AdminShipmentsPage() {
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [mappings, setMappings] = useState<Mapping[]>([]);
  const [shipments, setShipments] = useState<Shipment[]>([]);
  const [eligibleOrders, setEligibleOrders] = useState<EligibleOrder[]>([]);
  const [selectedOrderId, setSelectedOrderId] = useState('');
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);
  const [manualOrderId, setManualOrderId] = useState('');
  const [manualItemIds, setManualItemIds] = useState<string[]>([]);
  const [eventShipmentId, setEventShipmentId] = useState('');
  const [events, setEvents] = useState<ShipmentEvent[]>([]);
  const [history, setHistory] = useState<MeasurementHistory[]>([]);
  const [supplierId, setSupplierId] = useState('');
  const [pickupLocationId, setPickupLocationId] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [reconciliationDialogId, setReconciliationDialogId] = useState('');
  const [reconciliationReason, setReconciliationReason] = useState('');
  const [reconciliationFeedback, setReconciliationFeedback] = useState<ReconciliationFeedbackState | null>(null);
  const [reconciliationSubmitting, setReconciliationSubmitting] = useState(false);
  const reconciliationSubmitter = useRef(createShipmentReconciliationSubmitter());

  async function refresh() {
    const [mappingResponse, shipmentResponse] = await Promise.all([
      fetch('/api/admin/shiprocket/pickup-mappings', { cache: 'no-store' }),
      fetch('/api/admin/shipments', { cache: 'no-store' }),
    ]);
    if (mappingResponse.ok) { const data = await mappingResponse.json(); setSuppliers(data.suppliers || []); setMappings(data.mappings || []); }
    if (shipmentResponse.ok) {
      const data = await shipmentResponse.json();
      const latestShipments = data.shipments || [];
      setShipments(latestShipments);
      setEligibleOrders(data.eligibleOrders || []);
      return latestShipments as Shipment[];
    }
    return null;
  }
  useEffect(() => {
    const timer = window.setTimeout(() => { void refresh().catch(() => undefined); }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  async function verifyMapping(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setMessage('');
    try {
      const response = await fetch('/api/admin/shiprocket/pickup-mappings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ supplierId, pickupLocationId }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not verify mapping');
      setMessage('Pickup location verified and mapped.'); setPickupLocationId(''); await refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not verify mapping'); }
    finally { setBusy(false); }
  }

  async function createDraft() {
    setBusy(true); setMessage('');
    try {
      const response = await fetch('/api/admin/shipments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: selectedOrderId, itemIds: selectedItemIds }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not create shipment draft');
      setMessage('Internal supplier shipment draft created with one parcel per product unit. No Shiprocket order or pickup request was sent.');
      setSelectedItemIds([]); await refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not create shipment draft'); }
    finally { setBusy(false); }
  }

  async function createManualShipment() {
    setBusy(true); setMessage('');
    try {
      const response = await fetch('/api/admin/shipments/manual', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: manualOrderId, itemIds: manualItemIds }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not create manual shipment record');
      setMessage('Manual shipping record created. No Shiprocket booking or delivery confirmation was sent.');
      setManualItemIds([]); await refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not create manual shipment record'); }
    finally { setBusy(false); }
  }

  async function saveManualShipment(shipment: Shipment, values: Record<string, unknown>) {
    setBusy(true); setMessage('');
    try {
      const response = await fetch(`/api/admin/shipments/${encodeURIComponent(shipment.id)}/manual`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save manual shipment update');
      setMessage('Manual shipment details saved with an audit record. Delivery was not confirmed.'); await refresh(); await loadHistory(shipment.id);
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not save manual shipment update'); }
    finally { setBusy(false); }
  }

  async function saveMeasurement(parcelId: string, values: Record<string, unknown>) {
    const shipment = shipments.find((entry) => entry.parcels.some((parcel) => parcel.id === parcelId));
    if (!shipment) return;
    setBusy(true); setMessage('');
    try {
      const response = await fetch(`/api/admin/shipments/${encodeURIComponent(shipment.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parcelId, measuredPackage: values }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save parcel measurement');
      setMessage('Parcel measurement saved with an audit record. No provider request was sent.'); await refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not save parcel measurement'); }
    finally { setBusy(false); }
  }

  async function loadHistory(shipmentId: string) {
    setEventShipmentId(shipmentId); setEvents([]); setHistory([]);
    const response = await fetch(`/api/admin/shipments/${encodeURIComponent(shipmentId)}/events`, { cache: 'no-store' });
    if (response.ok) { const data = await response.json(); setEvents(data.events || []); setHistory(data.history || []); }
  }

  async function resolveReconciliation(shipment: Shipment) {
    setReconciliationSubmitting(true);
    try {
      const result = await reconciliationSubmitter.current({
        shipmentId: shipment.id,
        expectedUpdatedAt: shipment.updatedAt,
        reason: reconciliationReason,
      });
      if (result.kind === 'busy') return;
      if (result.kind === 'invalid_reason') {
        setReconciliationFeedback({ shipmentId: shipment.id, kind: 'error', message: 'Enter a resolution reason between 10 and 1000 characters.' });
        return;
      }
      if (result.kind === 'failed') {
        setReconciliationFeedback({ shipmentId: shipment.id, kind: 'error', message: result.message });
        return;
      }
      if (result.kind === 'stale') {
        setReconciliationDialogId('');
        setReconciliationReason('');
        try {
          const latestShipments = await refresh();
          const latestShipment = latestShipments?.find((entry) => entry.id === shipment.id);
          const message = !latestShipments
            ? 'The shipment changed, but its latest data could not be refreshed. Refresh and review the current status and tracking details before trying again.'
            : !latestShipment
              ? 'The shipment changed and was not present in the refreshed list. Refresh and review before trying again.'
              : `${result.message} Latest status: ${latestShipment.status}. Review the refreshed tracking details before trying again.`;
          setReconciliationFeedback({
            shipmentId: shipment.id,
            kind: 'error',
            message,
          });
        } catch {
          setReconciliationFeedback({
            shipmentId: shipment.id,
            kind: 'error',
            message: 'The shipment changed. Refresh failed, so review the latest status and tracking details before trying again.',
          });
        }
        return;
      }

      setReconciliationDialogId('');
      setReconciliationReason('');
      setReconciliationFeedback({ shipmentId: shipment.id, kind: 'success', message: 'The server confirmed that reconciliation was resolved.' });
      try {
        const latestShipments = await refresh();
        await loadHistory(shipment.id);
        if (!latestShipments) {
          setReconciliationFeedback({
            shipmentId: shipment.id,
            kind: 'success',
            message: 'The server confirmed resolution, but shipment data could not be refreshed. Refresh and review the shipment.',
          });
        } else if (latestShipments.find((entry) => entry.id === shipment.id)?.reconciliationRequired === true) {
          setReconciliationFeedback({
            shipmentId: shipment.id,
            kind: 'error',
            message: 'Resolution was recorded, but a later carrier correction requires review again. Review the refreshed shipment.',
          });
        }
      } catch {
        setReconciliationFeedback({
          shipmentId: shipment.id,
          kind: 'success',
          message: 'The server confirmed resolution, but shipment data could not be refreshed. Refresh and review the shipment.',
        });
      }
    } finally {
      setReconciliationSubmitting(false);
    }
  }

  const selectedOrder = eligibleOrders.find((order) => order.orderId === selectedOrderId);
  const manualOrder = eligibleOrders.find((order) => order.orderId === manualOrderId);
  const manualSupplierId = manualOrder?.items.find((item) => manualItemIds.includes(item.itemId))?.supplierId;
  const selectedSupplier = selectedOrder?.items.find((item) => selectedItemIds.includes(item.itemId))?.supplierId;
  const reconciliationDialogShipment = shipments.find((shipment) => shipment.id === reconciliationDialogId && shipment.reconciliationRequired === true);
  return <main className="mx-auto max-w-5xl space-y-8 p-6">
    <header className="flex flex-wrap items-end justify-between gap-3"><div><h1 className="text-2xl font-semibold">Shipments</h1><p className="mt-1 text-sm text-zinc-600">Manage manual shipping records and internal provider drafts. Manual updates do not book shipments or verify carrier delivery.</p></div><button type="button" onClick={() => void refresh().catch(() => setMessage('Could not refresh shipment data.'))} className="rounded border px-3 py-2 text-sm">Refresh shipments</button></header>
    <section className="rounded-xl border bg-white p-5">
      <h2 className="font-semibold">Create a supplier shipment draft</h2>
      <p className="my-2 text-sm text-zinc-600">Only captured, packed items are listed. Choose items from one supplier; every unit becomes its own parcel. Items without a valid package snapshot cannot be drafted.</p>
      <div className="flex flex-wrap gap-3">
        <select aria-label="Eligible order" value={selectedOrderId} onChange={(event) => { setSelectedOrderId(event.target.value); setSelectedItemIds([]); }} className="rounded border px-3 py-2"><option value="">Select eligible order</option>{eligibleOrders.map((order) => <option key={order.orderId} value={order.orderId}>{order.orderNumber}</option>)}</select>
        <button type="button" disabled={busy || !selectedOrderId || !selectedItemIds.length} onClick={() => void createDraft()} className="rounded bg-zinc-900 px-4 py-2 text-white disabled:opacity-50">Create draft</button>
      </div>
      {selectedOrder?.items.map((item) => <label key={item.itemId} className="mt-2 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={selectedItemIds.includes(item.itemId)} disabled={!item.packageReady || Boolean(selectedSupplier && selectedSupplier !== item.supplierId)} onChange={(event) => setSelectedItemIds((current) => event.target.checked ? [...current, item.itemId] : current.filter((id) => id !== item.itemId))} />
        {item.title} × {item.quantity} <span className="text-zinc-500">({item.supplierId})</span>{!item.packageReady && <span className="text-amber-700">Package snapshot missing</span>}
      </label>)}
      {message && <p role="status" className="mt-3 text-sm">{message}</p>}
    </section>
    <section className="rounded-xl border border-sky-200 bg-sky-50/50 p-5">
      <h2 className="font-semibold">Record a manually arranged shipment</h2>
      <p className="my-2 text-sm text-zinc-700">For carrier bookings arranged outside Shiprocket. Only captured, active orders and packed items are available. Items from different suppliers require separate records. This does not book a shipment or verify delivery.</p>
      <div className="flex flex-wrap gap-3">
        <select aria-label="Order for manual shipping" value={manualOrderId} onChange={(event) => { setManualOrderId(event.target.value); setManualItemIds([]); }} className="rounded border px-3 py-2"><option value="">Select eligible order</option>{eligibleOrders.map((order) => <option key={order.orderId} value={order.orderId}>{order.orderNumber}</option>)}</select>
        <button type="button" disabled={busy || !manualOrderId || !manualItemIds.length} onClick={() => void createManualShipment()} className="rounded bg-zinc-900 px-4 py-2 text-white disabled:opacity-50">Create manual record</button>
      </div>
      {manualOrder?.items.map((item) => <label key={item.itemId} className="mt-2 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={manualItemIds.includes(item.itemId)} disabled={Boolean(manualSupplierId && manualSupplierId !== item.supplierId)} onChange={(event) => setManualItemIds((current) => event.target.checked ? [...current, item.itemId] : current.filter((id) => id !== item.itemId))} />
        {item.title} × {item.quantity} <span className="text-zinc-500">({item.supplierId})</span>
      </label>)}
      {message && <p role="status" className="mt-3 text-sm">{message}</p>}
    </section>
    <section className="rounded-xl border bg-white p-5">
      <h2 className="font-semibold">Verify an existing pickup location</h2><p className="my-2 text-sm text-zinc-600">Use the location ID already registered in Shiprocket. This does not add a provider location.</p>
      <form onSubmit={verifyMapping} className="flex flex-wrap gap-3">
        <select aria-label="Supplier" required value={supplierId} onChange={(event) => setSupplierId(event.target.value)} className="rounded border px-3 py-2"><option value="">Select supplier</option>{suppliers.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.storeName}</option>)}</select>
        <input aria-label="Existing Shiprocket pickup location ID" required value={pickupLocationId} onChange={(event) => setPickupLocationId(event.target.value)} placeholder="Existing pickup location ID" className="min-w-64 rounded border px-3 py-2" />
        <button disabled={busy} className="rounded bg-zinc-900 px-4 py-2 text-white disabled:opacity-50">{busy ? 'Verifying…' : 'Verify mapping'}</button>
      </form>
      <ul className="mt-4 space-y-1 text-sm">{mappings.map((mapping) => <li key={mapping.id}>{mapping.supplierId}: {mapping.pickupLocationName} ({mapping.status})</li>)}</ul>
    </section>
    <section className="rounded-xl border bg-white p-5">
      <h2 className="font-semibold">Supplier shipments, parcels and tracking</h2>
      {shipments.length ? <ul className="mt-3 divide-y">{shipments.map((shipment) => <li key={shipment.id} className="py-4 text-sm">
        <div>Order {shipment.orderNumber} · {shipment.itemIds.length} item line(s) · {shipment.parcels.length} parcel(s) · {shipment.pickupLocationName || 'Pickup mapping missing'} · {shipment.status}{shipment.awbNumber ? ` · Master AWB ${shipment.awbNumber}` : ''}</div>
        {shipment.manualOperations && <p className="mt-1 text-xs text-sky-800">Manual shipping record · status entered by Casaio; no Shiprocket booking or delivery confirmation is implied.</p>}
        {message && <p role="status" className="mt-2 text-sm">{message}</p>}
        {shipment.manualOperations && <ManualShipmentForm key={`${shipment.id}-${shipment.updatedAt}`} shipment={shipment} busy={busy} onSave={(target, values) => void saveManualShipment(target, values)} />}
        {reconciliationFeedback?.shipmentId === shipment.id && <ReconciliationFeedback kind={reconciliationFeedback.kind}>{reconciliationFeedback.message}</ReconciliationFeedback>}
        <ShipmentReconciliationWarning shipment={shipment} disabled={busy || reconciliationSubmitting} onResolve={() => {
          setReconciliationDialogId(shipment.id);
          setReconciliationReason('');
          setReconciliationFeedback(null);
        }} />
        {!shipment.manualOperations && <p className={shipment.readiness?.physicalRequirementsReady ? 'mt-1 text-emerald-700' : 'mt-1 text-amber-800'}>{shipment.readiness?.readyForShipment ? 'Ready for provider booking' : shipment.readiness?.physicalRequirementsReady ? 'Physical parcels measured; commercial or provider confirmation pending' : 'Not ready for provider booking'}</p>}
        {shipment.providerCapabilityStatus === 'mps_not_verified' && <p className="mt-1 font-medium text-amber-800">MPS booking blocked: confirm Shiprocket MPS training/account activation and documented API support. No fallback shipment will be created.</p>}
        {!shipment.manualOperations && shipment.readiness?.issues.map((issue, index) => <p key={`${issue.code}-${issue.itemId || index}`} className="ml-3 text-xs text-zinc-600">• {issue.message}{issue.itemId ? ` (item ${issue.itemId})` : ''}</p>)}
        <div className="mt-3 space-y-3">{shipment.parcels.map((parcel) => <article key={parcel.id} className="rounded border p-3">
          <p className="font-medium">Parcel {parcel.id} · item {parcel.orderItemId}, unit {parcel.unitIndex + 1} · {parcel.status}{parcel.legacy ? ' · legacy read-only' : ''}</p>
          {parcel.packageSnapshot?.source === 'product_package_details' && <p className="mt-1 text-xs text-zinc-600">Product package: {parcel.packageSnapshot.packageDimensions.lengthCm}×{parcel.packageSnapshot.packageDimensions.widthCm}×{parcel.packageSnapshot.packageDimensions.heightCm} cm; {parcel.packageSnapshot.packageDimensions.weightKg} kg{parcel.packageSnapshot.packageDetailsUpdatedAt ? ` · details saved ${parcel.packageSnapshot.packageDetailsUpdatedAt}` : ''}.</p>}
          {parcel.packageSnapshot && parcel.packageSnapshot.source !== 'product_package_details' && <p className="mt-1 text-xs text-zinc-600">Original profile: {parcel.packageSnapshot.profileName} v{parcel.packageSnapshot.profileVersion}; {parcel.packageSnapshot.profileDimensionsCm.length}×{parcel.packageSnapshot.profileDimensionsCm.width}×{parcel.packageSnapshot.profileDimensionsCm.height} cm; contents {parcel.packageSnapshot.contentsWeightKg} kg + tare {parcel.packageSnapshot.tareWeightKg} kg = estimated {parcel.packageSnapshot.estimatedGrossWeightKg} kg.</p>}
          {parcel.measuredPackage && <p className="mt-1 text-xs">Measured: {parcel.measuredPackage.lengthCm}×{parcel.measuredPackage.widthCm}×{parcel.measuredPackage.heightCm} cm, {parcel.measuredPackage.weightKg} kg including packaging · {parcel.measuredPackage.measuredAt} by {parcel.measuredPackage.measuredBy}</p>}
          {shipment.status === 'draft' && !parcel.legacy && <ParcelMeasurementForm parcel={parcel} busy={busy} onSave={saveMeasurement} />}
        </article>)}</div>
        <button type="button" onClick={() => void loadHistory(shipment.id)} className="mt-3 text-orange-700 underline">View shipment and measurement history</button>
      </li>)}</ul> : <p className="mt-2 text-sm text-zinc-500">No shipment drafts have been created.</p>}
      {eventShipmentId && <div className="mt-4 border-t pt-3"><h3 className="font-medium">Shipment event and measurement history</h3>{history.map((entry) => <div key={entry.id} className="mt-2 text-xs">
        <p>{entry.timestamp} · {entry.action}{entry.actorId ? ` · admin ${entry.actorId}` : ''}{entry.parcelId ? ` · parcel ${entry.parcelId}` : ''}{entry.measuredPackage ? ` · ${entry.measuredPackage.weightKg} kg measured` : ''}{entry.previousMeasurement ? ` · previous ${entry.previousMeasurement.weightKg} kg` : ''}</p>
        {entry.action?.startsWith('manual_shipment_') && <div className="ml-3 text-zinc-600">
          {entry.newState && <p>Recorded {entry.newState.status || 'status'} · {entry.newState.courierName || 'carrier not recorded'} · {entry.newState.awbNumber || 'tracking not recorded'}{entry.newState.dispatchAt ? ` · dispatch ${entry.newState.dispatchAt}` : ''}</p>}
          {entry.manualInternalNote && <p>Internal note: {entry.manualInternalNote}</p>}
          {entry.newState?.manualInternalNote && <p>Internal note: {entry.newState.manualInternalNote}</p>}
        </div>}
        {entry.action === 'reconciliation_cleared' && <div className="ml-3 text-zinc-600">
          <p>Reconciliation resolved at {entry.timestamp || 'unknown time'} by admin {entry.actorId || 'unknown'}.</p>
          {entry.reason && <p>Resolution reason: {entry.reason}</p>}
          {entry.previousState?.status && <p>Previous shipment status: {entry.previousState.status}</p>}
          {entry.previousState?.latestProviderEventAt && <p>Previous carrier event: {entry.previousState.latestProviderEventAt}</p>}
        </div>}
      </div>)}{events.map((entry) => <p key={entry.id} className="mt-2 text-xs">{entry.receivedAt} · {entry.shipmentStatus}{entry.shipmentStatusId ? ` (${entry.shipmentStatusId})` : ''} · {entry.appliedToShipment ? 'applied' : `not applied${entry.ignoredReason ? `: ${entry.ignoredReason}` : ''}`}</p>)}</div>}
    </section>
    {reconciliationDialogShipment && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <section role="dialog" aria-modal="true" aria-labelledby="reconciliation-dialog-title" className="w-full max-w-lg rounded-xl bg-white p-6 shadow-xl">
        <h2 id="reconciliation-dialog-title" className="text-lg font-semibold">Resolve shipment reconciliation</h2>
        <p className="mt-2 text-sm text-zinc-600">Confirm that you reviewed the latest carrier correction. This action records your identity, reason, and the previous shipment state.</p>
        <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 rounded-lg bg-zinc-50 p-3 text-sm">
          <dt className="font-medium">Current status</dt><dd>{reconciliationDialogShipment.status}</dd>
          <dt className="font-medium">Master AWB</dt><dd>{reconciliationDialogShipment.awbNumber || 'Not available'}</dd>
          <dt className="font-medium">Courier</dt><dd>{reconciliationDialogShipment.courierName || 'Not available'}</dd>
          <dt className="font-medium">Latest carrier event</dt><dd>{reconciliationDialogShipment.latestProviderEventAt || 'Not available'}</dd>
          <dt className="font-medium">Carrier status ID</dt><dd>{reconciliationDialogShipment.latestProviderStatusId ?? 'Not available'}</dd>
          <dt className="font-medium">Delivered at</dt><dd>{reconciliationDialogShipment.carrierConfirmedDeliveredAt || 'Not available'}</dd>
        </dl>
        <label htmlFor="reconciliation-reason" className="mt-4 block text-sm font-medium">Resolution reason (required)</label>
        <textarea id="reconciliation-reason" required minLength={10} maxLength={1000} rows={4} value={reconciliationReason} onChange={(event) => setReconciliationReason(event.target.value)} className="mt-1 w-full rounded border p-2" placeholder="Explain what was reviewed and why reconciliation can be cleared." />
        {reconciliationFeedback?.shipmentId === reconciliationDialogShipment.id && reconciliationFeedback.kind === 'error' && <ReconciliationFeedback kind="error">{reconciliationFeedback.message}</ReconciliationFeedback>}
        <div className="mt-4 flex justify-end gap-3">
          <button type="button" disabled={reconciliationSubmitting} onClick={() => setReconciliationDialogId('')} className="rounded border px-4 py-2 disabled:opacity-50">Cancel</button>
          <button type="button" disabled={reconciliationSubmitting || reconciliationReason.trim().length < 10 || reconciliationReason.trim().length > 1000} onClick={() => void resolveReconciliation(reconciliationDialogShipment)} className="rounded bg-zinc-900 px-4 py-2 text-white disabled:opacity-50">{reconciliationSubmitting ? 'Resolving…' : 'Confirm resolution'}</button>
        </div>
      </section>
    </div>}
  </main>;
}
