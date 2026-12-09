import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidShiprocketWebhookKey } from './webhook-auth';

test('webhook key requires configured exact x-api-key value', () => {
  assert.equal(isValidShiprocketWebhookKey('configured-token', 'configured-token'), true);
  assert.equal(isValidShiprocketWebhookKey('wrong-token', 'configured-token'), false);
  assert.equal(isValidShiprocketWebhookKey(null, 'configured-token'), false);
  assert.equal(isValidShiprocketWebhookKey('configured-token', undefined), false);
  assert.equal(isValidShiprocketWebhookKey('', 'configured-token'), false);
  assert.equal(isValidShiprocketWebhookKey('configured-token-with-a-different-length', 'configured-token'), false);
});
