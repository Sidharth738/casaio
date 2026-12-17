import { z } from 'zod';

/** Casaio input-safety bounds; these are not carrier serviceability limits. */
export const MIN_PRODUCT_PACKAGE_DIMENSION_CM = 0.5;
export const MAX_PRODUCT_PACKAGE_DIMENSION_CM = 300;
export const MAX_PRODUCT_PACKAGE_WEIGHT_KG = 100;

/** Units are explicit in field names so providers never receive ambiguous measurements. */
export const ProductPackageDimensionsSchema = z.object({
  weightKg: z.number().finite().gt(0).max(MAX_PRODUCT_PACKAGE_WEIGHT_KG),
  lengthCm: z.number().finite().gt(MIN_PRODUCT_PACKAGE_DIMENSION_CM).max(MAX_PRODUCT_PACKAGE_DIMENSION_CM),
  widthCm: z.number().finite().gt(MIN_PRODUCT_PACKAGE_DIMENSION_CM).max(MAX_PRODUCT_PACKAGE_DIMENSION_CM),
  heightCm: z.number().finite().gt(MIN_PRODUCT_PACKAGE_DIMENSION_CM).max(MAX_PRODUCT_PACKAGE_DIMENSION_CM),
}).strict();

export const ShipmentParcelDimensionsSchema = z.object({
  weightKg: z.number().finite().positive(),
  lengthCm: z.number().finite().gt(0.5),
  widthCm: z.number().finite().gt(0.5),
  heightCm: z.number().finite().gt(0.5),
  includesPackagingMaterial: z.literal(true),
}).strict();

export type ProductPackageDimensions = z.infer<typeof ProductPackageDimensionsSchema>;
export type ShipmentParcelDimensions = z.infer<typeof ShipmentParcelDimensionsSchema>;

export function parseProductPackageDimensions(value: unknown): ProductPackageDimensions | null {
  const parsed = ProductPackageDimensionsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function validateShipmentParcelDimensions(value: unknown, minimumContentsWeightKg: number) {
  const parsed = ShipmentParcelDimensionsSchema.safeParse(value);
  if (!parsed.success) return { valid: false as const, reason: 'Enter positive parcel weight and dimensions above 0.5 cm, measured with packaging material.' };
  if (!Number.isFinite(minimumContentsWeightKg) || parsed.data.weightKg < minimumContentsWeightKg) {
    return { valid: false as const, reason: 'Measured parcel weight cannot be below the combined item package weights.' };
  }
  return { valid: true as const, value: parsed.data };
}
