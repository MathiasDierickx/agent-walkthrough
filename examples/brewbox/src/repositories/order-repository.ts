/** Orders live in one DynamoDB table: pk ORDER#<id>, plus a guard item PAYMENT#<paymentId>. */
export interface Order {
  id: string;
  paymentId: string;
  customerId: string;
  plan: 'monthly' | 'quarterly';
  amountCents: number;
  status: 'placed' | 'shipped' | 'cancelled';
  placedAt: string;
}

export class ConditionFailed extends Error {}

export interface Table {
  get(key: string): Promise<Record<string, unknown> | undefined>;
  /** Writes all items atomically; fails with ConditionFailed when a key in `mustNotExist` exists. */
  transactPut(items: Record<string, unknown>[], mustNotExist: string[]): Promise<void>;
}

export class OrderRepository {
  constructor(private readonly table: Table) {}

  async findByPaymentId(paymentId: string): Promise<Order | undefined> {
    const guard = await this.table.get(`PAYMENT#${paymentId}`);
    if (!guard) return undefined;
    return (await this.table.get(`ORDER#${guard.orderId}`)) as Order | undefined;
  }

  /** The order and its payment guard in one transaction: a second write for the same payment fails. */
  async createOnce(order: Order): Promise<void> {
    await this.table.transactPut(
      [
        { pk: `ORDER#${order.id}`, ...order },
        { pk: `PAYMENT#${order.paymentId}`, orderId: order.id },
      ],
      [`PAYMENT#${order.paymentId}`],
    );
  }
}
