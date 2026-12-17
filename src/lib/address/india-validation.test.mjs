import test from 'node:test';
import assert from 'node:assert/strict';
import { isIndianPinCode, normalizeIndianMobileNumber } from './india-validation.ts';

test('Indian mobile normalization accepts common local and +91 input formats', () => {
  for (const value of [
    '9876543210',
    '98765 43210',
    '98765-43210',
    '+91 98765 43210',
    '0091 (98765) 43210',
    '91-9876543210',
    '09876543210',
  ]) {
    assert.equal(normalizeIndianMobileNumber(value), '+919876543210', `${value} should normalize`);
  }
});

test('Indian mobile normalization rejects invalid lengths, prefixes, and non-numeric input', () => {
  for (const value of [
    '',
    '987654321',
    '98765432100',
    '5876543210',
    '+44 7700900123',
    '+91 1234567890',
    '98765abc210',
  ]) {
    assert.equal(normalizeIndianMobileNumber(value), null, `${value} should be rejected`);
  }
});

test('Indian PIN validation requires exactly six digits', () => {
  assert.equal(isIndianPinCode('302001'), true);
  assert.equal(isIndianPinCode(' 560001 '), true);
  for (const value of ['12345', '012345', '1234567', '12A456', 'SW1A 1AA', '', null]) {
    assert.equal(isIndianPinCode(value), false, `${String(value)} should be rejected`);
  }
});
