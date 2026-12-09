'use client';

import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import {
  Trash2,
  Check,
  Star,
} from 'lucide-react';
import type { Product, Category, ProductImage } from '@/types';
import { getCategories } from '@/lib/firebase/firestore';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { SafeProductImage } from '@/components/product/SafeProductImage';
import type { PackagingProfile, PackagingProfileId } from '@/lib/products/packaging-profiles';

interface ProductFormProps {
  initialProduct?: Product | null;
  onSubmit: (productData: Partial<Product>) => Promise<void>;
  isLoading?: boolean;
  availableStatuses?: Product['status'][];
  cancelHref?: string;
}

export const ProductForm: React.FC<ProductFormProps> = ({
  initialProduct,
  onSubmit,
  isLoading = false,
  availableStatuses = ['active', 'draft'],
  cancelHref = '/seller/products',
}) => {
  const router = useRouter();
  const [categories, setCategories] = useState<Category[]>([]);

  // Form Fields
  const [title, setTitle] = useState(initialProduct?.title || '');
  const [slug, setSlug] = useState(initialProduct?.slug || '');
  const [shortDescription, setShortDescription] = useState(
    initialProduct?.shortDescription || ''
  );
  const [description, setDescription] = useState(initialProduct?.description || '');
  const [categoryId, setCategoryId] = useState(initialProduct?.categoryId || '');
  const [price, setPrice] = useState(initialProduct?.price?.toString() || '');
  const [compareAtPrice, setCompareAtPrice] = useState(
    initialProduct?.compareAtPrice?.toString() || ''
  );
  const [costPerItem, setCostPerItem] = useState(
    initialProduct?.costPerItem?.toString() || ''
  );
  const [packagingProfiles, setPackagingProfiles] = useState<PackagingProfile[]>([]);
  const [packagingProfilesLoaded, setPackagingProfilesLoaded] = useState(false);
  const [packagingProfilesError, setPackagingProfilesError] = useState('');
  const [packagingProfileId, setPackagingProfileId] = useState<PackagingProfileId | ''>(initialProduct?.packagingProfileId || '');
  const [productWeightKg, setProductWeightKg] = useState(initialProduct?.productWeightKg?.toString() || '');
  const [sku, setSku] = useState(initialProduct?.sku || '');
  const [stock, setStock] = useState(initialProduct?.stock?.toString() || '10');
  const [lowStockThreshold, setLowStockThreshold] = useState(
    initialProduct?.lowStockThreshold?.toString() || '3'
  );
  const [tagsString, setTagsString] = useState(
    initialProduct?.tags?.join(', ') || ''
  );
  const [status, setStatus] = useState<Product['status']>(
    initialProduct?.status || 'active'
  );

  // Images state
  const [images, setImages] = useState<ProductImage[]>(initialProduct?.images || []);
  const [isUploadingImage, setIsUploadingImage] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  // Auto-generate slug from title if new product
  const handleTitleChange = (val: string) => {
    setTitle(val);
    if (!initialProduct) {
      setSlug(
        val
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
      );
    }
  };

  useEffect(() => {
    let isMounted = true;
    getCategories()
      .then((cats) => {
        if (isMounted) {
          setCategories(cats);
          if (!categoryId && cats.length > 0) {
            setCategoryId(cats[0].id);
          }
        }
      })
      .catch(() => {});

    return () => {
      isMounted = false;
    };
  }, [categoryId]);

  useEffect(() => {
    let active = true;
    fetch('/api/product-packaging-profiles', { cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || 'Could not load active packaging profiles.');
        if (active) setPackagingProfiles(Array.isArray(body.profiles) ? body.profiles : []);
      })
      .catch((error: unknown) => {
        if (active) setPackagingProfilesError(error instanceof Error ? error.message : 'Could not load active packaging profiles.');
      })
      .finally(() => { if (active) setPackagingProfilesLoaded(true); });
    return () => { active = false; };
  }, []);

  // Image manipulation
  const handleImageUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      setIsUploadingImage(true);
      setErrors((current) => ({ ...current, image: '' }));
      const formData = new FormData();
      formData.append('file', file);
      const response = await fetch('/api/telegram/upload', { method: 'POST', body: formData });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not upload the media to Telegram.');
      setImages((current) => [
        ...current,
        {
          url: result.url,
          path: result.fileId,
          mediaType: result.mediaType,
          altText: title || 'Product view',
          isPrimary: current.length === 0,
        },
      ]);
    } catch (err: unknown) {
      setErrors((current) => ({
        ...current,
        image: err instanceof Error ? err.message : 'Could not upload the product image.',
      }));
    } finally {
      setIsUploadingImage(false);
    }
  };

  const handleSetPrimaryImage = (index: number) => {
    setImages(
      images.map((img, i) => ({
        ...img,
        isPrimary: i === index,
      }))
    );
  };

  const handleRemoveImage = (index: number) => {
    const updated = images.filter((_, i) => i !== index);
    if (updated.length > 0 && !updated.some((img) => img.isPrimary)) {
      updated[0].isPrimary = true;
    }
    setImages(updated);
  };

  // Profit Margin Calculator
  const numPrice = parseFloat(price) || 0;
  const numCost = parseFloat(costPerItem) || 0;
  const marginPercent =
    numPrice > 0 && numCost > 0
      ? Math.round(((numPrice - numCost) / numPrice) * 100)
      : null;

  // Validation
  const validate = () => {
    const newErrors: Record<string, string> = {};
    if (!title.trim()) newErrors.title = 'Title is required';
    if (!slug.trim()) newErrors.slug = 'Slug is required';
    if (!price || parseFloat(price) <= 0) newErrors.price = 'Valid retail price is required';
    if (!stock || parseInt(stock) < 0) newErrors.stock = 'Valid stock count is required';
    if (!categoryId) newErrors.categoryId = 'Category selection is required';
    if (images.length === 0) newErrors.images = 'At least one product image is required';

    if (packagingProfileId) {
      const selectedProfile = packagingProfiles.find((profile) => profile.id === packagingProfileId);
      const contentsWeight = Number(productWeightKg);
      if (!selectedProfile) {
        newErrors.packagingProfile = 'Choose a currently configured and active packaging profile.';
      } else if (!productWeightKg.trim() || !Number.isFinite(contentsWeight) || contentsWeight <= 0) {
        newErrors.productWeightKg = 'Enter a positive product contents weight.';
      } else if (contentsWeight + selectedProfile.tareWeightKg > selectedProfile.maxSupportedGrossWeightKg) {
        newErrors.productWeightKg = 'Product weight plus packaging tare exceeds this profile maximum gross weight.';
      }
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validate()) return;

    const selectedCat = categories.find((c) => c.id === categoryId);
    const tags = tagsString
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);

    const payload: Partial<Product> = {
      title: title.trim(),
      slug: slug.trim(),
      shortDescription: shortDescription.trim(),
      description: description.trim(),
      categoryId,
      categorySlug: selectedCat?.slug || 'decor',
      price: parseFloat(price),
      compareAtPrice: compareAtPrice ? parseFloat(compareAtPrice) : undefined,
      costPerItem: costPerItem ? parseFloat(costPerItem) : undefined,
      packagingProfileId: packagingProfileId || null,
      productWeightKg: packagingProfileId ? Number(productWeightKg) : null,
      sku: sku.trim() || `SKU-${Date.now().toString().slice(-6)}`,
      stock: parseInt(stock),
      lowStockThreshold: parseInt(lowStockThreshold) || 3,
      tags,
      images,
      status,
    };

    await onSubmit(payload);
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-8">
      {/* 1. General Information Card */}
      <div className="bg-white rounded-2xl border border-zinc-200/80 p-6 sm:p-8 shadow-xs space-y-5">
        <h3 className="font-serif font-bold text-lg text-zinc-950 pb-3 border-b border-zinc-100">
          General Details
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Input
            label="Product Title *"
            placeholder="e.g. Scandi Fluted Oak Credenza"
            value={title}
            onChange={(e) => handleTitleChange(e.target.value)}
            error={errors.title}
            required
          />
          <Input
            label="URL Handle (Slug) *"
            placeholder="scandi-fluted-oak-credenza"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            error={errors.slug}
            required
          />
        </div>

        <div>
          <label className="block text-xs font-medium text-zinc-700 mb-1.5">
            Category *
          </label>
          <select
            value={categoryId}
            onChange={(e) => setCategoryId(e.target.value)}
            className="w-full h-10 px-3.5 text-xs bg-white border border-zinc-200 rounded-lg focus:outline-none focus:border-zinc-900 focus:ring-1 focus:ring-zinc-900"
          >
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-xs font-medium text-zinc-700 mb-1.5">
            Short Summary
          </label>
          <input
            type="text"
            placeholder="Single-sentence summary of timber, craft, and dimensions."
            value={shortDescription}
            onChange={(e) => setShortDescription(e.target.value)}
            className="w-full h-10 px-3.5 text-xs border border-zinc-200 rounded-lg focus:outline-none focus:border-zinc-900"
          />
        </div>

        <div>
          <label className="block text-xs font-medium text-zinc-700 mb-1.5">
            Comprehensive Description & Craftsmanship
          </label>
          <textarea
            rows={5}
            placeholder="Detailed overview of materials, finish, joining techniques, dimensions, and maintenance..."
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="w-full p-3.5 text-xs border border-zinc-200 rounded-lg focus:outline-none focus:border-zinc-900 leading-relaxed font-sans"
          />
        </div>
      </div>

      <div className="bg-white rounded-2xl border border-zinc-200/80 p-6 sm:p-8 shadow-xs space-y-4">
        <div className="pb-3 border-b border-zinc-100">
          <h3 className="font-serif font-bold text-lg text-zinc-950">Standard packaging profile</h3>
          <p className="text-xs text-zinc-500 mt-1">Select a centrally configured package for this product and enter its contents weight. These are estimates, not final shipment parcel measurements.</p>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="block text-xs font-medium text-zinc-700">Packaging profile
            <select value={packagingProfileId} onChange={(event) => setPackagingProfileId(event.target.value as PackagingProfileId | '')} className="mt-1.5 h-10 w-full rounded-lg border border-zinc-200 bg-white px-3.5 text-xs">
              <option value="">No profile assigned — not ready for shipping estimation</option>
              {packagingProfileId && !packagingProfiles.some((profile) => profile.id === packagingProfileId) && <option value={packagingProfileId} disabled>{packagingProfileId} — inactive or unavailable</option>}
              {packagingProfiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.displayName} · {profile.lengthCm} × {profile.widthCm} × {profile.heightCm} cm</option>)}
            </select>
          </label>
          <Input label="Product contents weight (kg)" type="number" min="0.001" step="any" value={productWeightKg} onChange={(event) => setProductWeightKg(event.target.value)} error={errors.productWeightKg} disabled={!packagingProfileId} />
        </div>
        {packagingProfilesError && <p role="alert" className="text-xs text-rose-700">{packagingProfilesError}</p>}
        {packagingProfilesLoaded && packagingProfiles.length === 0 && <p className="text-xs text-amber-800">No active configured profiles are available. This product remains editable but cannot be prepared for shipping estimation.</p>}
        {errors.packagingProfile && <p role="alert" className="text-xs text-rose-600">{errors.packagingProfile}</p>}
        {packagingProfileId && packagingProfiles.find((profile) => profile.id === packagingProfileId) && (() => {
          const profile = packagingProfiles.find((candidate) => candidate.id === packagingProfileId)!;
          return <div className="rounded-lg bg-zinc-50 p-3 text-xs text-zinc-700">
            <p><strong>{profile.displayName}</strong>: {profile.lengthCm} × {profile.widthCm} × {profile.heightCm} cm</p>
            <p className="mt-1">Packaging tare: {profile.tareWeightKg} kg · Maximum supported gross weight: {profile.maxSupportedGrossWeightKg} kg · Active</p>
          </div>;
        })()}
        {initialProduct?.packageDimensions && !initialProduct.packagingProfileId && <p className="text-xs text-amber-800">This product has legacy package measurements but no standard profile. They are retained for history, not used as a profile assignment.</p>}
      </div>

      {/* 2. Media & Imagery Card */}
      <div className="bg-white rounded-2xl border border-zinc-200/80 p-6 sm:p-8 shadow-xs space-y-5">
        <div className="flex items-center justify-between pb-3 border-b border-zinc-100">
          <div>
            <h3 className="font-serif font-bold text-lg text-zinc-950">Product Photography</h3>
            <p className="text-xs text-zinc-500 mt-0.5">
              Select product images or videos from your device.
            </p>
          </div>
          <span className="text-xs font-mono text-zinc-400">{images.length} images</span>
        </div>

        {errors.images && (
          <p className="text-xs text-rose-600 font-medium">{errors.images}</p>
        )}

        {/* Existing Images Thumbnails */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          {images.map((img, idx) => (
            <div
              key={idx}
              className={`relative aspect-square rounded-xl overflow-hidden border bg-zinc-100 group ${
                img.isPrimary ? 'border-orange-600 ring-2 ring-orange-600/20' : 'border-zinc-200'
              }`}
            >
              {img.mediaType === 'video' ? (
                <video
                  src={img.url}
                  className="w-full h-full object-cover"
                  muted
                  playsInline
                  preload="metadata"
                />
              ) : (
                <SafeProductImage src={img.url} alt={img.altText || 'Thumbnail'} sizes="150px" />
              )}

              <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-2">
                {!img.isPrimary && (
                  <button
                    type="button"
                    onClick={() => handleSetPrimaryImage(idx)}
                    className="p-1.5 rounded-full bg-white text-zinc-900 hover:bg-orange-100 hover:text-orange-800 transition-colors"
                    title="Set as Primary"
                  >
                    <Star className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleRemoveImage(idx)}
                  className="p-1.5 rounded-full bg-white text-rose-600 hover:bg-rose-50 transition-colors"
                  title="Remove Image"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>

              {img.isPrimary && (
                <div className="absolute top-2 left-2 bg-zinc-900/90 text-orange-400 text-[10px] font-bold px-2 py-0.5 rounded shadow-xs">
                  Primary
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Add Image Upload */}
        <div className="flex items-center gap-3 pt-2">
          <Input
            type="file"
            accept="image/*,video/*"
            onChange={(e) => void handleImageUpload(e.target.files?.[0])}
            disabled={isUploadingImage}
            className="text-xs"
          />
          <span className="text-[11px] text-zinc-500 whitespace-nowrap">
            {isUploadingImage ? 'Uploading...' : 'Images and videos'}
          </span>
        </div>
        {errors.image && <p className="text-xs text-rose-600 font-medium">{errors.image}</p>}
      </div>

      {/* 3. Pricing & Economics Card */}
      <div className="bg-white rounded-2xl border border-zinc-200/80 p-6 sm:p-8 shadow-xs space-y-5">
        <h3 className="font-serif font-bold text-lg text-zinc-950 pb-3 border-b border-zinc-100">
          Pricing & Dropshipping Margin
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <Input
            label="Retail Price (₹) *"
            type="number"
            placeholder="24999"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            error={errors.price}
            required
          />
          <Input
            label="Compare-at Price (₹)"
            type="number"
            placeholder="32000"
            value={compareAtPrice}
            onChange={(e) => setCompareAtPrice(e.target.value)}
          />
          <Input
            label="Cost per Item (₹)"
            type="number"
            placeholder="16500"
            value={costPerItem}
            onChange={(e) => setCostPerItem(e.target.value)}
          />
        </div>

        {marginPercent !== null && (
          <div className="p-3.5 rounded-xl bg-zinc-50 border border-zinc-200 flex items-center justify-between text-xs">
            <span className="text-zinc-600 font-medium">Estimated Vendor Margin:</span>
            <span className="font-mono font-bold text-emerald-700">
              {marginPercent}% profit (₹{(numPrice - numCost).toLocaleString('en-IN')})
            </span>
          </div>
        )}
      </div>

      {/* 4. Inventory & Stock Card */}
      <div className="bg-white rounded-2xl border border-zinc-200/80 p-6 sm:p-8 shadow-xs space-y-5">
        <h3 className="font-serif font-bold text-lg text-zinc-950 pb-3 border-b border-zinc-100">
          Inventory Tracking
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <Input
            label="SKU (Stock Keeping Unit)"
            placeholder="NOS-OAK-01"
            value={sku}
            onChange={(e) => setSku(e.target.value)}
          />
          <Input
            label="Available Stock *"
            type="number"
            placeholder="14"
            value={stock}
            onChange={(e) => setStock(e.target.value)}
            error={errors.stock}
            required
          />
          <Input
            label="Low Stock Alert Threshold"
            type="number"
            placeholder="3"
            value={lowStockThreshold}
            onChange={(e) => setLowStockThreshold(e.target.value)}
          />
        </div>

        <div>
          <Input
            label="Tags (comma-separated)"
            placeholder="oak, tambour, credenza, minimalist, scandinavian"
            value={tagsString}
            onChange={(e) => setTagsString(e.target.value)}
          />
        </div>

        <div>
          <label className="block text-xs font-medium text-zinc-700 mb-1.5">
            Publication Status
          </label>
          <div className="flex flex-wrap items-center gap-4">
            {availableStatuses.map((availableStatus) => (
              <label key={availableStatus} className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="status"
                  value={availableStatus}
                  checked={status === availableStatus}
                  onChange={() => setStatus(availableStatus)}
                  className="text-zinc-950"
                />
                <span className="text-xs text-zinc-800 font-medium">
                  {availableStatus === 'active' ? 'Active (Visible in Storefront)' :
                    availableStatus === 'draft' ? 'Draft (Hidden in Catalog)' :
                      availableStatus === 'out_of_stock' ? 'Out of Stock' : 'Archived (Removed from Sale)'}
                </span>
              </label>
            ))}
          </div>
        </div>
      </div>

      {/* Action Footer */}
      <div className="flex items-center justify-end gap-3 pt-4 border-t border-zinc-200">
        <Button
          type="button"
          variant="outline"
          size="md"
          onClick={() => router.push(cancelHref)}
          disabled={isLoading}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          variant="primary"
          size="md"
          isLoading={isLoading}
          disabled={isLoading}
          rightIcon={!isLoading ? <Check className="w-4 h-4" /> : undefined}
        >
          {initialProduct ? 'Save Changes' : 'Publish Product'}
        </Button>
      </div>
    </form>
  );
};
