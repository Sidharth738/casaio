import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Module from 'node:module';

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'server-only') return undefined;
  return originalLoad.call(this, request, ...args);
};
const [{ LEGACY_RETURN_SUPPORT_MESSAGE, getReturnStatusPresentation, RETURN_REASON_OPTIONS, validateReturnForm }, { ReturnRequestForm }] = await Promise.all([
  import('@/lib/returns/customer-view'),
  import('@/components/returns/ReturnRequestForm'),
]);
Module._load = originalLoad;

test('validates unit selections, reasons, other explanation length, and description bounds', () => {
  assert.deepEqual(RETURN_REASON_OPTIONS.map((option) => option.value), ['damaged', 'defective', 'wrong_item', 'other']);
  const base = { reasonCode: 'damaged', description: '', unitIndexes: [0], quantity: 2 };
  assert.equal(validateReturnForm(base), null);
  assert.match(validateReturnForm({ ...base, unitIndexes: [] }), /Select at least one/);
  assert.match(validateReturnForm({ ...base, unitIndexes: [2] }), /invalid/);
  assert.match(validateReturnForm({ ...base, reasonCode: 'other' }), /at least 10/);
  assert.equal(validateReturnForm({ ...base, reasonCode: 'other', description: 'Item was incorrect' }), null);
  assert.match(validateReturnForm({ ...base, reasonCode: 'bogus' }), /Choose a return reason/);
  assert.match(validateReturnForm({ ...base, unitIndexes: Array.from({ length: 21 }, (_, i) => i) }), /up to 20/);
});

test('evidence review has plain-language messaging and approval does not promise a refund', () => {
  assert.equal(getReturnStatusPresentation('evidence_review').message,
    'Your return request has been received. We are manually verifying the delivery information before confirming eligibility.');
  assert.match(getReturnStatusPresentation('approved').message, /does not mean a refund has been issued/);
});

test('legacy line items receive support guidance without a request form', () => {
  const html = renderToStaticMarkup(React.createElement(ReturnRequestForm, { orderId: 'order-1', title: 'Lamp', quantity: 1 }));
  assert.match(html, new RegExp(LEGACY_RETURN_SUPPORT_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(html, /Request return/);
});

test('request form has labeled controls, semantic groups, focus styles, and narrow-screen layout classes', () => {
  const html = renderToStaticMarkup(React.createElement(ReturnRequestForm, { orderId: 'order-1', itemId: 'item_000001', title: 'Lamp', quantity: 2 }));
  const source = readFileSync(resolve(process.cwd(), 'src/components/returns/ReturnRequestForm.tsx'), 'utf8');
  assert.match(html, /aria-label="Return request for Lamp"/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /focus-visible:outline/);
  assert.match(html, /sm:p-4/);
  assert.match(source, /<fieldset disabled=/);
  assert.match(source, /<label htmlFor=/);
  assert.match(source, /sm:grid-cols-2/);
  assert.match(html, /Request return/);
});
