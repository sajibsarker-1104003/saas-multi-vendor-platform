package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

type ReserveRequest struct {
	ReservationID string `json:"reservationId"`
	TenantID      string `json:"tenantId"`
	OfferID       string `json:"offerId"`
	Quantity      int    `json:"quantity"`
}

type ReserveResponse struct {
	ReservationID     string `json:"reservationId,omitempty"`
	Reserved          bool   `json:"reserved"`
	RemainingStock    int    `json:"remainingStock"`
	Reason            string `json:"reason,omitempty"`
	ProcessedAtMillis int64  `json:"processedAtMillis"`
}

type ReleaseRequest struct {
	ReservationID string `json:"reservationId"`
	TenantID      string `json:"tenantId"`
	OfferID       string `json:"offerId"`
	Quantity      int    `json:"quantity"`
}

type StockBackend interface {
	Reserve(ctx context.Context, reservationID, tenantID, offerID string, qty int) (bool, int, string)
	Release(ctx context.Context, reservationID, tenantID, offerID string, qty int) (bool, int, string)
	// Commit makes a reservation final (paid): the stock stays sold and the reservation id is forgotten.
	Commit(ctx context.Context, reservationID, tenantID, offerID string) (bool, int, string)
	// Restock adds returned goods back, once per idempotency key (e.g. a refund id).
	Restock(ctx context.Context, idempotencyKey, tenantID, offerID string, qty int) (bool, int, string)
	// Adjust is a seller's stock correction: +delta adds, -delta removes (never below 0), once per key.
	// Adding to an offer that has no stock key yet creates it.
	Adjust(ctx context.Context, idempotencyKey, tenantID, offerID string, delta int) (bool, int, string)
	// Stock reads what is currently on sale. ok=false with UNKNOWN_OFFER when never stocked.
	Stock(ctx context.Context, tenantID, offerID string) (bool, int, string)
}

type MemoryStore struct {
	mu           sync.Mutex
	stock        map[string]int
	reservations map[string]int
	restocks     map[string]bool
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		stock:        map[string]int{"default:offer-1": 1000},
		reservations: make(map[string]int),
	}
}

func (s *MemoryStore) Reserve(_ context.Context, reservationID, tenantID, offerID string, qty int) (bool, int, string) {
	if tenantID == "" || offerID == "" || qty <= 0 {
		return false, 0, "INVALID_RESERVATION_PAYLOAD"
	}
	key := tenantID + ":" + offerID
	s.mu.Lock()
	defer s.mu.Unlock()

	cur, ok := s.stock[key]
	if !ok {
		cur = 1000
	}
	if reservationID != "" {
		if _, exists := s.reservations[reservationID]; exists {
			return true, cur, "IDEMPOTENT_REPLAY"
		}
	}
	if cur < qty {
		return false, cur, "INSUFFICIENT_STOCK"
	}
	s.stock[key] = cur - qty
	if reservationID != "" {
		s.reservations[reservationID] = qty
	}
	return true, cur - qty, ""
}

func (s *MemoryStore) Release(_ context.Context, reservationID, tenantID, offerID string, qty int) (bool, int, string) {
	if tenantID == "" || offerID == "" {
		return false, 0, "INVALID_RELEASE_PAYLOAD"
	}
	key := tenantID + ":" + offerID
	s.mu.Lock()
	defer s.mu.Unlock()

	cur, ok := s.stock[key]
	if !ok {
		cur = 1000
	}
	releaseQty := qty
	if reservationID != "" {
		reservedQty, exists := s.reservations[reservationID]
		if !exists {
			return false, cur, "RESERVATION_NOT_FOUND"
		}
		releaseQty = reservedQty
		delete(s.reservations, reservationID)
	}
	if releaseQty <= 0 {
		return false, cur, "INVALID_RELEASE_QTY"
	}
	s.stock[key] = cur + releaseQty
	return true, cur + releaseQty, ""
}

