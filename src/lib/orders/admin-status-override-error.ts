const GENERIC_ADMIN_STATUS_ERROR = 'Unable to update order status. Please try again.';

export function getAdminStatusOverrideErrorMessage(status: number, serverMessage?: unknown): string {
  if (status >= 500) return GENERIC_ADMIN_STATUS_ERROR;
  return typeof serverMessage === 'string' && serverMessage.trim()
    ? serverMessage.trim()
    : 'Failed to override order status.';
}
