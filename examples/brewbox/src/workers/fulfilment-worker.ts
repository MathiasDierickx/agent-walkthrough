import { OrderEvent } from '../events/order-events.js';

export interface Mailer {
  send(to: string, template: 'order-confirmation', data: Record<string, string>): Promise<void>;
}

export interface Roastery {
  reserveBeans(orderId: string): Promise<void>;
}

/** SQS consumer of `order-events`. At-least-once: every step must be safe to run twice. */
export class FulfilmentWorker {
  constructor(
    private readonly mailer: Mailer,
    private readonly roastery: Roastery,
  ) {}

  async onMessage(event: OrderEvent): Promise<void> {
    if (event.type !== 'OrderPlaced') return;
    await this.roastery.reserveBeans(event.orderId); // idempotent by orderId
    await this.mailer.send(event.customerId, 'order-confirmation', { orderId: event.orderId });
  }
}
