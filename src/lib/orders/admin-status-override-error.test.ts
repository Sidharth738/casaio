import test from 'node:test';
import assert from 'node:assert/strict';
import { getAdminStatusOverrideErrorMessage } from './admin-status-override-error';

test('admin order UI uses a generic message for server errors even if the response contains details', () => {
  assert.equal(
    getAdminStatusOverrideErrorMessage(500, 'Firestore private-key=secret'),
    'Unable to update order status. Please try again.',
  );
});

test('admin order UI preserves intentional client-safe 4xx messages', () => {
  assert.equal(
    getAdminStatusOverrideErrorMessage(409, 'Cancellation must use its authoritative workflow.'),
    'Cancellation must use its authoritative workflow.',
  );
});

test('admin order UI falls back safely when an error body has no message', () => {
  assert.equal(getAdminStatusOverrideErrorMessage(400), 'Failed to override order status.');
});
