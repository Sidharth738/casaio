'use client';

import React, { useState } from 'react';
import type { UserAddress } from '@/types';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Home, Briefcase, MapPin, Check } from 'lucide-react';
import { AddressAutocomplete } from './AddressAutocomplete';
import { INITIAL_LAUNCH_COUNTRIES, REGIONS, getRegion, getInitialLaunchCountry } from '@/lib/currency';
import { isIndianPinCode, normalizeIndianMobileNumber } from '@/lib/address/india-validation';

interface AddressFormProps {
  initialData?: UserAddress | null;
  onSubmit: (data: Omit<UserAddress, 'id' | 'userId' | 'createdAt'>) => Promise<void>;
  onCancel?: () => void;
  isLoading?: boolean;
}

export const AddressForm: React.FC<AddressFormProps> = ({
  initialData,
  onSubmit,
  onCancel,
  isLoading = false,
}) => {
  const initialPhone = initialData?.phoneNumber || '';
  const isExistingIndiaAddress = getInitialLaunchCountry(initialData?.country || '')?.code === 'IN';
  const normalizedInitialPhone = isExistingIndiaAddress ? normalizeIndianMobileNumber(initialPhone) : null;
  const initialLocalPhone = normalizedInitialPhone ? normalizedInitialPhone.slice(getRegion('IN').callingCode.length) : initialPhone;
  const [formData, setFormData] = useState({
    fullName: initialData?.fullName || '',
    phoneNumber: initialLocalPhone,
    alternatePhone: initialData?.alternatePhone || '',
    company: initialData?.company || '',
    addressLine1: initialData?.addressLine1 || '',
    addressLine2: initialData?.addressLine2 || '',
    landmark: initialData?.landmark || '',
    deliveryInstructions: initialData?.deliveryInstructions || '',
    city: initialData?.city || '',
    state: initialData?.state || '',
    postalCode: initialData?.postalCode || '',
    country: initialData?.country || getRegion('IN').name,
    addressType: initialData?.addressType || ('home' as 'home' | 'work' | 'other'),
    isDefault: initialData?.isDefault ?? false,
    coordinates: initialData?.coordinates,
  });

  const [errors, setErrors] = useState<Record<string, string>>({});

  const validate = () => {
    const newErrors: Record<string, string> = {};
    if (!formData.fullName.trim()) newErrors.fullName = 'Full name is required';
    if (!normalizeIndianMobileNumber(formData.phoneNumber)) {
      newErrors.phoneNumber = 'Enter a valid Indian mobile number (10 digits beginning 6–9).';
    }
    if (formData.alternatePhone.trim() && !normalizeIndianMobileNumber(formData.alternatePhone)) {
      newErrors.alternatePhone = 'Enter a valid Indian mobile number or leave this field blank.';
    }
    if (!formData.addressLine1.trim()) newErrors.addressLine1 = 'House/flat and street are required';
    if (!formData.city.trim()) newErrors.city = 'City is required';
    if (!formData.state.trim()) newErrors.state = 'State is required';
    if (!formData.postalCode.trim()) {
      newErrors.postalCode = 'Postal code is required';
    } else if (!isIndianPinCode(formData.postalCode)) {
      newErrors.postalCode = 'Enter a valid 6-digit Indian PIN code';
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validate()) return;
    await onSubmit({
      ...formData,
      phoneNumber: normalizeIndianMobileNumber(formData.phoneNumber)!,
      ...(formData.alternatePhone.trim()
        ? { alternatePhone: normalizeIndianMobileNumber(formData.alternatePhone)! }
        : { alternatePhone: '' }),
    });
  };

  const selectedRegion = REGIONS.find((region) => region.name === formData.country) || REGIONS[0];
  const stateLabel = selectedRegion.code === 'GB'
    ? 'County / Region *'
    : selectedRegion.code === 'AE'
      ? 'Emirate *'
      : 'State / Province / Region *';

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      {/* Google Maps Quick Search */}
      <div className="space-y-1.5 pb-2 border-b border-zinc-100">
        <label className="block text-xs font-semibold text-zinc-800">
          Search with Google Maps
        </label>
        <AddressAutocomplete
          onSelect={(place) => {
            setFormData((prev) => ({
              ...prev,
              addressLine1: place.addressLine1 || place.mainText || prev.addressLine1,
              city: place.city || prev.city,
              state: place.state || prev.state,
              postalCode: place.postalCode || prev.postalCode,
              coordinates: place.coordinates || prev.coordinates,
            }));
          }}
        />
        <p className="text-[11px] text-zinc-400">
          Find your locality or building to automatically fill street, city, state, and PIN code.
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input
          label="Full Name *"
          placeholder="e.g. Siddharth Verma"
          value={formData.fullName}
          onChange={(e) => setFormData({ ...formData, fullName: e.target.value })}
          error={errors.fullName}
          required
        />
        <div>
          <label className="mb-1.5 block text-xs font-medium text-zinc-700">Phone Number *</label>
          <div className="flex gap-2">
            <span aria-label="India calling code" className="flex h-10 w-16 shrink-0 items-center justify-center rounded-md border border-zinc-300 bg-zinc-50 px-2 text-sm text-zinc-700">
              +91
            </span>
            <Input
              aria-label="Phone number"
              placeholder="98765 43210"
              value={formData.phoneNumber}
              onChange={(e) => setFormData({ ...formData, phoneNumber: e.target.value })}
              error={errors.phoneNumber}
              required
              className="flex-1"
            />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input
          label="Company (Optional)"
          placeholder="e.g. Casaio Studio"
          value={formData.company}
          onChange={(e) => setFormData({ ...formData, company: e.target.value })}
        />
        <Input
          label="Alternate Phone (Optional)"
          placeholder="e.g. +91 9811223344"
          value={formData.alternatePhone}
          onChange={(e) => setFormData({ ...formData, alternatePhone: e.target.value })}
          error={errors.alternatePhone}
        />
        <Input
          label="Landmark (Optional)"
          placeholder="e.g. Near Indiranagar Metro"
          value={formData.landmark}
          onChange={(e) => setFormData({ ...formData, landmark: e.target.value })}
        />
      </div>

      <Input
        label="Flat, House no., Building, Company, Apartment *"
        placeholder="e.g. Villa 14, Whispering Palms, 12th Main"
        value={formData.addressLine1}
        onChange={(e) => setFormData({ ...formData, addressLine1: e.target.value })}
        error={errors.addressLine1}
        required
      />

      <Input
        label="Area, Street, Sector, Village"
        placeholder="e.g. HAL 2nd Stage, Indiranagar"
        value={formData.addressLine2}
        onChange={(e) => setFormData({ ...formData, addressLine2: e.target.value })}
      />

      <div>
        <label htmlFor="address-country" className="mb-1.5 block text-xs font-medium text-zinc-700">
          Country / Region *
        </label>
        <select
          id="address-country"
          value={formData.country}
          onChange={(e) => {
            const nextCountry = e.target.value;
            setFormData({ ...formData, country: nextCountry });
          }}
          className="h-10 w-full rounded-md border border-zinc-300 bg-white px-3 text-sm text-zinc-900 outline-none transition-colors focus:border-orange-600 focus:ring-1 focus:ring-orange-600"
          required
        >
          {!getInitialLaunchCountry(formData.country) && formData.country && (
            <option value={formData.country} disabled>
              {formData.country} (unavailable for initial launch)
            </option>
          )}
          <option value="" disabled>Select a launch country</option>
          {INITIAL_LAUNCH_COUNTRIES.map((region) => (
            <option key={region.code} value={region.name}>
              {region.name} ({region.currency})
            </option>
          ))}
        </select>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Input
          label="Town / City *"
          placeholder="e.g. Bengaluru"
          value={formData.city}
          onChange={(e) => setFormData({ ...formData, city: e.target.value })}
          error={errors.city}
          required
        />
        <Input
          label={stateLabel}
          placeholder="e.g. Karnataka"
          value={formData.state}
          onChange={(e) => setFormData({ ...formData, state: e.target.value })}
          error={errors.state}
          required
        />
        <Input
          label="Postal / ZIP Code *"
          placeholder="e.g. 560038 or 10001"
          value={formData.postalCode}
          onChange={(e) => setFormData({ ...formData, postalCode: e.target.value })}
          error={errors.postalCode}
          required
        />
      </div>

      <div>
        <label htmlFor="delivery-instructions" className="mb-1.5 block text-xs font-medium text-zinc-700">
          Delivery instructions (Optional)
        </label>
        <textarea
          id="delivery-instructions"
          rows={2}
          maxLength={300}
          placeholder="e.g. Leave with reception or call on arrival"
          value={formData.deliveryInstructions}
          onChange={(e) => setFormData({ ...formData, deliveryInstructions: e.target.value })}
          className="w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition-colors focus:border-orange-600 focus:ring-1 focus:ring-orange-600"
        />
      </div>

      {/* Address Type */}
      <div>
        <label className="block text-xs font-medium text-zinc-700 mb-2">Address Type</label>
        <div className="flex items-center gap-3">
          {(['home', 'work', 'other'] as const).map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => setFormData({ ...formData, addressType: type })}
              className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium border transition-colors ${
                formData.addressType === type
                  ? 'border-zinc-950 bg-zinc-950 text-white shadow-xs'
                  : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300'
              }`}
            >
              {type === 'home' && <Home className="w-3.5 h-3.5" />}
              {type === 'work' && <Briefcase className="w-3.5 h-3.5" />}
              {type === 'other' && <MapPin className="w-3.5 h-3.5" />}
              <span className="capitalize">{type}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Default Checkbox */}
      <div className="pt-2">
        <label className="flex items-center gap-2.5 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={formData.isDefault}
            onChange={(e) => setFormData({ ...formData, isDefault: e.target.checked })}
            className="w-4 h-4 rounded border-zinc-300 text-zinc-950 focus:ring-zinc-950"
          />
          <span className="text-xs text-zinc-700 font-medium">
            Use as my default delivery address
          </span>
        </label>
      </div>

      {/* Actions */}
      <div className="pt-4 flex items-center justify-end gap-3 border-t border-zinc-100">
        {onCancel && (
          <Button type="button" variant="outline" size="sm" onClick={onCancel} disabled={isLoading}>
            Cancel
          </Button>
        )}
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={isLoading}
          isLoading={isLoading}
          rightIcon={!isLoading ? <Check className="w-4 h-4" /> : undefined}
        >
          {initialData ? 'Update Address' : 'Save Address'}
        </Button>
      </div>
    </form>
  );
};
