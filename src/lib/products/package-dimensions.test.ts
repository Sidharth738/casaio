import test from 'node:test';
import assert from 'node:assert/strict';
import { ProductPackageDimensionsSchema, ShipmentParcelDimensionsSchema, validateShipmentParcelDimensions } from './package-dimensions';

const valid = { weightKg: 0.4, lengthCm: 12.2, widthCm: 8.5, heightCm: 3 };

test('product package dimensions accept positive kg/cm values', () => {
  assert.equal(ProductPackageDimensionsSchema.safeParse(valid).success, true);
});

test('product package dimensions reject zero, negative, non-finite and unknown-unit fields', () => {
  for (const patch of [
    { weightKg: 0 }, { weightKg: 100.1 }, { lengthCm: -1 }, { lengthCm: 300.1 },
    { widthCm: 0 }, { heightCm: Number.POSITIVE_INFINITY }, { weight: 0.4 },
  ]) assert.equal(ProductPackageDimensionsSchema.safeParse({ ...valid, ...patch }).success, false);
});

test('parcel dimensions meet Shiprocket minimums and cannot weigh less than its item contents', () => {
  const parcel = { ...valid, lengthCm: 12, widthCm: 8, heightCm: 3, includesPackagingMaterial: true as const };
  assert.equal(ShipmentParcelDimensionsSchema.safeParse(parcel).success, true);
  assert.equal(validateShipmentParcelDimensions({ ...parcel, heightCm: 0.5 }, 0.4).valid, false);
  assert.equal(validateShipmentParcelDimensions(parcel, 0.5).valid, false);
  assert.equal(validateShipmentParcelDimensions(parcel, 0.4).valid, true);
});
