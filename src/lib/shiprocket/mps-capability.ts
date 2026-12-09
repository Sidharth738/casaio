export type ShiprocketMpsCapability = {
  status: 'mps_not_verified';
  bookingAllowed: false;
  reason: string;
};

/** No public MPS API payload or Casaio account activation has been verified. */
export function getShiprocketMpsCapability(): ShiprocketMpsCapability {
  return {
    status: 'mps_not_verified',
    bookingAllowed: false,
    reason: 'Confirm Shiprocket MPS account training/activation and obtain the supported API payload and response contract before booking.',
  };
}

export function assertShiprocketMpsBookingAvailable(): never {
  throw new Error(getShiprocketMpsCapability().reason);
}
