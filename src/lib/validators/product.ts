import { z } from 'zod';
import { PACKAGING_PROFILE_IDS } from '@/lib/products/packaging-profiles';
import { ProductPackageDimensionsSchema } from '@/lib/products/package-dimensions';

export const CategorySchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters').max(60),
  slug: z.string().min(2).max(80).regex(/^[a-z0-9-]+$/, 'Slug may only contain lowercase letters, numbers, and hyphens'),
  description: z.string().max(500).optional(),
  imageUrl: z.string().url('Must be a valid URL').optional(),
  parentId: z.string().nullable().optional(),
  isActive: z.boolean().default(true),
  sortOrder: z.number().int().min(0).default(0),
});

export const ProductImageSchema = z.object({
  url: z.string().refine((value) => value.startsWith('/') || /^https?:\/\//.test(value), 'Must be a valid media URL'),
  path: z.string(),
  altText: z.string().max(200).optional(),
  isPrimary: z.boolean(),
});

const SellerProductImageSchema = z.object({
  url: z.string().refine((value) => value.startsWith('/') || /^https?:\/\//.test(value), 'Must be a valid media URL'),
  path: z.string(),
  altText: z.string().max(200).optional(),
  isPrimary: z.boolean(),
});

export const ProductVariantSchema = z.object({
  sku: z.string().min(1).max(100),
  title: z.string().min(1).max(200),
  price: z.number().positive('Price must be greater than 0'),
  compareAtPrice: z.number().positive().optional(),
  stock: z.number().int().min(0),
  attributes: z.record(z.string(), z.string()),
});

export const ProductSchema = z.object({
  sellerId: z.string().min(1),
  sellerStoreName: z.string().min(1).max(100),
  title: z.string().min(3, 'Title must be at least 3 characters').max(200),
  slug: z.string().min(3).max(220).regex(/^[a-z0-9-]+$/, 'Slug may only contain lowercase letters, numbers, and hyphens'),
  description: z.string().min(10, 'Description must be at least 10 characters').max(5000),
  shortDescription: z.string().max(300).optional(),
  price: z.number().positive('Price must be greater than 0'),
  compareAtPrice: z.number().positive().optional(),
  costPerItem: z.number().positive().optional(),
  packagingProfileId: z.enum(PACKAGING_PROFILE_IDS).nullable().optional(),
  productWeightKg: z.number().finite().positive().nullable().optional(),
  packageDimensions: ProductPackageDimensionsSchema.optional(),
  sku: z.string().min(1).max(100),
  barcode: z.string().max(100).optional(),
  stock: z.number().int().min(0),
  lowStockThreshold: z.number().int().min(0).default(5),
  categoryId: z.string().min(1),
  categorySlug: z.string().min(1),
  tags: z.array(z.string()).max(20).default([]),
  images: z.array(ProductImageSchema).min(1, 'At least one image is required').max(10),
  hasVariants: z.boolean().default(false),
  variants: z.array(ProductVariantSchema).optional(),
  status: z.enum(['draft', 'active', 'out_of_stock', 'archived']).default('draft'),
  isFeatured: z.boolean().default(false),
});

export const CreateProductSchema = ProductSchema.extend({ packageDimensions: ProductPackageDimensionsSchema });
export const UpdateProductSchema = ProductSchema.partial().omit({ sellerId: true }).strict();

// Sellers may edit fields exposed by ProductForm and inventory controls. Keep
// storefront metrics, ownership, timestamps, and moderation fields server-owned.
export const SellerProductUpdateSchema = z.object({
  title: ProductSchema.shape.title.optional(),
  slug: ProductSchema.shape.slug.optional(),
  description: ProductSchema.shape.description.optional(),
  shortDescription: ProductSchema.shape.shortDescription.optional(),
  price: ProductSchema.shape.price.optional(),
  compareAtPrice: ProductSchema.shape.compareAtPrice.optional(),
  costPerItem: ProductSchema.shape.costPerItem.optional(),
  packagingProfileId: z.enum(PACKAGING_PROFILE_IDS).nullable().optional(),
  productWeightKg: z.number().finite().positive().nullable().optional(),
  packageDimensions: ProductPackageDimensionsSchema.optional(),
  sku: ProductSchema.shape.sku.optional(),
  stock: ProductSchema.shape.stock.optional(),
  lowStockThreshold: z.number().int().min(0).optional(),
  categoryId: ProductSchema.shape.categoryId.optional(),
  categorySlug: ProductSchema.shape.categorySlug.optional(),
  tags: z.array(z.string()).max(20).optional(),
  images: z.array(SellerProductImageSchema).min(1).max(10).optional(),
  status: z.enum(['draft', 'active', 'out_of_stock', 'archived']).optional(),
}).strict().superRefine((value, context) => {
  const hasProfile = Object.prototype.hasOwnProperty.call(value, 'packagingProfileId');
  const hasWeight = Object.prototype.hasOwnProperty.call(value, 'productWeightKg');
  if (hasProfile !== hasWeight || (hasProfile && ((value.packagingProfileId === null) !== (value.productWeightKg === null)))) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [hasProfile ? 'productWeightKg' : 'packagingProfileId'],
      message: 'Select a packaging profile and enter product weight together, or clear both.',
    });
  }
});

export type CategoryInput = z.infer<typeof CategorySchema>;
export type ProductInput = z.infer<typeof ProductSchema>;
export type UpdateProductInput = z.infer<typeof UpdateProductSchema>;
export type SellerProductUpdateInput = z.infer<typeof SellerProductUpdateSchema>;
