import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

test('checkout acknowledgement starts unchecked, links current policy pages, and is bypassed only for existing payment recovery', async () => {
  const checkout = await readFile(resolve('src/app/(shop)/checkout/page.tsx'), 'utf8');

  assert.match(checkout, /termsAcknowledged, setTermsAcknowledged\] = useState\(false\)/);
  assert.match(checkout, /href="\/terms"/);
  assert.match(checkout, /href="\/shipping-policy"/);
  assert.match(checkout, /href="\/returns-refunds"/);
  assert.match(checkout, /if \(!isResumingPayment && !termsAcknowledged\)/);
  assert.match(checkout, /termsAcknowledged,\s+couponCode:/);
});

test('server order creation owns the accepted Terms revision and timestamp', async () => {
  const route = await readFile(resolve('src/app/api/orders/create/route.ts'), 'utf8');

  assert.match(route, /if \(termsAcknowledged !== true\)/);
  assert.match(route, /termsVersion: CURRENT_POLICY_VERSIONS\.terms/);
  assert.match(route, /acceptedAt: FieldValue\.serverTimestamp\(\)/);
  assert.doesNotMatch(route, /termsVersion:\s*body\./);
  assert.doesNotMatch(route, /acceptedAt:\s*body\./);
});
