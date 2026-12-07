package ws

import (
	"errors"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// L1: a session revoked while the socket is open stops receiving events
// on the next keepalive tick.
func TestHubDropsSessionRevokedWhileConnected(t *testing.T) {
	old := keepalive
	keepalive = 50 * time.Millisecond
	defer func() { keepalive = old }()

	var revoked atomic.Bool
	h := NewHub(func() []byte { return nil })
	h.SetAuthorizer(func(token string) (string, error) {
		if token != "good" || revoked.Load() {
			return "", errors.New("account unavailable")
		}
		return "shop1", nil
	})
	go h.Run()
	srv := httptest.NewServer(h)
	defer srv.Close()

	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if err := c.WriteJSON(map[string]string{"token": "good"}); err != nil {
		t.Fatal(err)
	}
	// Still authorised: pings (handled internally) but no ERROR frame.
	c.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	if _, msg, err := c.ReadMessage(); err == nil {
		t.Fatalf("unexpected frame while authorised: %s", msg)
	}
	c.Close()

	c, _, err = websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.WriteJSON(map[string]string{"token": "good"})
	time.Sleep(20 * time.Millisecond)
	revoked.Store(true)
	c.SetReadDeadline(time.Now().Add(2 * time.Second))
	var m map[string]string
	if err := c.ReadJSON(&m); err != nil || m["type"] != "ERROR" {
		t.Fatalf("revoked session: want ERROR frame, got %v err=%v", m, err)
	}
	if _, _, err := c.ReadMessage(); err == nil {
		t.Fatal("socket must close after the session ends")
	}
}
