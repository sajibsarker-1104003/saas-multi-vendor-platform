package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTokenRequiredWhenConfigured(t *testing.T) {
	t.Setenv("HOTPATH_TOKEN", "s3cret")
	h := requireToken(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })

	for _, tc := range []struct {
		header string
		want   int
	}{{"", 401}, {"wrong", 401}, {"s3cret", 200}} {
		req := httptest.NewRequest(http.MethodPost, "/reserve", nil)
		if tc.header != "" {
			req.Header.Set("x-hotpath-token", tc.header)
		}
		rec := httptest.NewRecorder()
		h(rec, req)
		if rec.Code != tc.want {
			t.Fatalf("token %q: want %d, got %d", tc.header, tc.want, rec.Code)
		}
	}
}
