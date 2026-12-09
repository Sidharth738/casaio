export type UserRole = 'customer' | 'seller' | 'admin';
export type UserStatus = 'active' | 'suspended';

export interface UserProfile {
  id?: string;
  uid: string;
  email: string;
  displayName: string;
  phoneNumber?: string;
  photoURL?: string | null;
  role: UserRole;
  status: UserStatus;
  defaultShippingAddressId?: string;
  /** Server-maintained mirror used by Firebase Storage Security Rules. */
  policyAcceptance?: {
    termsVersion: string;
    privacyVersion: string;
  };
  createdAt: string; // ISO string representation for serializable client state
  updatedAt: string;
}

export interface UserAddress {
  id: string;
  userId: string;
  fullName: string;
  phoneNumber: string;
  alternatePhone?: string;
  company?: string;
  addressLine1: string;
  addressLine2?: string;
  landmark?: string;
  deliveryInstructions?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  addressType: 'home' | 'work' | 'other';
  isDefault: boolean;
  coordinates?: {
    lat: number;
    lng: number;
  };
  createdAt: string;
}

export interface AuthState {
  user: UserProfile | null;
  role: UserRole;
  isLoading: boolean;
  isAuthenticated: boolean;
}
