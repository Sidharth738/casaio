import test from 'node:test';
import assert from 'node:assert/strict';
import { selectCheapestPrepaidCourier } from '@/lib/shipping/rate-selection';

const response = (rows, status = 200) => ({ status, data: { available_courier_companies: rows } });

test('selects the cheapest eligible prepaid serviceability result deterministically', () => {
  const selected = selectCheapestPrepaidCourier(response([
    { courier_company_id: 9, courier_name: 'More expensive', blocked: 0, freight_charge: 75.5 },
    { courier_company_id: 4, courier_name: 'Cheapest', blocked: 0, freight_charge: 51.25 },
    { courier_company_id: 2, courier_name: 'Blocked', blocked: 1, freight_charge: 1 },
  ]));
  assert.equal(selected.ok, true);
  assert.deepEqual(selected.courier, { courierId: 4, courierName: 'Cheapest', amountINR: 51.25 });
});

test('no serviceable or valid courier response fails closed', () => {
  assert.deepEqual(selectCheapestPrepaidCourier(response([])), { ok: false, reason: 'no_serviceable_courier' });
  assert.equal(selectCheapestPrepaidCourier(response([{ courier_company_id: 1, courier_name: 'Blocked', blocked: 1, freight_charge: 5 }])).ok, false);
  assert.equal(selectCheapestPrepaidCourier(response([{ courier_company_id: 1, courier_name: 'Bad rate', blocked: 0, freight_charge: 0 }])).ok, false);
  assert.equal(selectCheapestPrepaidCourier(response([], 500)).ok, false);
  assert.equal(selectCheapestPrepaidCourier({ status: 200, data: {} }).ok, false);
});
