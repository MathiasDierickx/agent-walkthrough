export type OrderEvent =
  | { type: 'OrderPlaced'; orderId: string; customerId: string }
  | { type: 'OrderShipped'; orderId: string; trackingCode: string };

/** Publishes to the `order-events` SQS queue; the fulfilment worker consumes it. */
export interface EventBus {
  publish(event: OrderEvent): Promise<void>;
}
