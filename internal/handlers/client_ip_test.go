package handlers_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"
)

// M4 (end to end through router.New): rotating X-Forwarded-For must not
// mint fresh per-IP login buckets.
func TestLoginIPLimiterIgnoresForwardedFor(t *testing.T) {
	engine := newTestEngine(t)
	last := 0
	for i := 0; i < 32; i++ {
		body, _ := json.Marshal(map[string]string{"username": fmt.Sprintf("nobody%d", i), "password": "x"})
		req := httptest.NewRequest("POST", "/api/v1/auth/login", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Forwarded-For", fmt.Sprintf("10.0.%d.%d", i/250, i%250+1))
		w := httptest.NewRecorder()
		engine.ServeHTTP(w, req)
		last = w.Code
	}
	if last != 429 {
		t.Fatalf("32 logins from one peer with rotating X-Forwarded-For: last status %d, want 429", last)
	}
}
