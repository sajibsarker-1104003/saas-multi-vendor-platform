/**
 * Temporal workflow definition (reference + worker entry).
 * Run worker: `node dist/modules/temporal/worker.js` or via docker temporal-worker.
 *
 * Activities are implemented in NestJS services and registered by the worker process.
 */

export interface CheckoutWorkflowInput {
  workflowId: string;
  tenantId: string;
  idempotencyKey: string;
  payload: {
    customerId?: string;
    currency?: string;
    maxSellers?: number;
    items: Array<{
      sellerId: string;
      offerId: string;
      quantity: number;
      unitAmountMinor: number;
    }>;
  };
}

export interface CheckoutWorkflowResult {
  status: 'PENDING' | 'CONFIRMED' | 'CANCELLED';
  orderGroupId?: string;
  reason?: string;
}

/**
 * Pseudocode workflow body — actual Temporal TS workflow must be bundled
 * separately (webpack) for the worker isolate. This file documents the contract:
 *
 * 1. activity.reserveStock(items)
 * 2. activity.createOrderGroup(...)
 * 3. activity.createPaymentIntent(...)
 * 4. wait for signal paymentResult (timeout 15m)
 * 5. on success → activity.confirmOrder + commitStock
 * 6. on fail → activity.releaseStock + cancelOrder
 */
export const CHECKOUT_WORKFLOW_NAME = 'checkoutSagaWorkflow';
export const CHECKOUT_TASK_QUEUE = 'checkout';
export const PAYMENT_SIGNAL = 'paymentResult';
