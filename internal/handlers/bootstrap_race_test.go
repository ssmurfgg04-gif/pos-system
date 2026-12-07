package handlers_test

import "testing"

// L2: concurrent first-run requests create exactly one owner — the
// "no active user" check is part of the insert, not a separate read.
func TestBootstrapConcurrentCreatesOneOwner(t *testing.T) {
	engine := newFreshEngine(t)
	const n = 6
	codes := make(chan int, n)
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		go func(i int) {
			<-start
			codes <- postJSON(t, engine, "/api/v1/auth/bootstrap", map[string]any{
				"username": "owner" + string(rune('a'+i)), "password": "strong-pass-1",
			}).Code
		}(i)
	}
	close(start)
	created := 0
	for i := 0; i < n; i++ {
		if c := <-codes; c == 201 {
			created++
		} else if c != 409 {
			t.Errorf("unexpected status %d", c)
		}
	}
	if created != 1 {
		t.Fatalf("concurrent bootstrap created %d owners, want exactly 1", created)
	}
}
