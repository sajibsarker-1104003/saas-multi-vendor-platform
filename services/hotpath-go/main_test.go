package main

import "testing"

func TestReserveSuccessAndInsufficientStock(t *testing.T) {
	store := NewStockStore()

	ok, rem, reason := store.Reserve("dhakamart", "offer-1", 5)
	if !ok || reason != "" {
		t.Fatalf("expected reservation to succeed, got ok=%v reason=%s", ok, reason)
	}
	if rem != 995 {
		t.Fatalf("expected remaining stock 995, got %d", rem)
	}

	ok, _, reason = store.Reserve("dhakamart", "offer-1", 5000)
	if ok || reason != "INSUFFICIENT_STOCK" {
		t.Fatalf("expected INSUFFICIENT_STOCK, got ok=%v reason=%s", ok, reason)
	}
}
