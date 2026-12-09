export interface TaxPresentation {
  itemsSubtotalLabel: string;
  taxLabel: string;
  cartTaxLabel: string;
  cartTaxDetail: string;
  productTaxLabel: string;
}

export function getTaxPresentation(country: string | null | undefined, storedTaxRate?: number): TaxPresentation {
  const normalizedCountry = country?.trim().toLowerCase();
  const isIndia = normalizedCountry === 'in' || normalizedCountry === 'india';
  if (!isIndia) {
    return {
      itemsSubtotalLabel: 'Items subtotal',
      taxLabel: 'Tax breakdown',
      cartTaxLabel: 'Tax breakdown',
      cartTaxDetail: 'Shown at checkout',
      productTaxLabel: 'Tax breakdown shown at checkout.',
    };
  }

  const taxRatePercent = typeof storedTaxRate === 'number' && Number.isFinite(storedTaxRate) && storedTaxRate > 0
    ? Math.round(storedTaxRate * 100)
    : 18;

  return {
    itemsSubtotalLabel: 'Items subtotal (GST-inclusive)',
    taxLabel: `Includes GST (${taxRatePercent}%)`,
    cartTaxLabel: `GST (${taxRatePercent}%)`,
    cartTaxDetail: 'Included in item prices',
    productTaxLabel: 'Inclusive of listed taxes.',
  };
}
