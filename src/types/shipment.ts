import type { ProductPackageDimensions, ShipmentParcelDimensions } from '@/lib/products/package-dimensions';
import type { PackagingProfileSnapshot } from '@/lib/products/packaging-profiles';
import type { ShippingCostVariance } from '@/types/shipping-quote';

export type ShipmentStatus =
  | 'draft'
  | 'order_created'
  | 'awb_assigned'
  | 'pickup_scheduled'
  | 'picked_up'
  | 'in_transit'
  | 'out_for_delivery'
  | 'delivered'
  | 'delivery_review_required'
  | 'return_to_origin'
  | 'cancelled'
  | 'exception';

export type ShipmentParcelStatus = 'awaiting_measurement' | 'measured';

export interface ProfileShipmentParcelPackageSnapshot {
  source?: 'packaging_profile';
  profileId: PackagingProfileSnapshot['profileId'];
  profileName: string;
  profileVersion: number;
  profileDimensionsCm: { length: number; width: number; height: number };
  tareWeightKg: number;
  contentsWeightKg: number;
  estimatedGrossWeightKg: number;
  snapshotAt: string;
}

export interface ProductShipmentParcelPackageSnapshot {
  source: 'product_package_details';
  packageDimensions: ProductPackageDimensions;
  packageDetailsUpdatedAt: string;
}

/** New shipments use product details; profile snapshots remain readable for historical orders. */
export type ShipmentParcelPackageSnapshot = ProfileShipmentParcelPackageSnapshot | ProductShipmentParcelPackageSnapshot;

export interface ShipmentMeasuredPackage {
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  weightKg: number;
  includesPackagingMaterial: true;
  measuredAt: string;
  measuredBy: string;
}

export interface ShipmentParcel {
  id: string;
  orderItemId: string;
  unitIndex: number;
  supplierId: string;
  packageSnapshot: ShipmentParcelPackageSnapshot;
  measuredPackage?: ShipmentMeasuredPackage;
  /** Only populated from an explicitly verified provider response. */
  providerPackageReference?: string;
  /** Only populated from a trusted provider label response. */
  labelUrl?: string;
  status: ShipmentParcelStatus;
  createdAt: string;
  updatedAt: string;
}

/** One Casaio shipment may contain multiple items from the same supplier. */
export interface CasaioShipment {
  id: string;
  orderId: string;
  orderNumber: string;
  itemIds: string[];
  supplierId: string;
  pickupMappingId?: string;
  pickupMappingVersion?: number;
  pickupLocationName?: string;
  pickupLocationId?: string;
  /** Immutable address snapshot so later mapping changes don't rewrite history. */
  pickupAddressSnapshot?: {
    name: string;
    email: string;
    phone: string;
    address: string;
    address2?: string;
    city: string;
    state: string;
    country: string;
    postalCode: string;
  };
  /** Shipment destination snapshot. Contains only delivery contact/address fields needed operationally. */
  destinationAddressSnapshot?: {
    name: string;
    email: string;
    phone: string;
    address: string;
    address2?: string;
    city: string;
    state: string;
    country: string;
    postalCode: string;
  };
  /** Immutable product package data as captured on each order item at checkout. */
  itemPackageSnapshots: Array<{
    itemId: string;
    quantity: number;
    packageDimensions?: ProductPackageDimensions;
    packageDetailsUpdatedAt?: string;
    packagingProfileSnapshot?: PackagingProfileSnapshot;
  }>;
  /** New shipments store independently measured physical parcels here. */
  parcels?: ShipmentParcel[];
  /** MPS booking remains blocked until Shiprocket confirms API support and account activation. */
  providerCapabilityStatus?: 'mps_not_verified';
  /** Measured outer parcel, including materials, recorded by an admin after packing. */
  parcelPackage?: ShipmentParcelDimensions & { measuredAt: string; measuredBy: string };
  /** Optional server-recorded freight variance; this never changes customer order pricing. */
  shippingCostVariance?: ShippingCostVariance;
  shiprocketOrderId?: string;
  shiprocketShipmentId?: string;
  awbNumber?: string;
  courierName?: string;
  courierId?: number;
  status: ShipmentStatus;
  /** True when shipment details were recorded by Casaio staff after arranging shipping outside Shiprocket. */
  manualOperations?: boolean;
  /** Identifies whether the current status was recorded manually or from Shiprocket. */
  statusSource?: 'manual_admin' | 'shiprocket';
  /** Admin-entered carrier booking date; the immutable history timestamp records when Casaio entered it. */
  bookedAt?: string;
  trackingUrl?: string;
  labelUrl?: string;
  manifestUrl?: string;
  dispatchAt?: string;
  /** Internal-only operational note. Never include this in customer projections. */
  manualInternalNote?: string;
  /** Set only after an authenticated, matched and accepted Shiprocket delivery event. */
  carrierConfirmedDeliveredAt?: string;
  /** Provider timestamp is preserved verbatim because its timezone is not documented. */
  providerDeliveryTimestamp?: string;
  latestProviderEventAt?: string;
  latestProviderStatusId?: number;
  reconciliationRequired?: boolean;
  reconciliationResolvedAt?: string;
  reconciliationResolvedBy?: string;
  reconciliationResolutionReason?: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export type PickupMappingStatus = 'pending_verification' | 'active' | 'inactive';

export type ShipmentReadinessIssueCode =
  | 'order_not_fulfillable'
  | 'missing_order_item_information'
  | 'missing_package_information'
  | 'missing_supplier_pickup_mapping'
  | 'invalid_address'
  | 'invalid_package_dimensions'
  | 'missing_packaging_profile'
  | 'package_weight_exceeds_profile'
  | 'packaging_combination_requires_review'
  | 'commercial_values_unconfirmed'
  | 'missing_parcel_measurement'
  | 'invalid_parcel_measurement'
  | 'mps_not_verified';

export interface ShipmentReadinessIssue {
  code: ShipmentReadinessIssueCode;
  message: string;
  itemId?: string;
}

export interface ShipmentReadiness {
  physicalRequirementsReady: boolean;
  readyForShipment: boolean;
  issues: ShipmentReadinessIssue[];
}

export interface SupplierPickupMapping {
  id: string;
  supplierId: string;
  /** Monotonic server-maintained version; absent only on legacy mappings. */
  configurationVersion?: number;
  pickupLocationId: string;
  pickupLocationName: string;
  status: PickupMappingStatus;
  addressSnapshot: NonNullable<CasaioShipment['pickupAddressSnapshot']>;
  shiprocketVerifiedAt?: string;
  verifiedBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ShiprocketTrackingEvent {
  id: string;
  shipmentId: string;
  awbNumber: string;
  providerEventTime?: string;
  receivedAt: string;
  currentStatus: string;
  currentStatusId?: number;
  shipmentStatus: string;
  shipmentStatusId?: number;
  scans: Array<{
    date?: string;
    status?: string;
    activity?: string;
    location?: string;
    statusId?: string;
    statusLabel?: string;
  }>;
  rawPayload: Record<string, unknown>;
  appliedToShipment: boolean;
  ignoredReason?: string;
}

