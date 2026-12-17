import { createHash, timingSafeEqual } from 'node:crypto';

export function isValidShiprocketWebhookKey(received: string | null, expected: string | undefined): boolean {
  if (!received || !expected?.trim()) return false;
  const left = createHash('sha256').update(received).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right);
}
