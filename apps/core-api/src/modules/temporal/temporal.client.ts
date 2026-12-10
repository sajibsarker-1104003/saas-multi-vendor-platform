import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Connection, Client, WorkflowHandle } from '@temporalio/client';

/**
 * Temporal client wrapper. When TEMPORAL_ADDRESS is unset or unreachable,
 * methods no-op and return null so NestJS checkout saga remains the fallback.
 */
@Injectable()
export class TemporalClientService implements OnModuleInit {
  private readonly logger = new Logger(TemporalClientService.name);
  private client: Client | null = null;
  private readonly address = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
  private readonly namespace = process.env.TEMPORAL_NAMESPACE || 'default';

  async onModuleInit() {
    if (process.env.TEMPORAL_ENABLED !== 'true') {
      this.logger.log('Temporal disabled (set TEMPORAL_ENABLED=true to connect)');
      return;
    }
    try {
      const connection = await Connection.connect({ address: this.address });
      this.client = new Client({ connection, namespace: this.namespace });
      this.logger.log(`Connected to Temporal at ${this.address} (ns=${this.namespace})`);
    } catch (err) {
      this.logger.warn(
        `Temporal unavailable at ${this.address}: ${(err as Error).message}. Using in-process saga.`,
      );
      this.client = null;
    }
  }

  get isEnabled(): boolean {
    return this.client !== null;
  }

  async startCheckoutWorkflow(input: {
    workflowId: string;
    tenantId: string;
    idempotencyKey: string;
    payload: Record<string, unknown>;
  }): Promise<WorkflowHandle | null> {
    if (!this.client) return null;
    try {
      const handle = await this.client.workflow.start('checkoutSagaWorkflow', {
        taskQueue: process.env.TEMPORAL_TASK_QUEUE || 'checkout',
        workflowId: input.workflowId,
        args: [input],
      });
      return handle;
    } catch (err) {
      this.logger.warn(`Failed to start checkout workflow: ${(err as Error).message}`);
      return null;
    }
  }

  async signalPaymentResult(
    workflowId: string,
    result: { status: 'SUCCEEDED' | 'FAILED'; providerIntentId?: string },
  ): Promise<boolean> {
    if (!this.client) return false;
    try {
      const handle = this.client.workflow.getHandle(workflowId);
      await handle.signal('paymentResult', result);
      return true;
    } catch (err) {
      this.logger.warn(`signalPaymentResult failed: ${(err as Error).message}`);
      return false;
    }
  }
}
