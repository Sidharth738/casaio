import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toPublicProduct } from './public-projection.ts';

test('public product projection omits private seller cost data', () => {
  const packageDimensions = { weightKg: 1, lengthCm: 10, widthCm: 10, heightCm: 10 };
  const result = toPublicProduct({
    id: 'product-one',
    title: 'Public product',
    price: 100,
    costPerItem: 40,
    packageDimensions,
    packagingProfileId: 'small',
    productWeightKg: 0.7,
  });

  assert.equal(result.id, 'product-one');
  assert.equal(result.price, 100);
  assert.equal('costPerItem' in result, false);
  assert.equal('packageDimensions' in result, false);
  assert.equal('packagingProfileId' in result, false);
  assert.equal('productWeightKg' in result, false);
});
