package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"sync"
	"time"
)

type ReserveRequest struct {
	TenantID string `json:"tenantId"`
	OfferID  string `json:"offerId"`
	Quantity int    `json:"quantity"`
}

type ReserveResponse struct {
	Reserved          bool   `json:"reserved"`
	RemainingStock    int    `json:"remainingStock"`
	Reason            string `json:"reason,omitempty"`
	ProcessedAtMillis int64  `json:"processedAtMillis"`
}

type StockStore struct {
	mu    sync.Mutex
	stock map[string]int
}

func NewStockStore() *StockStore {
	return &StockStore{
		stock: map[string]int{
			"default:offer-1": 1000,
		},
	}
}

func (s *StockStore) Reserve(tenantID, offerID string, qty int) (bool, int, string) {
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
	if cur < qty {
		return false, cur, "INSUFFICIENT_STOCK"
	}
	s.stock[key] = cur - qty
	return true, cur - qty, ""
}

func main() {
	port := os.Getenv("HOTPATH_PORT")
	if port == "" {
		port = "8088"
	}
	store := NewStockStore()

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":  "ok",
			"service": "hotpath-go",
		})
	})

	mux.HandleFunc("/reserve", func(w http.ResponseWriter, r *http.Request) {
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
		ok, rem, reason := store.Reserve(req.TenantID, req.OfferID, req.Quantity)
		status := http.StatusOK
		if !ok {
			status = http.StatusConflict
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(ReserveResponse{
			Reserved:          ok,
			RemainingStock:    rem,
			Reason:            reason,
			ProcessedAtMillis: time.Now().UnixMilli(),
		})
	})

	addr := ":" + port
	log.Printf("hotpath-go listening on %s", addr)
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Fatal(err)
	}
}