func (s *MemoryStore) Commit(_ context.Context, reservationID, tenantID, offerID string) (bool, int, string) {
	if tenantID == "" || offerID == "" || reservationID == "" {
		return false, 0, "INVALID_COMMIT_PAYLOAD"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cur := s.stock[tenantID+":"+offerID]
	if _, ok := s.reservations[reservationID]; !ok {
		return false, cur, "RESERVATION_NOT_FOUND"
	}
	delete(s.reservations, reservationID)
	return true, cur, ""
}

func (s *MemoryStore) Restock(_ context.Context, idempotencyKey, tenantID, offerID string, qty int) (bool, int, string) {
	if tenantID == "" || offerID == "" || idempotencyKey == "" || qty <= 0 {
		return false, 0, "INVALID_RESTOCK_PAYLOAD"
	}
	key := tenantID + ":" + offerID
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.restocks == nil {
		s.restocks = map[string]bool{}
	}
	if s.restocks[tenantID+":"+idempotencyKey] {
		return true, s.stock[key], "IDEMPOTENT_REPLAY"
	}
	s.restocks[tenantID+":"+idempotencyKey] = true
	s.stock[key] += qty
	return true, s.stock[key], ""
}

func (s *MemoryStore) Adjust(_ context.Context, idempotencyKey, tenantID, offerID string, delta int) (bool, int, string) {
	if tenantID == "" || offerID == "" || idempotencyKey == "" || delta == 0 {
		return false, 0, "INVALID_ADJUST_PAYLOAD"
	}
	key := tenantID + ":" + offerID
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.restocks == nil {
		s.restocks = map[string]bool{}
	}
	if s.restocks[tenantID+":adjust:"+idempotencyKey] {
		return true, s.stock[key], "IDEMPOTENT_REPLAY"
	}
	if s.stock[key]+delta < 0 {
		return false, s.stock[key], "INSUFFICIENT_STOCK"
	}
	s.restocks[tenantID+":adjust:"+idempotencyKey] = true
	s.stock[key] += delta
	return true, s.stock[key], ""
}

func (s *MemoryStore) Stock(_ context.Context, tenantID, offerID string) (bool, int, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, ok := s.stock[tenantID+":"+offerID]
	if !ok {
		return false, 0, "UNKNOWN_OFFER"
	}
	return true, cur, ""
}

type PostgresStore struct {
	pool *pgxpool.Pool
}

func NewPostgresStore(ctx context.Context, dbURL string) (*PostgresStore, error) {
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		return nil, err
	}
	schema := `
CREATE TABLE IF NOT EXISTS hotpath_stock_balances (
	tenant_id TEXT NOT NULL,
	offer_id TEXT NOT NULL,
	available_qty INTEGER NOT NULL DEFAULT 1000,
	PRIMARY KEY (tenant_id, offer_id)
);
CREATE TABLE IF NOT EXISTS hotpath_reservations (
	reservation_id TEXT PRIMARY KEY,
	tenant_id TEXT NOT NULL,
	offer_id TEXT NOT NULL,
	quantity INTEGER NOT NULL
);`
	if _, err := pool.Exec(ctx, schema); err != nil {
		pool.Close()
		return nil, err
	}
	return &PostgresStore{pool: pool}, nil
}

