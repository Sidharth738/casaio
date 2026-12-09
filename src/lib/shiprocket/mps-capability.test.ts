import test from 'node:test';
import assert from 'node:assert/strict';
import { assertShiprocketMpsBookingAvailable, getShiprocketMpsCapability } from './mps-capability';

test('MPS capability is explicitly unverified and cannot issue a booking payload', () => {
  const capability = getShiprocketMpsCapability();
  assert.equal(capability.status, 'mps_not_verified');
  assert.equal(capability.bookingAllowed, false);
  assert.throws(assertShiprocketMpsBookingAvailable, /training\/activation/);
});
