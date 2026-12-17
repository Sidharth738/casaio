export type ReturnReasonCode = 'damaged' | 'defective' | 'wrong_item' | 'other';
export type ReturnEligibilityOutcome = 'eligible' | 'ineligible' | 'manual_review';
export type ReturnCaseState = 'requested' | 'under_review' | 'approved' | 'rejected' | 'evidence_review' | 'closed';
export type ReturnActorRole = 'customer' | 'admin' | 'system';

export interface ReturnUnitSelection {
  itemId: string;
  /** Zero-based index within the purchased quantity; server validates it against the order snapshot. */
  unitIndexes: number[];
}

export interface ReturnDeliveryEvidence {
  shipmentId?: string;
  parcelId?: string;
  outcome: ReturnEligibilityOutcome;
  reason: string;
  /** No source is eligible until Shiprocket confirms the event-time semantics. */
  timestampSource: 'verified_provider_delivery_time' | 'unverified_webhook_receipt' | 'missing';
  deliveryTimestamp?: string;
  evaluatedAt: string;
}

export interface ReturnRequestRecord {
  schemaVersion: 1;
  id: string;
  orderId: string;
  orderNumber: string;
  customerId: string;
  state: ReturnCaseState;
  stateVersion: number;
  policyRevision: string;
  requestFingerprint: string;
  reasonCode: ReturnReasonCode;
  description?: string;
  eligibility: ReturnDeliveryEvidence[];
  shipmentIds?: string[];
  createdAt: unknown;
  updatedAt: unknown;
  decision?: { actorUid: string; state: 'approved' | 'rejected'; reason: string; decidedAt: unknown };
  closedAt?: unknown;
}

export interface ReturnRequestItemRecord {
  allocationId: string;
  orderItemId: string;
  unitIndex: number;
  productId: string;
  variantSku?: string;
  title: string;
  supplierId: string;
  shipmentId?: string;
  parcelId?: string;
  unitPrice: number;
  currency: 'INR';
  deliveryEvidence: ReturnDeliveryEvidence;
}

export interface ReturnAuditEvent {
  actorUid: string;
  actorRole: ReturnActorRole;
  previousState: ReturnCaseState | null;
  nextState: ReturnCaseState;
  previousVersion: number;
  nextVersion: number;
  reason: string;
  evidenceReference?: string;
  createdAt: unknown;
}

export interface ReturnUnitClaim {
  orderId: string;
  orderItemId: string;
  unitIndex: number;
  returnId: string;
  customerId: string;
  state: 'active' | 'released' | 'consumed';
  createdAt: unknown;
  updatedAt: unknown;
}
