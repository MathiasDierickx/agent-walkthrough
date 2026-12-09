import { describe, expect, it } from 'vitest';
import { OrderService } from '../src/services/order-service.js';
import { OrderRepository, ConditionFailed, Table } from '../src/repositories/order-repository.js';

class MemoryTable implements Table {
  items = new Map<string, Record<string, unknown>>();
  async get(key: string) {
    return this.items.get(key);
  }
  async transactPut(items: Record<string, unknown>[], mustNotExist: string[]) {
    if (mustNotExist.some((k) => this.items.has(k))) throw new ConditionFailed();
    for (const item of items) this.items.set(item.pk as string, item);
  }
}

const cmd = { paymentId: 'pay_1', customerId: 'cus_1', plan: 'monthly' as const, amountCents: 1900 };

describe('OrderService.placeOrder', () => {
  it('creates one order and publishes OrderPlaced', async () => {
    const published: unknown[] = [];
    const service = new OrderService(new OrderRepository(new MemoryTable()), { publish: async (e) => void published.push(e) });

    const result = await service.placeOrder(cmd);

    expect(result.duplicate).toBe(false);
    expect(published).toHaveLength(1);
  });

  it('returns the same order when the webhook is retried', async () => {
    const published: unknown[] = [];
    const service = new OrderService(new OrderRepository(new MemoryTable()), { publish: async (e) => void published.push(e) });

    const first = await service.placeOrder(cmd);
    const retry = await service.placeOrder(cmd);

    expect(retry).toEqual({ orderId: first.orderId, duplicate: true });
    expect(published).toHaveLength(1); // no second confirmation mail
  });
});
