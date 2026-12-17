import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAdminOrderStatusOverride } from './admin-status-override.ts';

test('generic admin updates allow safe nonterminal corrections', () => {
  assert.deepEqual(validateAdminOrderStatusOverride('pending', 'confirmed', [{ fulfillmentStatus: 'pending' }]), { allowed: true });
  assert.deepEqual(validateAdminOrderStatusOverride('confirmed', 'processing', [{ fulfillmentStatus: 'processing' }]), { allowed: true });
});

test('generic admin updates cannot cancel, deliver, or mutate a terminal order', () => {
  assert.deepEqual(validateAdminOrderStatusOverride('confirmed', 'cancelled', []), { allowed: false, reason: 'workflow_controlled' });
  assert.deepEqual(validateAdminOrderStatusOverride('confirmed', 'delivered', []), { allowed: false, reason: 'workflow_controlled' });
  assert.deepEqual(validateAdminOrderStatusOverride('delivered', 'processing', []), { allowed: false, reason: 'terminal_order' });
  assert.deepEqual(validateAdminOrderStatusOverride('cancelled', 'confirmed', []), { allowed: false, reason: 'terminal_order' });
});

test('shipment-related order corrections require all active supplier items to have reached that state', () => {
  assert.deepEqual(validateAdminOrderStatusOverride('processing', 'shipped', [
    { fulfillmentStatus: 'dispatched' }, { fulfillmentStatus: 'delivered' },
  ]), { allowed: true });
  assert.deepEqual(validateAdminOrderStatusOverride('processing', 'shipped', [
    { fulfillmentStatus: 'dispatched' }, { fulfillmentStatus: 'processing' },
  ]), { allowed: false, reason: 'invalid_fulfillment' });
  assert.deepEqual(validateAdminOrderStatusOverride('shipped', 'out_for_delivery', [
    { fulfillmentStatus: 'out_for_delivery' }, { fulfillmentStatus: 'delivered' },
  ]), { allowed: true });
  assert.deepEqual(validateAdminOrderStatusOverride('shipped', 'out_for_delivery', [
    { fulfillmentStatus: 'out_for_delivery' }, { fulfillmentStatus: 'dispatched' },
  ]), { allowed: false, reason: 'invalid_fulfillment' });
});

test('generic corrections cannot move a partially fulfilled multi-supplier order backwards', () => {
  assert.deepEqual(validateAdminOrderStatusOverride('processing', 'pending', [
    { fulfillmentStatus: 'processing' }, { fulfillmentStatus: 'assigned' },
  ]), { allowed: false, reason: 'invalid_fulfillment' });
  assert.deepEqual(validateAdminOrderStatusOverride('shipped', 'confirmed', [
    { fulfillmentStatus: 'dispatched' }, { fulfillmentStatus: 'processing' },
  ]), { allowed: false, reason: 'invalid_fulfillment' });
});
