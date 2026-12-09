import test from 'node:test';
import assert from 'node:assert/strict';
import { isShippingQuoteAcknowledgementValid, isShippingQuoteValidForCheckout } from '@/lib/shipping/quote-validation';
import { createShippingQuoteFingerprint } from '@/lib/shipping/quote-integrity';

const quote = {
  id: 'quote-1', userId: 'user-1', status: 'quoted', currency: 'INR', addressId: 'address-1',
  totalShippingAmount: 81.25, expiresAt: '2026-12-05T12:15:00.000Z', destinationPin: '302001',
  cartFingerprint: 'cart-hash', addressFingerprint: 'address-hash',
};
const input = (overrides = {}) => ({
  quote, quoteExists: true, quoteId: 'quote-1', userId: 'user-1', addressId: 'address-1',
  cartFingerprint: 'cart-hash', addressFingerprint: 'address-hash', now: Date.parse('2026-12-05T12:00:00.000Z'),
  ...overrides,
});

test('valid owner-bound current quote passes checkout validation', () => {
  assert.equal(isShippingQuoteValidForCheckout(input()), true);
});

test('missing, wrong-owner, expired, changed-input, invalid-currency, and invalid-amount quotes fail closed', () => {
  assert.equal(isShippingQuoteValidForCheckout(input({ quoteExists: false })), false);
  assert.equal(isShippingQuoteValidForCheckout(input({ userId: 'other-user' })), false);
  assert.equal(isShippingQuoteValidForCheckout(input({ now: Date.parse('2026-12-05T12:15:00.000Z') })), false);
  assert.equal(isShippingQuoteValidForCheckout(input({ cartFingerprint: 'changed' })), false);
  assert.equal(isShippingQuoteValidForCheckout(input({ addressFingerprint: 'changed' })), false);
  assert.equal(isShippingQuoteValidForCheckout(input({ quote: { ...quote, currency: 'USD' } })), false);
  assert.equal(isShippingQuoteValidForCheckout(input({ quote: { ...quote, totalShippingAmount: 0 } })), false);
  assert.equal(isShippingQuoteValidForCheckout(input({ quote: { ...quote, destinationPin: '123' } })), false);
});

function changedQuote() {
  return { ...quote, id: 'quote-ack', createdAt: '2026-12-05T11:55:00.000Z', requiresAcknowledgement: true, supplierGroups: [],
    shippingAcknowledgement: {
      userId: 'user-1', quoteId: 'quote-ack', amountPaise: 8125, currency: 'INR',
      quoteFingerprint: '', acknowledgedAt: '2026-12-05T12:00:00.000Z',
    } };
}

test('changed shipping quote acknowledgement is bound to owner, quote, exact INR amount and expiry', () => {
  const pending = changedQuote();
  pending.shippingAcknowledgement.quoteFingerprint = createShippingQuoteFingerprint(pending);
  assert.equal(isShippingQuoteAcknowledgementValid(pending, 'user-1', Date.parse('2026-12-05T12:01:00.000Z')), true);
  assert.equal(isShippingQuoteAcknowledgementValid({ ...pending, shippingAcknowledgement: { ...pending.shippingAcknowledgement, userId: 'other-user' } }, 'user-1'), false);
  assert.equal(isShippingQuoteAcknowledgementValid({ ...pending, shippingAcknowledgement: { ...pending.shippingAcknowledgement, quoteId: 'other-quote' } }, 'user-1'), false);
  assert.equal(isShippingQuoteAcknowledgementValid({ ...pending, shippingAcknowledgement: { ...pending.shippingAcknowledgement, amountPaise: 8126 } }, 'user-1'), false);
  assert.equal(isShippingQuoteAcknowledgementValid(pending, 'user-2'), false);
  assert.equal(isShippingQuoteAcknowledgementValid(pending, 'user-1', Date.parse(pending.expiresAt)), false);
  assert.equal(isShippingQuoteAcknowledgementValid({ ...pending, shippingAcknowledgement: { ...pending.shippingAcknowledgement, acknowledgedAt: '2026-12-05T11:54:00.000Z' } }, 'user-1'), false);
});
