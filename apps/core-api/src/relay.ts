import './load-env'; // must stay the first import
import 'reflect-metadata';
import { Pool } from 'pg';
import { Kafka } from 'kafkajs';
import { CloudEventEnvelope, eventTypeToTopic } from '@platform/contracts';
import { TenantDatabase } from '@platform/database';

const DATABASE_URL =
  process.env.DATABASE_URL || 'postgresql://app_user:app_password@localhost:5432/marketplace';
const KAFKA_BROKERS = (process.env.KAFKA_BROKERS || 'localhost:19092').split(',');
const CONSUMER_GROUP = process.env.KAFKA_CONSUMER_GROUP || 'platform-core-consumers';
const POLL_INTERVAL_MS = Number(process.env.OUTBOX_POLL_INTERVAL_MS || 1000);
const BATCH_SIZE = Number(process.env.OUTBOX_BATCH_SIZE || 50);

async function startRelayAndConsumer() {
  const pool = new Pool({ connectionString: DATABASE_URL });
  const tenantDb = new TenantDatabase(pool);
  const kafka = new Kafka({
    clientId: process.env.KAFKA_CLIENT_ID || 'platform-core-relay',
    brokers: KAFKA_BROKERS,
  });

  const producer = kafka.producer();
  const consumer = kafka.consumer({ groupId: CONSUMER_GROUP });

  await producer.connect();
  await consumer.connect();

  const topics = [
    'platform.order.group_created',
    'platform.order.confirmed',
  ];

  for (const topic of topics) {
    await consumer.subscribe({ topic, fromBeginning: true });
  }

  await consumer.run({
    eachMessage: async ({ topic, message }) => {
      if (!message.value) return;
      const envelope: CloudEventEnvelope = JSON.parse(message.value.toString('utf8'));

      await tenantDb.withTenantTransaction(envelope.tenant_id, async (client) => {
        const inserted = await client.query(
          `INSERT INTO processed_events (event_id, consumer_group, tenant_id, event_type)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (event_id, consumer_group) DO NOTHING
           RETURNING event_id`,
          [envelope.id, CONSUMER_GROUP, envelope.tenant_id, envelope.type],
        );

        if (inserted.rowCount === 0) {
          console.log(`[INBOX DEDUP] Skipped duplicate event ${envelope.id} on ${topic}`);
          return;
        }

        await client.query(
          `INSERT INTO event_audit_log (id, tenant_id, event_id, event_type, aggregate_id, consumer_group)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)`,
          [
            envelope.tenant_id,
            envelope.id,
            envelope.type,
            (envelope.payload as any)?.orderGroupId || envelope.id,
            CONSUMER_GROUP,
          ],
        );

        console.log(
          `[INBOX PROCESSED] topic=${topic} eventId=${envelope.id} tenant=${envelope.tenant_id}`,
        );
      });
    },
  });

  console.log(`Outbox Relay & Inbox Consumer started (brokers=${KAFKA_BROKERS.join(',')})`);

  setInterval(async () => {
    try {
      const tenantsRes = await pool.query(`SELECT id FROM tenants WHERE status = 'ACTIVE'`);

      for (const tenantRow of tenantsRes.rows) {
        const tenantId: string = tenantRow.id;

        const pendingRows = await tenantDb.withTenantTransaction(tenantId, async (client) => {
          const res = await client.query(
            `SELECT id, tenant_id, event_type, aggregate_id, payload, created_at
             FROM outbox_events
             WHERE published = FALSE
             ORDER BY created_at ASC
             LIMIT $1`,
            [BATCH_SIZE],
          );
          return res.rows;
        });

        for (const row of pendingRows) {
          const topic = eventTypeToTopic(row.event_type);
          const envelope: CloudEventEnvelope = {
            id: row.id,
            source: 'platform.core-api.outbox',
            type: row.event_type,
            specversion: '1.0',
            datacontenttype: 'application/json',
            tenant_id: row.tenant_id,
            occurred_at: new Date(row.created_at).toISOString(),
            version: '1.0.0',
            trace_id: `trace-${row.id}`,
            payload: row.payload,
          };

          await producer.send({
            topic,
            messages: [
              {
                key: `${row.tenant_id}:${row.aggregate_id}`,
                value: JSON.stringify(envelope),
              },
            ],
          });

          await tenantDb.withTenantTransaction(row.tenant_id, async (client) => {
            await client.query(
              `UPDATE outbox_events SET published = TRUE, published_at = NOW() WHERE id = $1`,
              [row.id],
            );
          });

          console.log(`[OUTBOX PUBLISHED] topic=${topic} eventId=${row.id}`);
        }
      }
    } catch (err) {
      console.error('[OUTBOX RELAY ERROR]', err);
    }
  }, POLL_INTERVAL_MS);
}

startRelayAndConsumer().catch((err) => {
  console.error('Fatal error starting Outbox Relay:', err);
  process.exit(1);
});