import type { ReturnCaseState, ReturnReasonCode } from '@/types/returns';

export const RETURN_REASON_OPTIONS: Array<{ value: ReturnReasonCode; label: string }> = [
  { value: 'damaged', label: 'Item arrived damaged' },
  { value: 'defective', label: 'Item is defective' },
  { value: 'wrong_item', label: 'I received the wrong item' },
  { value: 'other', label: 'Other reason' },
];

const STATUS_PRESENTATION: Record<ReturnCaseState, { label: string; message: string }> = {
  requested: { label: 'Requested', message: 'Your return request has been received.' },
  under_review: { label: 'Under review', message: 'Casaio is reviewing your return request.' },
  evidence_review: {
    label: 'Delivery information review',
    message: 'Your return request has been received. We are manually verifying the delivery information before confirming eligibility.',
  },
  approved: {
    label: 'Approved',
    message: 'Your return request is approved. This does not mean a refund has been issued.',
  },
  rejected: { label: 'Not approved', message: 'The return request was not approved. Contact support if you need help.' },
  closed: { label: 'Closed', message: 'This return request is closed.' },
};

export function getReturnStatusPresentation(state: ReturnCaseState) {
  return STATUS_PRESENTATION[state];
}

export function validateReturnForm(input: {
  reasonCode: string;
  description: string;
  unitIndexes: number[];
  quantity: number;
}) {
  if (!RETURN_REASON_OPTIONS.some((option) => option.value === input.reasonCode)) return 'Choose a return reason.';
  if (input.reasonCode === 'other' && input.description.trim().length < 10) return 'Please explain the reason in at least 10 characters.';
  if (input.description.trim().length > 1000) return 'The explanation must be 1,000 characters or fewer.';
  if (!Number.isSafeInteger(input.quantity) || input.quantity < 1 || input.unitIndexes.length < 1) return 'Select at least one purchased unit.';
  if (input.unitIndexes.length > 20) return 'A request can include up to 20 units.';
  const seen = new Set<number>();
  for (const index of input.unitIndexes) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= input.quantity || seen.has(index)) return 'The selected units are invalid.';
    seen.add(index);
  }
  return null;
}

export const LEGACY_RETURN_SUPPORT_MESSAGE = 'This older order item does not have a stable item reference. Please contact Casaio support for a manual review.';
