import { randomUUID } from 'node:crypto';
import { OrderRepository, Order } from '../repositories/order-repository.js';
import { EventBus } from '../events/order-events.js';

export interface PlaceOrder {
  customerId: string;
  plan: 'monthly' | 'quarterly';
  amountCents: number;
}

export class OrderService {
  constructor(
    private readonly repo: OrderRepository,
    private readonly events: EventBus,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async placeOrder(cmd: PlaceOrder): Promise<string> {
    const order: Order = {
      id: randomUUID(),
      customerId: cmd.customerId,
      plan: cmd.plan,
      amountCents: cmd.amountCents,
      status: 'placed',
      placedAt: this.now().toISOString(),
    };

    await this.repo.save(order);
    await this.events.publish({ type: 'OrderPlaced', orderId: order.id, customerId: order.customerId });
    return order.id;
  }
}
