import type { SupplierParcelGroup, ShippingParcel } from '@/lib/shipping/parcel-calculation';

export interface QuotedParcel extends ShippingParcel {
  selectedCourierId: number;
  selectedCourierName: string;
  quotedAmountINR: number;
}

export interface QuotedSupplierGroup extends Omit<SupplierParcelGroup, 'parcels'> {
  parcels: QuotedParcel[];
}

/** Immutable server-created estimate. One record is bound to one user/cart/address. */
export interface ShippingQuote {
  id: string;
  userId: string;
  addressId: string;
  createdAt: string;
  expiresAt: string;
  currency: 'INR';
  totalShippingAmount: number;
  supplierGroups: QuotedSupplierGroup[];
  cartFingerprint: string;
  addressFingerprint: string;
  destinationPin: string;
  status: 'quoted';
  contextId: string;
  requiresAcknowledgement: boolean;
  comparedToQuoteId?: string;
  shippingAcknowledgement?: {
    userId: string;
    quoteId: string;
    amountPaise: number;
    currency: 'INR';
    quoteFingerprint: string;
    acknowledgedAt: string;
  };
}

/** Safe customer-visible order snapshot; supplier lanes and courier rates stay in the private quote document. */
export interface AcceptedShippingQuoteSnapshot {
  quoteId: string;
  currency: 'INR';
  totalShippingAmount: number;
  createdAt: string;
  expiresAt: string;
  acceptedAt: string;
  destinationPin: string;
  cartFingerprint: string;
  addressFingerprint: string;
}

/** Recorded later from a confirmed provider cost source; never changes customer order totals. */
export interface ShippingCostVariance {
  estimatedAmount: number;
  actualAmount: number;
  variance: number;
  currency: 'INR';
  supplierShipmentReference: string;
  costSource: string;
  costSourceReference: string;
  recordedAt: string;
}
