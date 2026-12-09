package main

import (
	"context"
	"testing"
)

func TestReserveIdempotencyAndRelease(t *testing.T) {
	ctx := context.Background()
	store := NewMemoryStore()

	ok, rem, _ := store.Reserve(ctx, "res-101", "dhakamart", "offer-1", 10)
	if !ok || rem != 990 {
		t.Fatalf("expected reserved=true and rem=990, got ok=%v rem=%d", ok, rem)
	}

	ok, rem, _ = store.Reserve(ctx, "res-101", "dhakamart", "offer-1", 10)
	if !ok || rem != 990 {
		t.Fatalf("expected idempotent replay with rem=990, got ok=%v rem=%d", ok, rem)
	}

	ok, rem, _ = store.Release(ctx, "res-101", "dhakamart", "offer-1", 10)
	if !ok || rem != 1000 {
		t.Fatalf("expected release to restore stock to 1000, got ok=%v rem=%d", ok, rem)
	}
}
