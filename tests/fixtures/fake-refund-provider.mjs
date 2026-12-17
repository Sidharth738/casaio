/**
 * Deterministic local provider simulator. It deliberately has no HTTP client,
 * Razorpay SDK import, environment lookup, or external side effect.
 */
export class FakeRefundProvider {
  #handler;
  #counter = 0;

  constructor(handler) {
    if (typeof handler !== 'function') throw new TypeError('A local outcome handler is required');
    this.#handler = handler;
  }

  nextIds() {
    this.#counter += 1;
    const suffix = String(this.#counter).padStart(6, '0');
    return { refundId: `fake_rfnd_${suffix}`, eventId: `fake_evt_${suffix}` };
  }

  async emit(input) {
    if (!input || !['pending', 'unknown', 'failed', 'processed'].includes(input.outcome)) {
      throw new TypeError('Unsupported fake refund outcome');
    }
    if (input.refundId && !input.refundId.startsWith('fake_rfnd_')) throw new TypeError('Invalid fake refund ID');
    if (input.eventId && !input.eventId.startsWith('fake_evt_')) throw new TypeError('Invalid fake event ID');
    const ids = this.nextIds();
    return this.#handler({ ...ids, ...input });
  }

  async emitDuplicate(input) {
    const event = { ...this.nextIds(), ...input };
    const first = await this.#handler(event);
    const duplicate = await this.#handler(event);
    return { first, duplicate };
  }

  async emitLateProcessed(input) {
    return this.emit({ ...input, outcome: 'processed' });
  }

  async emitConflict(input, conflictingInput) {
    const event = { ...this.nextIds(), ...input };
    const first = await this.#handler(event);
    const conflict = await this.#handler({ ...event, ...conflictingInput });
    return { first, conflict };
  }
}
