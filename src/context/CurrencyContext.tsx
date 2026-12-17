'use client';

import React, { createContext, useCallback, useContext, useMemo } from 'react';
import {
  DEFAULT_REGION_CODE,
  getRegion,
  formatConvertedCurrency,
  type RegionOption,
  type SupportedCurrency,
} from '@/lib/currency';

interface CurrencyContextValue {
  region: RegionOption;
  currency: SupportedCurrency;
  rate: number;
  rateDate: string | null;
  isRateLoading: boolean;
  isRateAvailable: boolean;
  setRegion: (code: string) => void;
  formatPrice: (amountInr: number) => string;
}

const CurrencyContext = createContext<CurrencyContextValue | undefined>(undefined);

export function CurrencyProvider({ children }: { children: React.ReactNode }) {
  // The initial launch serves Indian customers and charges in INR. Do not
  // derive storefront currency from browser locale or persisted preferences.
  const region = getRegion(DEFAULT_REGION_CODE);
  const rate = 1;
  const rateDate: string | null = null;
  const isRateLoading = false;
  const isRateAvailable = true;
  const setRegion = useCallback(() => undefined, []);

  const formatPrice = useCallback(
    (amountInr: number) => formatConvertedCurrency(amountInr, region.currency, rate, region.locale),
    [rate, region.currency, region.locale],
  );

  const value = useMemo(() => ({
    region,
    currency: region.currency,
    rate,
    rateDate,
    isRateLoading,
    isRateAvailable,
    setRegion,
    formatPrice,
  }), [formatPrice, isRateAvailable, isRateLoading, rate, rateDate, region, setRegion]);

  return <CurrencyContext.Provider value={value}>{children}</CurrencyContext.Provider>;
}

export function useCurrency() {
  const context = useContext(CurrencyContext);
  if (!context) throw new Error('useCurrency must be used inside CurrencyProvider');
  return context;
}
