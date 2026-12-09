'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  BASE_CURRENCY,
  DEFAULT_REGION_CODE,
  EXCHANGE_RATE_MAX_AGE_MS,
  getRegion,
  formatConvertedCurrency,
  normalizeExchangeRateSnapshot,
  type RegionOption,
  type SupportedCurrency,
} from '@/lib/currency';
import { useAuth } from '@/hooks/useAuth';

const STORAGE_KEY = 'casaio-region';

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

function detectRegion() {
  if (typeof navigator === 'undefined') return DEFAULT_REGION_CODE;
  const language = navigator.language.toLowerCase();
  if (language.includes('-us')) return 'US';
  if (language.includes('-gb')) return 'GB';
  if (language.includes('-ae')) return 'AE';
  if (language.includes('-sg')) return 'SG';
  if (language.includes('-au')) return 'AU';
  if (language.includes('-ca')) return 'CA';
  if (language.includes('-jp')) return 'JP';
  if (language.startsWith('de')) return 'DE';
  if (language.startsWith('fr')) return 'FR';
  if (language.startsWith('it')) return 'IT';
  if (language.startsWith('es')) return 'ES';
  if (language.startsWith('nl')) return 'NL';
  if (language.startsWith('pt') || language.startsWith('en-ie')) return 'IE';
  return DEFAULT_REGION_CODE;
}

export function CurrencyProvider({ children }: { children: React.ReactNode }) {
  const { user, isLoading: authLoading } = useAuth();
  const [regionCode, setRegionCode] = useState<string>(DEFAULT_REGION_CODE);
  const [rates, setRates] = useState<Record<string, number>>({ [BASE_CURRENCY]: 1 });
  const [rateDate, setRateDate] = useState<string | null>(null);
  const [hasRateSnapshot, setHasRateSnapshot] = useState(false);
  const [isRateLoading, setIsRateLoading] = useState(true);

  useEffect(() => {
    let expiryTimer: number | undefined;
    fetch('/api/exchange-rates')
      .then((response) => {
        if (!response.ok) throw new Error('Exchange-rate request failed');
        return response.json();
      })
      .then((data: unknown) => {
        const snapshot = normalizeExchangeRateSnapshot(data);
        setRates(snapshot.rates);
        setRateDate(snapshot.asOf);
        const hasForeignRates = Object.keys(snapshot.rates).length > 1;
        setHasRateSnapshot(hasForeignRates);
        if (hasForeignRates && data && typeof data === 'object' && 'fetchedAt' in data && typeof data.fetchedAt === 'string') {
          const fetchedAt = Date.parse(data.fetchedAt);
          const remainingFreshTime = EXCHANGE_RATE_MAX_AGE_MS - (Date.now() - fetchedAt);
          expiryTimer = window.setTimeout(() => {
            setRates({ [BASE_CURRENCY]: 1 });
            setRateDate(null);
            setHasRateSnapshot(false);
          }, Math.max(0, remainingFreshTime + 1));
        }
      })
      .catch(() => {
        setRates({ [BASE_CURRENCY]: 1 });
        setRateDate(null);
        setHasRateSnapshot(false);
      })
      .finally(() => setIsRateLoading(false));
    return () => {
      if (expiryTimer !== undefined) window.clearTimeout(expiryTimer);
    };
  }, []);

  useEffect(() => {
    if (authLoading) return;

    // Regional preferences are session-specific. A signed-out storefront
    // must never reuse the previous customer's currency from local storage.
    const nextRegion = user
      ? window.localStorage.getItem(STORAGE_KEY) || detectRegion()
      : DEFAULT_REGION_CODE;
    window.localStorage.setItem(STORAGE_KEY, nextRegion);
    const regionTimer = window.setTimeout(() => setRegionCode(nextRegion), 0);

    return () => window.clearTimeout(regionTimer);
  }, [authLoading, user]);

  const region = getRegion(regionCode);
  const rate = rates[region.currency] ?? 0;
  const isRateAvailable = region.currency === BASE_CURRENCY || (hasRateSnapshot && rate > 0);

  const setRegion = useCallback((code: string) => {
    const nextRegion = getRegion(code);
    setRegionCode(nextRegion.code);
    window.localStorage.setItem(STORAGE_KEY, nextRegion.code);
  }, []);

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
