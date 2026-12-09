const INDIA_CALLING_CODE = '91';

/** Normalize common Indian mobile input formats to E.164 (+91XXXXXXXXXX). */
export function normalizeIndianMobileNumber(value: unknown): string | null {
  if (typeof value !== 'string') return null;

  const input = value.trim();
  if (!input || !/^\+?[0-9\s().-]+$/.test(input)) return null;

  let digits = input.replace(/[\s().-]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.startsWith('00')) digits = digits.slice(2);

  if (digits.startsWith(INDIA_CALLING_CODE) && digits.length === 12) {
    digits = digits.slice(INDIA_CALLING_CODE.length);
  } else if (digits.startsWith('0') && digits.length === 11) {
    digits = digits.slice(1);
  }

  return /^[6-9][0-9]{9}$/.test(digits) ? `+${INDIA_CALLING_CODE}${digits}` : null;
}

export function isIndianPinCode(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{5}$/.test(value.trim());
}
