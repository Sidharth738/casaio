import assert from 'node:assert/strict';
import test from 'node:test';
import { descriptionOrFallback, isSubstantiveDescription } from './seo.ts';

test('uses useful fallback copy instead of short placeholder descriptions', () => {
  const fallback = 'Explore lighting for your home at Casaio and compare available products.';

  assert.equal(isSubstantiveDescription('fewhff'), false);
  assert.equal(descriptionOrFallback('fewhff', fallback), fallback);
  assert.equal(descriptionOrFallback(undefined, fallback), fallback);
});

test('preserves and normalizes substantive descriptions', () => {
  const description = '  Handcrafted ceramic lamps   for warm, ambient lighting.  ';

  assert.equal(isSubstantiveDescription(description), true);
  assert.equal(
    descriptionOrFallback(description, 'Fallback description.'),
    'Handcrafted ceramic lamps for warm, ambient lighting.',
  );
});
