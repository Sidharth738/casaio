import type { ReactNode } from 'react';

export interface ReconciliationShipmentSummary {
  id: string;
  orderNumber: string;
  status: string;
  reconciliationRequired?: boolean;
  awbNumber?: string;
  courierName?: string;
}

export type ShipmentReconciliationResult =
  | { kind: 'busy' }
  | { kind: 'invalid_reason' }
  | { kind: 'stale'; message: string }
  | { kind: 'failed'; message: string }
  | { kind: 'resolved' };

type FetchResponse = Pick<Response, 'ok' | 'status' | 'json'>;
type FetchLike = (input: string, init: RequestInit) => Promise<FetchResponse>;

export function isShipmentReconciliationRequired(shipment: Pick<ReconciliationShipmentSummary, 'reconciliationRequired'>) {
  return shipment.reconciliationRequired === true;
}

export function ShipmentReconciliationWarning({
  shipment,
  disabled,
  onResolve,
}: {
  shipment: ReconciliationShipmentSummary;
  disabled: boolean;
  onResolve: () => void;
}) {
  if (!isShipmentReconciliationRequired(shipment)) return null;
  return (
    <section role="alert" aria-label="Shipment reconciliation required" className="mt-3 rounded-lg border-2 border-amber-400 bg-amber-50 p-4 text-amber-950">
      <h3 className="font-semibold">Carrier tracking requires reconciliation</h3>
      <p className="mt-1 text-sm">Review the carrier correction before resolving this shipment.</p>
      <p className="mt-1 text-xs">
        Current status: {shipment.status}
        {shipment.awbNumber ? ` · AWB ${shipment.awbNumber}` : ''}
        {shipment.courierName ? ` · ${shipment.courierName}` : ''}
      </p>
      <button type="button" onClick={onResolve} disabled={disabled} className="mt-3 rounded bg-amber-950 px-3 py-2 text-sm font-semibold text-white hover:bg-amber-900 disabled:cursor-not-allowed disabled:opacity-50">
        Resolve Reconciliation
      </button>
    </section>
  );
}

export function createShipmentReconciliationSubmitter(fetcher: FetchLike = fetch) {
  let inFlight = false;
  return async ({
    shipmentId,
    expectedUpdatedAt,
    reason,
  }: {
    shipmentId: string;
    expectedUpdatedAt: string;
    reason: string;
  }): Promise<ShipmentReconciliationResult> => {
    if (inFlight) return { kind: 'busy' };
    const trimmedReason = reason.trim();
    if (trimmedReason.length < 10 || trimmedReason.length > 1000 || !expectedUpdatedAt) {
      return { kind: 'invalid_reason' };
    }

    inFlight = true;
    try {
      const response = await fetcher(`/api/admin/shipments/${encodeURIComponent(shipmentId)}/reconcile`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: trimmedReason, expectedUpdatedAt }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: unknown; reconciliationRequired?: unknown };
      if (response.status === 409) {
        return {
          kind: 'stale',
          message: typeof payload.error === 'string'
            ? payload.error
            : 'Shipment changed. Review the latest carrier state before resolving again.',
        };
      }
      if (!response.ok) {
        return {
          kind: 'failed',
          message: typeof payload.error === 'string' ? payload.error : 'Could not resolve shipment reconciliation.',
        };
      }
      if (payload.reconciliationRequired !== false) {
        return { kind: 'failed', message: 'The server did not confirm that reconciliation was resolved.' };
      }
      return { kind: 'resolved' };
    } catch {
      return { kind: 'failed', message: 'Could not reach the server to resolve shipment reconciliation.' };
    } finally {
      inFlight = false;
    }
  };
}

export function ReconciliationFeedback({
  kind,
  children,
}: {
  kind: 'success' | 'error';
  children: ReactNode;
}) {
  return (
    <p role={kind === 'error' ? 'alert' : 'status'} className={`mt-3 rounded-lg border p-3 text-sm ${kind === 'success' ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-rose-200 bg-rose-50 text-rose-900'}`}>
      {children}
    </p>
  );
}
