import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { APPROVED_RETURN_WARNING } from '@/lib/returns/admin-view';

test('admin queue has accessible filters, responsive layout, and a paginated navigation control', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/app/(admin)/admin/returns/page.tsx'), 'utf8');
  const layout = readFileSync(resolve(process.cwd(), 'src/app/(admin)/admin/layout.tsx'), 'utf8');
  assert.match(layout, /label: 'Returns', href: '\/admin\/returns'/);
  assert.match(source, /aria-label="Filter return requests"/);
  assert.match(source, /aria-label="Return request counts"/);
  assert.match(source, /<label className=.*Status<select/);
  assert.match(source, /type="date"/);
  assert.match(source, /sm:grid-cols-2/);
  assert.match(source, /aria-label="Return request pages"/);
  assert.match(source, /Loading return requests/);
});

test('admin detail requires current state/version confirmation and preserves refund/evidence boundaries', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/app/(admin)/admin/returns/[returnId]/page.tsx'), 'utf8');
  assert.match(source, /role="dialog" aria-modal="true"/);
  assert.match(source, /Current status:[\s\S]*request\.stateVersion/);
  assert.match(source, /expectedVersion: detail\.returnRequest\.stateVersion/);
  assert.match(source, /response\.status === 409/);
  assert.match(source, /setDialogTarget\(null\)/);
  assert.match(source, /Do not invent a delivery time or change provider evidence/);
  assert.match(source, /APPROVED_RETURN_WARNING/);
  assert.equal(APPROVED_RETURN_WARNING, 'Return approved. This does not mean a refund has been issued.');
  assert.doesNotMatch(source, /razorpay\.com\/v1\/payments/);
});
