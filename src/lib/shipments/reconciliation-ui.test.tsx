import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createShipmentReconciliationSubmitter,
  isShipmentReconciliationRequired,
  ShipmentReconciliationWarning,
} from './reconciliation-ui';

const shipment = {
  id: 'shipment-1',
  orderNumber: 'CS-1',
  status: 'return_to_origin',
  reconciliationRequired: true,
  awbNumber: 'MASTER123',
  courierName: 'Carrier',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

function response(status: number, payload: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

test('reconciliation warning is visible only while the server projection requires review', () => {
  assert.equal(isShipmentReconciliationRequired(shipment), true);
  const warning = renderToStaticMarkup(
    <ShipmentReconciliationWarning shipment={shipment} disabled={false} onResolve={() => undefined} />,
  );
  assert.match(warning, /role="alert"/);
  assert.match(warning, /Carrier tracking requires reconciliation/);
  assert.match(warning, /return_to_origin/);
  assert.match(warning, /MASTER123/);
  assert.match(warning, /Resolve Reconciliation/);
  assert.equal(isShipmentReconciliationRequired({ reconciliationRequired: false }), false);
  assert.equal(renderToStaticMarkup(
    <ShipmentReconciliationWarning shipment={{ ...shipment, reconciliationRequired: false }} disabled={false} onResolve={() => undefined} />,
  ), '');
});

test('a resolution reason is mandatory before a request can be sent', async () => {
  let calls = 0;
  const submit = createShipmentReconciliationSubmitter(async () => {
    calls += 1;
    return response(200, { reconciliationRequired: false });
  });
  assert.deepEqual(await submit({ shipmentId: shipment.id, expectedUpdatedAt: shipment.updatedAt, reason: '   ' }), { kind: 'invalid_reason' });
  assert.deepEqual(await submit({ shipmentId: shipment.id, expectedUpdatedAt: shipment.updatedAt, reason: 'short' }), { kind: 'invalid_reason' });
  assert.equal(calls, 0);
});

test('successful resolution submits the reason and current shipment version and requires server confirmation', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;
  const submit = createShipmentReconciliationSubmitter(async (url, init) => {
    requestUrl = url;
    requestInit = init;
    return response(200, { reconciliationRequired: false });
  });
  assert.deepEqual(await submit({
    shipmentId: shipment.id,
    expectedUpdatedAt: shipment.updatedAt,
    reason: '  Carrier correction reviewed.  ',
  }), { kind: 'resolved' });
  assert.equal(requestUrl, '/api/admin/shipments/shipment-1/reconcile');
  assert.equal(requestInit?.method, 'POST');
  assert.equal(requestInit?.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(String(requestInit?.body)), {
    reason: 'Carrier correction reviewed.',
    expectedUpdatedAt: shipment.updatedAt,
  });
});

test('failed and unauthorized server responses remain visible failures', async () => {
  const failed = createShipmentReconciliationSubmitter(async () => response(500, { error: 'Could not record action' }));
  assert.deepEqual(await failed({ shipmentId: shipment.id, expectedUpdatedAt: shipment.updatedAt, reason: 'Reviewed the carrier correction.' }), {
    kind: 'failed',
    message: 'Could not record action',
  });
  const unauthorized = createShipmentReconciliationSubmitter(async () => response(403, { error: 'Admin access required' }));
  assert.deepEqual(await unauthorized({ shipmentId: shipment.id, expectedUpdatedAt: shipment.updatedAt, reason: 'Reviewed the carrier correction.' }), {
    kind: 'failed',
    message: 'Admin access required',
  });
});

test('stale shipment versions require a fresh review rather than retrying automatically', async () => {
  const submit = createShipmentReconciliationSubmitter(async () => response(409, { error: 'Shipment changed after it was loaded' }));
  assert.deepEqual(await submit({ shipmentId: shipment.id, expectedUpdatedAt: shipment.updatedAt, reason: 'Reviewed the carrier correction.' }), {
    kind: 'stale',
    message: 'Shipment changed after it was loaded',
  });
});

test('double submission is blocked while the first server request is pending', async () => {
  let release: ((value: ReturnType<typeof response>) => void) | undefined;
  let calls = 0;
  const submit = createShipmentReconciliationSubmitter(() => {
    calls += 1;
    return new Promise((resolve) => { release = resolve; });
  });
  const first = submit({ shipmentId: shipment.id, expectedUpdatedAt: shipment.updatedAt, reason: 'Reviewed the carrier correction.' });
  assert.deepEqual(await submit({ shipmentId: shipment.id, expectedUpdatedAt: shipment.updatedAt, reason: 'Reviewed the carrier correction.' }), { kind: 'busy' });
  assert.equal(calls, 1);
  release?.(response(200, { reconciliationRequired: false }));
  assert.deepEqual(await first, { kind: 'resolved' });
});
