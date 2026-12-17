/**
 * Bounds how long this request waits for an operation. Promise.race does not
 * cancel the underlying Firestore operation; callers must only use this for
 * reads or other work whose late completion cannot publish a quote.
 */
export class ShippingQuoteDeadlineError extends Error {
  constructor() {
    super('shipping_quote_deadline');
    this.name = 'ShippingQuoteDeadlineError';
  }
}

export function assertShippingQuoteDeadline(deadlineAt: number, now = Date.now()) {
  if (now >= deadlineAt) throw new ShippingQuoteDeadlineError();
}

export async function awaitShippingQuoteOperation<T>(
  operation: () => Promise<T>,
  deadlineAt: number,
  now: () => number = Date.now,
  scheduleTimeout: typeof setTimeout = setTimeout,
  cancelTimeout: typeof clearTimeout = clearTimeout,
): Promise<T> {
  assertShippingQuoteDeadline(deadlineAt, now());
  const pending = operation();
  // Attach a rejection observer even if the timeout wins; Firestore promises are
  // not cancellable and may settle after this handler has returned.
  void pending.catch(() => undefined);
  const remaining = deadlineAt - now();
  if (remaining <= 0) throw new ShippingQuoteDeadlineError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      pending,
      new Promise<T>((_, reject) => {
        timer = scheduleTimeout(() => reject(new ShippingQuoteDeadlineError()), remaining);
      }),
    ]);
    assertShippingQuoteDeadline(deadlineAt, now());
    return result;
  } finally {
    if (timer !== undefined) cancelTimeout(timer);
  }
}
