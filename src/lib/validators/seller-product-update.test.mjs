import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SellerProductUpdateSchema, UpdateProductSchema } from './product.ts';

test('accepts the fields used by seller product editing and inventory updates', () => {
  const result = SellerProductUpdateSchema.safeParse({
    title: 'Updated artisan vase',
    slug: 'updated-artisan-vase',
    description: 'A hand-finished vase with a durable glaze.',
    shortDescription: 'Hand-finished ceramic',
    price: 125,
    compareAtPrice: 150,
    costPerItem: 65,
    sku: 'VASE-01',
    stock: 7,
    lowStockThreshold: 2,
    categoryId: 'ceramics',
    categorySlug: 'ceramics',
    tags: ['ceramic', 'handmade'],
    images: [{ url: 'https://example.test/vase.jpg', path: 'products/vase.jpg', isPrimary: true }],
    status: 'active',
    packagingProfileId: 'small',
    productWeightKg: 0.4,
    packageDimensions: { weightKg: 0.7, lengthCm: 24, widthCm: 14, heightCm: 8 },
  });

  assert.equal(result.success, true);
});

for (const field of [
  'id',
  'sellerId',
  'sellerStoreName',
  'ratings',
  'rating',
  'reviewCount',
  'salesCount',
  'isFeatured',
  'createdAt',
  'updatedAt',
  'barcode',
  'hasVariants',
  'variants',
  'approvalStatus',
]) {
  test(`rejects seller changes to protected or unsupported field ${field}`, () => {
    assert.equal(SellerProductUpdateSchema.safeParse({ [field]: 'unauthorized' }).success, false);
  });
}

test('rejects product statuses outside the defined product status enum', () => {
  assert.equal(SellerProductUpdateSchema.safeParse({ status: 'approved' }).success, false);
});

test('seller package dimensions are accepted only with valid positive bounded cm/kg values', () => {
  assert.equal(SellerProductUpdateSchema.safeParse({ packagingProfileId: 'small', productWeightKg: 0.4 }).success, true);
  assert.equal(SellerProductUpdateSchema.safeParse({ packagingProfileId: 'small', productWeightKg: -1 }).success, false);
  assert.equal(SellerProductUpdateSchema.safeParse({ packagingProfileId: 'unknown', productWeightKg: 0.4 }).success, false);
  assert.equal(SellerProductUpdateSchema.safeParse({ packageDimensions: { weightKg: 0.6, lengthCm: 20.5, widthCm: 12, heightCm: 8 } }).success, true);
  for (const packageDimensions of [
    { weightKg: 0, lengthCm: 20, widthCm: 12, heightCm: 8 },
    { weightKg: 0.6, lengthCm: -1, widthCm: 12, heightCm: 8 },
    { weightKg: 0.6, lengthCm: 20, widthCm: 12, heightCm: 301 },
    { weightKg: 101, lengthCm: 20, widthCm: 12, heightCm: 8 },
  ]) assert.equal(SellerProductUpdateSchema.safeParse({ packageDimensions }).success, false);
  assert.equal(SellerProductUpdateSchema.safeParse({ packagingProfileId: 'small' }).success, false);
  assert.equal(SellerProductUpdateSchema.safeParse({ packagingProfileId: null, productWeightKg: null }).success, true);
});

test('admin product correction schema accepts bounded product package dimensions and legacy profile assignments', () => {
  assert.equal(UpdateProductSchema.safeParse({ packagingProfileId: 'medium', productWeightKg: 1.2 }).success, true);
  assert.equal(UpdateProductSchema.safeParse({ packageDimensions: { weightKg: 1.2, lengthCm: 24, widthCm: 12, heightCm: 9 } }).success, true);
  assert.equal(UpdateProductSchema.safeParse({ packageDimensions: { weightKg: 0, lengthCm: 24, widthCm: 12, heightCm: 9 } }).success, false);
});
