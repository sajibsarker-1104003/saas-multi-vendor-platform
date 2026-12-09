package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"github.com/segmentio/kafka-go"
)

type CloudEventEnvelope struct {
	ID              string         `json:"id"`
	Source          string         `json:"source"`
	Type            string         `json:"type"`
	SpecVersion     string         `json:"specversion"`
	DataContentType string         `json:"datacontenttype"`
	TenantID        string         `json:"tenant_id"`
	OccurredAt      string         `json:"occurred_at"`
	Version         string         `json:"version"`
	TraceID         string         `json:"trace_id"`
	Payload         map[string]any `json:"payload"`
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func splitCSV(raw string) []string {
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		trimmed := strings.TrimSpace(p)
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	dbURL := envOrDefault("DATABASE_URL", "postgresql://app_user:app_password@localhost:5432/marketplace")
	redisURL := envOrDefault("REDIS_URL", "redis://localhost:6379")
	brokers := splitCSV(envOrDefault("KAFKA_BROKERS", "localhost:19092"))
	consumerGroup := envOrDefault("GO_WORKER_CONSUMER_GROUP", "platform-go-inventory-worker")

	pgCfg, err := pgxpool.ParseConfig(dbURL)
	if err != nil {
		log.Fatalf("invalid DATABASE_URL: %v", err)
	}
	pool, err := pgxpool.NewWithConfig(ctx, pgCfg)
	if err != nil {
		log.Fatalf("failed to connect postgres: %v", err)
	}
	defer pool.Close()

	redisOpt, err := redis.ParseURL(redisURL)
	if err != nil {
		log.Fatalf("invalid REDIS_URL: %v", err)
	}
	rdb := redis.NewClient(redisOpt)
	defer rdb.Close()

	if err := rdb.Ping(ctx).Err(); err != nil {
		log.Fatalf("failed to ping redis: %v", err)
	}

	topics := []string{
		"platform.order.group_created",
		"platform.order.confirmed",
	}

	readers := make([]*kafka.Reader, 0, len(topics))
	for _, topic := range topics {
		r := kafka.NewReader(kafka.ReaderConfig{
			Brokers:        brokers,
			GroupID:        consumerGroup,
			Topic:          topic,
			MinBytes:       1,
			MaxBytes:       10e6,
			CommitInterval: 500 * time.Millisecond,
		})
		readers = append(readers, r)
	}
	defer func() {
		for _, r := range readers {
			_ = r.Close()
		}
	}()

	log.Printf("Go Inventory & Reconciliation Worker started (group=%s, brokers=%v)", consumerGroup, brokers)

	for _, r := range readers {
		go consumeTopic(ctx, r, pool, rdb, consumerGroup)
	}

	<-ctx.Done()
	log.Println("Shutting down Go Inventory & Reconciliation Worker...")
}

func consumeTopic(
	ctx context.Context,
	reader *kafka.Reader,
	pool *pgxpool.Pool,
	rdb *redis.Client,
	consumerGroup string,
) {
	for {
		msg, err := reader.FetchMessage(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Printf("[GO WORKER FETCH ERR] topic=%s err=%v", reader.Config().Topic, err)
			time.Sleep(500 * time.Millisecond)
			continue
		}

		var env CloudEventEnvelope
		if err := json.Unmarshal(msg.Value, &env); err != nil {
			log.Printf("[GO WORKER JSON ERR] topic=%s offset=%d err=%v", msg.Topic, msg.Offset, err)
			_ = reader.CommitMessages(ctx, msg)
			continue
		}

		if env.ID == "" || env.TenantID == "" {
			log.Printf("[GO WORKER INVALID ENVELOPE] missing id or tenant_id on topic=%s", msg.Topic)
			_ = reader.CommitMessages(ctx, msg)
			continue
		}

		if err := processEventIdempotent(ctx, pool, rdb, consumerGroup, msg.Topic, env); err != nil {
			log.Printf("[GO WORKER PROCESS ERR] eventId=%s tenant=%s err=%v", env.ID, env.TenantID, err)
			time.Sleep(500 * time.Millisecond)
			continue
		}

		if err := reader.CommitMessages(ctx, msg); err != nil {
			log.Printf("[GO WORKER COMMIT ERR] eventId=%s err=%v", env.ID, err)
		}
	}
}

func processEventIdempotent(
	ctx context.Context,
	pool *pgxpool.Pool,
	rdb *redis.Client,
	consumerGroup string,
	topic string,
	env CloudEventEnvelope,
) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() {
		_ = tx.Rollback(ctx)
	}()

	// Enforce tenant RLS context inside transaction
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, env.TenantID); err != nil {
		return err
	}

	var insertedID string
	err = tx.QueryRow(
		ctx,
		`INSERT INTO processed_events (event_id, consumer_group, tenant_id, event_type)
		 VALUES ($1, $2, $3, $4)
		 ON CONFLICT (event_id, consumer_group) DO NOTHING
		 RETURNING event_id::text`,
		env.ID,
		consumerGroup,
		env.TenantID,
		env.Type,
	).Scan(&insertedID)

	if errors.Is(err, pgx.ErrNoRows) {
		log.Printf("[GO INBOX DEDUP] skipped duplicate eventId=%s group=%s topic=%s", env.ID, consumerGroup, topic)
		return tx.Commit(ctx)
	}
	if err != nil {
		return err
	}

	orderGroupID := env.ID
	if og, ok := env.Payload["orderGroupId"].(string); ok && og != "" {
		orderGroupID = og
	}

	// Write worker audit projection under RLS
	if _, err := tx.Exec(
		ctx,
		`INSERT INTO event_audit_log (id, tenant_id, event_id, event_type, aggregate_id, consumer_group)
		 VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)`,
		env.TenantID,
		env.ID,
		env.Type,
		orderGroupID,
		consumerGroup,
	); err != nil {
		return err
	}

	// On order confirmation, verify ledger debit == credit balance for this tenant
	if env.Type == "com.platform.order.confirmed" {
		var debits, credits int64
		err := tx.QueryRow(
			ctx,
			`SELECT
				COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE 0 END), 0),
				COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_minor ELSE 0 END), 0)
			 FROM ledger_lines`,
		).Scan(&debits, &credits)
		if err != nil {
			return err
		}
		if debits != credits {
			log.Printf("[GO RECONCILIATION ALERT] tenant=%s debits=%d != credits=%d", env.TenantID, debits, credits)
		} else {
			log.Printf("[GO LEDGER VERIFIED] tenant=%s balanced_minor=%d orderGroupId=%s", env.TenantID, debits, orderGroupID)
		}

		// Touch Redis reconciliation heartbeat key per tenant
		reconKey := "recon:last_confirmed:" + env.TenantID
		_ = rdb.Set(ctx, reconKey, orderGroupID+"@"+time.Now().UTC().Format(time.RFC3339), 24*time.Hour).Err()
	}

	if err := tx.Commit(ctx); err != nil {
		return err
	}

	log.Printf("[GO WORKER PROCESSED] topic=%s eventId=%s tenant=%s orderGroupId=%s", topic, env.ID, env.TenantID, orderGroupID)
	return nil
}
