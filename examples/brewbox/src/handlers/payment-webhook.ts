import { createHmac, timingSafeEqual } from 'node:crypto';
import { OrderService } from '../services/order-service.js';

export interface WebhookRequest {
  headers: Record<string, string | undefined>;
  body: string;
}

export interface WebhookResponse {
  status: number;
  body?: string;
}

/** POST /webhooks/payments: the payment provider tells us a checkout was paid. */
export class PaymentWebhookHandler {
  constructor(
    private readonly orders: OrderService,
    private readonly signingSecret: string,
  ) {}

  async handle(req: WebhookRequest): Promise<WebhookResponse> {
    if (!this.verifySignature(req)) {
      return { status: 401, body: 'invalid signature' };
    }

    const event = JSON.parse(req.body) as PaymentEvent;
    if (event.type !== 'checkout.paid') {
      return { status: 204 }; // other events are not ours
    }

    const result = await this.orders.placeOrder({
      paymentId: event.id,
      customerId: event.data.customerId,
      plan: event.data.plan,
      amountCents: event.data.amountCents,
    });

    return { status: result.duplicate ? 200 : 201, body: result.orderId };
  }

  private verifySignature(req: WebhookRequest): boolean {
    const given = req.headers['x-signature'] ?? '';
    const expected = createHmac('sha256', this.signingSecret).update(req.body).digest('hex');
    return /^[0-9a-f]{64}$/.test(given) && timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'));
  }
}

interface PaymentEvent {
  id: string;
  type: string;
  data: { customerId: string; plan: 'monthly' | 'quarterly'; amountCents: number };
}
