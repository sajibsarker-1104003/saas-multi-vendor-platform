import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { TenantDatabase } from '@platform/database';
import { TenantContext } from '../../common/tenant.middleware';
import { CourierAdapter, DevMockCourierAdapter } from './courier.adapter';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CourierStatus = 'IN_TRANSIT' | 'DELIVERED';

export interface ShipActor {
  sub: string;
  isAdmin: boolean;
}

@Injectable()
export class CourierService {
  private readonly adapter: CourierAdapter = new DevMockCourierAdapter();

  constructor(private readonly tenantDb: TenantDatabase) {}

  /** Seller's parcel leaves the store: creates the consignment and marks the sub-order SHIPPED. */
  async shipSubOrder(tenant: TenantContext, subOrderId: string, actor?: ShipActor) {
    if (!UUID_RE.test(subOrderId)) throw new BadRequestException('subOrderId must be a UUID');

    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const sub = await client.query(
        `SELECT id, order_group_id, seller_id, status FROM sub_orders WHERE id = $1 FOR UPDATE`,
        [subOrderId],
      );
      if (sub.rowCount === 0) throw new NotFoundException('Sub-order not found in this store');
      const row = sub.rows[0];
      // A seller may ship only its own sub-orders. Store admins may ship any. No actor = dev mode without login.
      if (actor && !actor.isAdmin) {
        const owned = await client.query(`SELECT 1 FROM sellers WHERE id = $1 AND owner_sub = $2`, [row.seller_id, actor.sub]);
        if (owned.rowCount === 0) throw new ForbiddenException('This sub-order belongs to another seller');
      }

      if (row.status !== 'CONFIRMED') {
        throw new BadRequestException(`Only a CONFIRMED sub-order can ship (current: ${row.status})`);
      }

      const existing = await client.query(`SELECT id FROM shipments WHERE sub_order_id = $1`, [subOrderId]);
      if (existing.rowCount && existing.rowCount > 0) {
        throw new BadRequestException('This sub-order already has a shipment');
      }

      const { consignmentId } = await this.adapter.createConsignment({
        subOrderId,
        orderGroupId: row.order_group_id,
        sellerId: row.seller_id,
      });

      await client.query(
        `INSERT INTO shipments (id, tenant_id, sub_order_id, order_group_id, courier, consignment_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [uuidv7(), tenant.id, subOrderId, row.order_group_id, this.adapter.name, consignmentId],
      );
      await client.query(
        `UPDATE sub_orders SET status = 'SHIPPED', updated_at = NOW(), version = version + 1 WHERE id = $1`,
        [subOrderId],
      );
      await this.insertOutbox(client, tenant.id, 'SUBORDER_SHIPPED', subOrderId, {
        orderGroupId: row.order_group_id,
        sellerId: row.seller_id,
        consignmentId,
        courier: this.adapter.name,
      });

      return { subOrderId, status: 'SHIPPED', consignmentId, courier: this.adapter.name };
    });
  }

  /** Courier's status update (real webhook later; dev simulator now). DELIVERED completes the sub-order. */
  async updateFromCourier(
    tenant: TenantContext,
    input: { courier: string; consignmentId: string; status: CourierStatus },
  ) {
    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const found = await client.query(
        `SELECT id, sub_order_id, status FROM shipments WHERE courier = $1 AND consignment_id = $2 FOR UPDATE`,
        [input.courier, input.consignmentId],
      );
      if (found.rowCount === 0) throw new NotFoundException('Unknown consignment for this store');
      const ship = found.rows[0];

      // The same delivery update can arrive twice (courier retries): apply it once.
      if (ship.status === 'DELIVERED') return { status: 'ALREADY_DELIVERED' };

      await client.query(
        `UPDATE shipments SET status = $2, updated_at = NOW(), version = version + 1 WHERE id = $1`,
        [ship.id, input.status],
      );

      if (input.status === 'DELIVERED') {
        await client.query(
          `UPDATE sub_orders SET status = 'DELIVERED', updated_at = NOW(), version = version + 1 WHERE id = $1`,
          [ship.sub_order_id],
        );
        await this.insertOutbox(client, tenant.id, 'SUBORDER_DELIVERED', ship.sub_order_id, {
          consignmentId: input.consignmentId,
          courier: input.courier,
        });
      }

      return { status: input.status };
    });
  }

  private async insertOutbox(
    client: PoolClient,
    tenantId: string,
    eventType: string,
    aggregateId: string,
    payload: Record<string, unknown>,
  ) {
    await client.query(
      `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload)
       VALUES ($1, $2, $3, $4, $5)`,
      [uuidv7(), tenantId, eventType, aggregateId, JSON.stringify(payload)],
    );
  }
}
