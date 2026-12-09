package main

import "testing"

func TestReserveIdempotencyAndRelease(t *testing.T) {
	store := NewStockStore()

	ok, rem, _ := store.Reserve("res-101", "dhakamart", "offer-1", 10)
	if !ok || rem != 990 {
		t.Fatalf("expected reserved=true and rem=990, got ok=%v rem=%d", ok, rem)
	}

	// Duplicate reservationId should not double-deduct stock
	ok, rem, _ = store.Reserve("res-101", "dhakamart", "offer-1", 10)
	if !ok || rem != 990 {
		t.Fatalf("expected idempotent replay with rem=990, got ok=%v rem=%d", ok, rem)
	}

	// Release should restore stock back to 1000
	ok, rem, _ = store.Release("res-101", "dhakamart", "offer-1", 10)
	if !ok || rem != 1000 {
		t.Fatalf("expected release to restore stock to 1000, got ok=%v rem=%d", ok, rem)
	}
}
