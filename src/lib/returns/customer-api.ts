import type { ReturnCaseState, ReturnReasonCode } from '@/types/returns';

export interface CustomerReturnSummary {
  id: string;
  orderId: string;
  orderNumber: string;
  state: ReturnCaseState;
  createdAt?: string;
  updatedAt?: string;
  items: Array<{ title: string; variantSku?: string; quantity: number }>;
}

export interface CustomerReturnSubmission {
  reasonCode: ReturnReasonCode;
  description?: string;
  items: Array<{ itemId: string; unitIndexes: number[] }>;
}

export class CustomerReturnApiError extends Error {
  constructor(message: string, readonly status: number, readonly uncertain: boolean) {
    super(message);
    this.name = 'CustomerReturnApiError';
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const data: unknown = await response.json();
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export async function fetchCustomerReturns(fetcher: FetchLike = fetch): Promise<CustomerReturnSummary[]> {
  let response: Response;
  try {
    response = await fetcher('/api/returns', { method: 'GET', cache: 'no-store', credentials: 'same-origin' });
  } catch {
    throw new CustomerReturnApiError('Return requests could not be loaded. Check your connection and try again.', 0, true);
  }
  const data = await readJson(response);
  if (!response.ok) throw new CustomerReturnApiError(typeof data.error === 'string' ? data.error : 'Return requests could not be loaded.', response.status, response.status >= 500);
  return Array.isArray(data.returns) ? data.returns as CustomerReturnSummary[] : [];
}

export async function fetchCustomerReturn(returnId: string, fetcher: FetchLike = fetch) {
  let response: Response;
  try {
    response = await fetcher(`/api/returns/${encodeURIComponent(returnId)}`, { method: 'GET', cache: 'no-store', credentials: 'same-origin' });
  } catch {
    throw new CustomerReturnApiError('Return details could not be loaded. Check your connection and try again.', 0, true);
  }
  const data = await readJson(response);
  if (!response.ok) throw new CustomerReturnApiError(typeof data.error === 'string' ? data.error : 'Return details could not be loaded.', response.status, response.status >= 500);
  return data;
}

export async function submitCustomerReturn(
  orderId: string,
  payload: CustomerReturnSubmission,
  idempotencyKey: string,
  fetcher: FetchLike = fetch,
) {
  let response: Response;
  try {
    response = await fetcher(`/api/orders/${encodeURIComponent(orderId)}/returns`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new CustomerReturnApiError('We could not confirm whether your request was recorded. Check Return History before trying again.', 0, true);
  }
  const data = await readJson(response);
  if (!response.ok) throw new CustomerReturnApiError(typeof data.error === 'string' ? data.error : 'Return request could not be recorded.', response.status, response.status >= 500);
  return data as { returnId: string; state: ReturnCaseState; manualReview: boolean; message: string; duplicate: boolean };
}