func (p *PostgresStore) Reserve(ctx context.Context, reservationID, tenantID, offerID string, qty int) (bool, int, string) {
	if tenantID == "" || offerID == "" || qty <= 0 {
		return false, 0, "INVALID_RESERVATION_PAYLOAD"
	}
	tx, err := p.pool.Begin(ctx)
	if err != nil {
		return false, 0, "DB_BEGIN_ERROR"
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		INSERT INTO hotpath_stock_balances (tenant_id, offer_id, available_qty)
		VALUES ($1, $2, 1000)
		ON CONFLICT (tenant_id, offer_id) DO NOTHING
	`, tenantID, offerID); err != nil {
		return false, 0, "DB_INIT_ERROR"
	}

	var cur int
	if err := tx.QueryRow(ctx, `
		SELECT available_qty FROM hotpath_stock_balances
		WHERE tenant_id = $1 AND offer_id = $2
		FOR UPDATE
	`, tenantID, offerID).Scan(&cur); err != nil {
		return false, 0, "DB_LOCK_ERROR"
	}

	if reservationID != "" {
		var existingQty int
		if err := tx.QueryRow(ctx, `
			SELECT quantity FROM hotpath_reservations WHERE reservation_id = $1
		`, reservationID).Scan(&existingQty); err == nil {
			if err := tx.Commit(ctx); err != nil {
				return false, cur, "DB_COMMIT_ERROR"
			}
			return true, cur, "IDEMPOTENT_REPLAY"
		}
	}

	if cur < qty {
		return false, cur, "INSUFFICIENT_STOCK"
	}

	nextQty := cur - qty
	if _, err := tx.Exec(ctx, `
		UPDATE hotpath_stock_balances SET available_qty = $3
		WHERE tenant_id = $1 AND offer_id = $2
	`, tenantID, offerID, nextQty); err != nil {
		return false, cur, "DB_UPDATE_ERROR"
	}

	if reservationID != "" {
		if _, err := tx.Exec(ctx, `
			INSERT INTO hotpath_reservations (reservation_id, tenant_id, offer_id, quantity)
			VALUES ($1, $2, $3, $4)
		`, reservationID, tenantID, offerID, qty); err != nil {
			return false, cur, "DB_RESERVATION_INSERT_ERROR"
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return false, cur, "DB_COMMIT_ERROR"
	}
	return true, nextQty, ""
}

func (p *PostgresStore) Release(ctx context.Context, reservationID, tenantID, offerID string, qty int) (bool, int, string) {
	if tenantID == "" || offerID == "" {
		return false, 0, "INVALID_RELEASE_PAYLOAD"
	}
	tx, err := p.pool.Begin(ctx)
	if err != nil {
		return false, 0, "DB_BEGIN_ERROR"
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var cur int
	if err := tx.QueryRow(ctx, `
		SELECT available_qty FROM hotpath_stock_balances
		WHERE tenant_id = $1 AND offer_id = $2
		FOR UPDATE
	`, tenantID, offerID).Scan(&cur); err != nil {
		return false, 0, "DB_LOCK_ERROR"
	}

	releaseQty := qty
	if reservationID != "" {
		var storedQty int
		if err := tx.QueryRow(ctx, `
			DELETE FROM hotpath_reservations WHERE reservation_id = $1
			RETURNING quantity
		`, reservationID).Scan(&storedQty); err != nil {
			return false, cur, "RESERVATION_NOT_FOUND"
		}
		releaseQty = storedQty
	}

	if releaseQty <= 0 {
		return false, cur, "INVALID_RELEASE_QTY"
	}

	nextQty := cur + releaseQty
	if _, err := tx.Exec(ctx, `
		UPDATE hotpath_stock_balances SET available_qty = $3
		WHERE tenant_id = $1 AND offer_id = $2
	`, tenantID, offerID, nextQty); err != nil {
		return false, cur, "DB_UPDATE_ERROR"
	}

	if err := tx.Commit(ctx); err != nil {
		return false, cur, "DB_COMMIT_ERROR"
	}
	return true, nextQty, ""
}

func (p *PostgresStore) Commit(ctx context.Context, reservationID, tenantID, offerID string) (bool, int, string) {
	if tenantID == "" || offerID == "" || reservationID == "" {
		return false, 0, "INVALID_COMMIT_PAYLOAD"
	}
	tag, err := p.pool.Exec(ctx, `DELETE FROM hotpath_reservations WHERE reservation_id = $1 AND tenant_id = $2`, reservationID, tenantID)
	if err != nil {
		return false, 0, "DB_ERROR"
	}
	var cur int
	_ = p.pool.QueryRow(ctx, `SELECT available_qty FROM hotpath_stock_balances WHERE tenant_id = $1 AND offer_id = $2`, tenantID, offerID).Scan(&cur)
	if tag.RowsAffected() == 0 {
		return false, cur, "RESERVATION_NOT_FOUND"
	}
	return true, cur, ""
}

// Restock is not supported by the Postgres demo store (no idempotency table); use Redis.
func (p *PostgresStore) Restock(_ context.Context, _, _, _ string, _ int) (bool, int, string) {
	return false, 0, "NOT_SUPPORTED_BY_POSTGRES_BACKEND"
}

func (p *PostgresStore) Adjust(_ context.Context, _, _, _ string, _ int) (bool, int, string) {
	return false, 0, "NOT_SUPPORTED_BY_POSTGRES_BACKEND"
}

func (p *PostgresStore) Stock(ctx context.Context, tenantID, offerID string) (bool, int, string) {
	var cur int
	if err := p.pool.QueryRow(ctx, `SELECT available_qty FROM hotpath_stock_balances WHERE tenant_id = $1 AND offer_id = $2`, tenantID, offerID).Scan(&cur); err != nil {
		return false, 0, "UNKNOWN_OFFER"
	}
	return true, cur, ""
}

// requireToken: when HOTPATH_TOKEN is set, every stock call must carry it in x-hotpath-token.
// This service changes real stock, so only core-api may call it.
func requireToken(next http.HandlerFunc) http.HandlerFunc {
	token := os.Getenv("HOTPATH_TOKEN")
	return func(w http.ResponseWriter, r *http.Request) {
		if token != "" && subtle.ConstantTimeCompare([]byte(r.Header.Get("x-hotpath-token")), []byte(token)) != 1 {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func main() {
	port := os.Getenv("HOTPATH_PORT")
	if port == "" {
		port = "8088"
	}

	var store StockBackend = NewMemoryStore()
	backendMode := "memory"
	if redisAddr := os.Getenv("REDIS_ADDR"); redisAddr != "" {
		if rStore, err := NewRedisStore(context.Background(), redisAddr); err != nil {
			log.Printf("redis unavailable, continuing fallback: %v", err)
		} else {
			store = rStore
			backendMode = "redis"
		}
	}
	// Redis is the hot path. Postgres is only used when no Redis is configured: if both were
	// set, Postgres used to silently win and Redis (with the atomic Lua scripts) was ignored.
	if dbURL := os.Getenv("DATABASE_URL"); dbURL != "" && backendMode != "redis" {
		pgStore, err := NewPostgresStore(context.Background(), dbURL)
		if err != nil {
			log.Printf("postgres unavailable, falling back to memory store: %v", err)
		} else {
			store = pgStore
			backendMode = "postgres"
		}
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":  "ok",
			"service": "hotpath-go",
			"backend": backendMode,
		})
	})

	// One handler shape for every stock operation: decode, fill tenant/id from headers, run, answer.
	type op func(ctx context.Context, req ReserveRequest) (bool, int, string)
	handle := func(run op) http.HandlerFunc {
		return requireToken(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var req ReserveRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if req.TenantID == "" {
				req.TenantID = r.Header.Get("x-tenant-id")
			}
			if req.ReservationID == "" {
				req.ReservationID = r.Header.Get("x-idempotency-key")
			}
			ok, rem, reason := run(r.Context(), req)
			status := http.StatusOK
			if !ok {
				status = http.StatusConflict
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(ReserveResponse{
				ReservationID:     req.ReservationID,
				Reserved:          ok,
				RemainingStock:    rem,
				Reason:            reason,
				ProcessedAtMillis: time.Now().UnixMilli(),
			})
		})
	}

	mux.HandleFunc("/reserve", handle(func(ctx context.Context, q ReserveRequest) (bool, int, string) {
		return store.Reserve(ctx, q.ReservationID, q.TenantID, q.OfferID, q.Quantity)
	}))
	mux.HandleFunc("/release", handle(func(ctx context.Context, q ReserveRequest) (bool, int, string) {
		return store.Release(ctx, q.ReservationID, q.TenantID, q.OfferID, q.Quantity)
	}))
	mux.HandleFunc("/commit", handle(func(ctx context.Context, q ReserveRequest) (bool, int, string) {
		return store.Commit(ctx, q.ReservationID, q.TenantID, q.OfferID)
	}))
	// For /restock, reservationId carries the idempotency key (e.g. "refund:<orderId>:<line>").
	mux.HandleFunc("/restock", handle(func(ctx context.Context, q ReserveRequest) (bool, int, string) {
		return store.Restock(ctx, q.ReservationID, q.TenantID, q.OfferID, q.Quantity)
	}))

	// For /adjust, reservationId carries the idempotency key and quantity is the signed delta.
	mux.HandleFunc("/adjust", handle(func(ctx context.Context, q ReserveRequest) (bool, int, string) {
		return store.Adjust(ctx, q.ReservationID, q.TenantID, q.OfferID, q.Quantity)
	}))
	mux.HandleFunc("/stock", handle(func(ctx context.Context, q ReserveRequest) (bool, int, string) {
		return store.Stock(ctx, q.TenantID, q.OfferID)
	}))

	addr := ":" + port
	if os.Getenv("HOTPATH_TOKEN") == "" {
		log.Printf("WARNING: HOTPATH_TOKEN is not set: anyone who can reach this port can change stock")
	}
	log.Printf("hotpath-go (%s) listening on %s", backendMode, addr)
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Fatal(err)
	}
}
