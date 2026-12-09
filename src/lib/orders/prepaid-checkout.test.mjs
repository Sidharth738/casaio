import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const checkoutSurfaces = [
  'src/app/(shop)/checkout/page.tsx',
  'src/app/(shop)/cart/page.tsx',
  'src/components/layout/Footer.tsx',
];

test('customer checkout surfaces offer Razorpay online payment only', async () => {
  const sources = await Promise.all(checkoutSurfaces.map((path) => readFile(path, 'utf8')));
  const combined = sources.join('\n');
  assert.doesNotMatch(combined, /Cash on Delivery|\bCOD\b|paymentMethod\s*===\s*['"]cod['"]/i);
  assert.match(sources[0], /Online Payment \(Razorpay\)/);
  assert.match(sources[1], /processed through Razorpay/);
  assert.match(sources[2], /Pay online through Razorpay/);
});

