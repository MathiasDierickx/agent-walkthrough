import { randomUUID } from 'node:crypto';
import { OrderRepository, Order, ConditionFailed } from '../repositories/order-repository.js';
import { EventBus } from '../events/order-events.js';

export interface PlaceOrder {
  paymentId: string;
  customerId: string;
  plan: 'monthly' | 'quarterly';
  amountCents: number;
}

export interface PlaceOrderResult {
  orderId: string;
  duplicate: boolean;
}

export class OrderService {
  constructor(
    private readonly repo: OrderRepository,
    private readonly events: EventBus,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Idempotent: the payment provider retries webhooks, so the same paymentId can
   * arrive twice. The first one creates the order, a retry returns that order.
   */
  async placeOrder(cmd: PlaceOrder): Promise<PlaceOrderResult> {
    const existing = await this.repo.findByPaymentId(cmd.paymentId);
    if (existing) return { orderId: existing.id, duplicate: true };

    const order: Order = {
      id: randomUUID(),
      paymentId: cmd.paymentId,
      customerId: cmd.customerId,
      plan: cmd.plan,
      amountCents: cmd.amountCents,
      status: 'placed',
      placedAt: this.now().toISOString(),
    };

    try {
      await this.repo.createOnce(order); // conditional write on PAYMENT#<paymentId>
    } catch (err) {
      if (err instanceof ConditionFailed) {
        // two retries raced past the lookup: the other one won
        const winner = await this.repo.findByPaymentId(cmd.paymentId);
        return { orderId: winner!.id, duplicate: true };
      }
      throw err;
    }

    await this.events.publish({ type: 'OrderPlaced', orderId: order.id, customerId: order.customerId });
    return { orderId: order.id, duplicate: false };
  }
}
