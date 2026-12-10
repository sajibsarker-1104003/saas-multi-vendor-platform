package main

import (
	"context"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"testing"
)

// These tests need a real Redis: REDIS_ADDR=localhost:6379 go test ./...
// They are skipped when REDIS_ADDR is not set.
func testRedis(t *testing.T) *RedisStore {
	t.Helper()
	addr := os.Getenv("REDIS_ADDR")
	if addr == "" {
		t.Skip("REDIS_ADDR not set")
	}
	store, err := NewRedisStore(context.Background(), addr)
	if err != nil {
		t.Fatalf("redis: %v", err)
	}
	return store
}

func TestRedisNoOversellUnderConcurrency(t *testing.T) {
	store := testRedis(t)
	ctx := context.Background()
	tenant, offer := "t-oversell", fmt.Sprintf("offer-%d", os.Getpid())
	const stock, buyers = 10, 200
	if err := store.SetStock(ctx, tenant, offer, stock); err != nil {
		t.Fatal(err)
	}

	var ok atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < buyers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if reserved, _, _ := store.Reserve(ctx, fmt.Sprintf("r-%d-%d", os.Getpid(), i), tenant, offer, 1); reserved {
				ok.Add(1)
			}
		}(i)
	}
	wg.Wait()

	left, _ := store.rdb.Get(ctx, stockKey(tenant, offer)).Int()
	if ok.Load() != stock || left != 0 {
		t.Fatalf("want exactly %d reservations and 0 left, got %d reservations, %d left", stock, ok.Load(), left)
	}
}

func TestRedisUnknownOfferIsNotInvented(t *testing.T) {
	store := testRedis(t)
	ok, _, reason := store.Reserve(context.Background(), "", "t-x", fmt.Sprintf("never-stocked-%d", os.Getpid()), 1)
	if ok || reason != "UNKNOWN_OFFER" {
		t.Fatalf("want UNKNOWN_OFFER, got ok=%v reason=%s", ok, reason)
	}
}

func TestRedisReplayAndReleaseOnce(t *testing.T) {
	store := testRedis(t)
	ctx := context.Background()
	tenant, offer, res := "t-replay", fmt.Sprintf("offer-%d", os.Getpid()), fmt.Sprintf("res-%d", os.Getpid())
	_ = store.SetStock(ctx, tenant, offer, 5)

	if ok, left, _ := store.Reserve(ctx, res, tenant, offer, 2); !ok || left != 3 {
		t.Fatalf("first reserve: ok=%v left=%d", ok, left)
	}
	if ok, left, reason := store.Reserve(ctx, res, tenant, offer, 2); !ok || left != 3 || reason != "IDEMPOTENT_REPLAY" {
		t.Fatalf("replay must not take stock twice: ok=%v left=%d reason=%s", ok, left, reason)
	}
	// Another tenant can't release this tenant's reservation.
	if ok, _, _ := store.Release(ctx, res, "t-other", offer, 2); ok {
		t.Fatal("cross-tenant release must fail")
	}
	if ok, left, _ := store.Release(ctx, res, tenant, offer, 0); !ok || left != 5 {
		t.Fatalf("release: ok=%v left=%d", ok, left)
	}
	if ok, _, _ := store.Release(ctx, res, tenant, offer, 0); ok {
		t.Fatal("second release must fail (no double give-back)")
	}
	if ok, _, reason := store.Release(ctx, "", tenant, offer, 100); ok || reason != "RESERVATION_ID_REQUIRED" {
		t.Fatalf("release without id must fail, got ok=%v reason=%s", ok, reason)
	}
}

func TestRedisCommitEndsReservationWithoutReturningStock(t *testing.T) {
	store := testRedis(t)
	ctx := context.Background()
	tenant, offer, res := "t-commit", fmt.Sprintf("offer-%d", os.Getpid()), fmt.Sprintf("c-%d", os.Getpid())
	_ = store.SetStock(ctx, tenant, offer, 4)
	store.Reserve(ctx, res, tenant, offer, 3)

	if ok, left, _ := store.Commit(ctx, res, tenant, offer); !ok || left != 1 {
		t.Fatalf("commit: ok=%v left=%d", ok, left)
	}
	if ok, _, _ := store.Release(ctx, res, tenant, offer, 0); ok {
		t.Fatal("a committed (sold) reservation must not be releasable")
	}
	if ok, _, _ := store.Commit(ctx, res, tenant, offer); ok {
		t.Fatal("second commit must report RESERVATION_NOT_FOUND")
	}
}

func TestRedisRestockIsIdempotent(t *testing.T) {
	store := testRedis(t)
	ctx := context.Background()
	tenant, offer, key := "t-restock", fmt.Sprintf("offer-%d", os.Getpid()), fmt.Sprintf("refund-%d", os.Getpid())
	_ = store.SetStock(ctx, tenant, offer, 0)

	if ok, left, _ := store.Restock(ctx, key, tenant, offer, 2); !ok || left != 2 {
		t.Fatalf("restock: ok=%v left=%d", ok, left)
	}
	if ok, left, reason := store.Restock(ctx, key, tenant, offer, 2); !ok || left != 2 || reason != "IDEMPOTENT_REPLAY" {
		t.Fatalf("replayed restock must not add again: ok=%v left=%d reason=%s", ok, left, reason)
	}
}

func TestRedisAdjustOncePerKeyNeverNegative(t *testing.T) {
	store := testRedis(t)
	ctx := context.Background()
	tenant, offer := fmt.Sprintf("t-adj-%d", os.Getpid()), "s1:SKU-ADJ"
	if ok, _, reason := store.Stock(ctx, tenant, offer); ok || reason != "UNKNOWN_OFFER" {
		t.Fatalf("never stocked must be UNKNOWN_OFFER, got %v %s", ok, reason)
	}
	if ok, rem, _ := store.Adjust(ctx, "a1", tenant, offer, 5); !ok || rem != 5 {
		t.Fatalf("first add: ok=%v rem=%d", ok, rem)
	}
	if ok, rem, reason := store.Adjust(ctx, "a1", tenant, offer, 5); !ok || rem != 5 || reason != "IDEMPOTENT_REPLAY" {
		t.Fatalf("replay must not add again: ok=%v rem=%d reason=%s", ok, rem, reason)
	}
	if ok, rem, reason := store.Adjust(ctx, "a2", tenant, offer, -6); ok || rem != 5 || reason != "INSUFFICIENT_STOCK" {
		t.Fatalf("must not go negative: ok=%v rem=%d reason=%s", ok, rem, reason)
	}
	if ok, rem, _ := store.Adjust(ctx, "a2", tenant, offer, -2); !ok || rem != 3 {
		t.Fatalf("a refused key can be used again: ok=%v rem=%d", ok, rem)
	}
	if ok, rem, _ := store.Stock(ctx, tenant, offer); !ok || rem != 3 {
		t.Fatalf("stock read: %v %d", ok, rem)
	}
}
