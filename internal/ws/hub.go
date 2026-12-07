// Package ws is a minimal broadcast hub. Clients authenticate with their
// JWT as the first message; the server pushes JSON events
// ({"type":"ORDER_PAID","data":{...}}) to all authenticated clients.
package ws

import (
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"posapp/internal/auth"
)

type Client struct {
	conn   *websocket.Conn
	send   chan []byte
	shopID string // from the auth token; "" = legacy/global watcher
	token  string // re-checked on every keepalive tick (L1)
}

// Authorizer validates a session token the way the HTTP API does (user
// still active, session not killed by a password change) and returns the
// token's shop. Without one the hub only checks the signature.
type Authorizer func(token string) (shopID string, err error)

// writeWait bounds each socket write so one stuck client cannot pin its
// write pump forever (the server's WriteTimeout is lifted for /ws).
const writeWait = 10 * time.Second

// keepalive is the ping and session re-check cadence (tests shorten it).
var keepalive = 30 * time.Second

type Hub struct {
	mu         sync.RWMutex
	clients    map[*Client]bool
	upgrader   websocket.Upgrader
	secretFn   func() []byte
	authorize  Authorizer
	register   chan *Client
	unregister chan *Client
}

func NewHub(secretFn func() []byte) *Hub {
	return &Hub{
		clients:    map[*Client]bool{},
		secretFn:   secretFn,
		register:   make(chan *Client, 8),
		unregister: make(chan *Client, 8),
		upgrader: websocket.Upgrader{
			ReadBufferSize:  1024,
			WriteBufferSize: 1024,
			CheckOrigin:     func(r *http.Request) bool { return true }, // LAN appliance
		},
	}
}

// SetAuthorizer installs the full session check used on connect and on
// every keepalive tick. Call before serving.
func (h *Hub) SetAuthorizer(a Authorizer) { h.authorize = a }

// checkToken returns the token's shop when the session is still valid.
func (h *Hub) checkToken(token string) (string, error) {
	if h.authorize != nil {
		return h.authorize(token)
	}
	_, shopID, _, err := auth.ParseToken(h.secretFn(), token)
	return shopID, err
}

// Run drives the hub lifecycle.
func (h *Hub) Run() {
	for {
		select {
		case c := <-h.register:
			h.mu.Lock()
			h.clients[c] = true
			h.mu.Unlock()
		case c := <-h.unregister:
			h.mu.Lock()
			if _, ok := h.clients[c]; ok {
				delete(h.clients, c)
				close(c.send)
			}
			h.mu.Unlock()
		}
	}
}

// BroadcastJSON pushes an event to every connected client.
func (h *Hub) BroadcastJSON(eventType string, data any) {
	h.broadcast(eventType, data, "")
}

// BroadcastJSONForShop pushes an event only to clients authenticated for
// the given shop. A shop's orders never leak to another shop's screen —
// every multi-store box shares one hub, so routing happens here. Events
// with an empty shopID stay global (system-wide notices).
func (h *Hub) BroadcastJSONForShop(eventType string, data any, shopID string) {
	h.broadcast(eventType, data, shopID)
}

func (h *Hub) broadcast(eventType string, data any, shopID string) {
	msg := struct {
		Type string `json:"type"`
		Data any    `json:"data"`
	}{Type: eventType, Data: data}
	b, err := json.Marshal(msg)
	if err != nil {
		return
	}
	h.mu.RLock()
	targets := make([]*Client, 0, len(h.clients))
	for c := range h.clients {
		// Shop-scoped events go only to that shop's clients. Unscoped
		// events (shopID "") stay global, as before.
		if shopID != "" && c.shopID != "" && c.shopID != shopID {
			continue
		}
		targets = append(targets, c)
	}
	h.mu.RUnlock()
	for _, c := range targets {
		select {
		case c.send <- b:
		default: // slow client — drop it without blocking the caller
			// BroadcastJSON runs on request paths (post-checkout), so a
			// blocking send here could stall a checkout if the Run loop
			// were ever backed up. The next BroadcastJSON re-checks the
			// map; a stale drop is a safe no-op.
			go func(c *Client) {
				select {
				case h.unregister <- c:
				default:
					c.conn.Close()
				}
			}(c)
		}
	}
}

// ServeHTTP upgrades, authenticates via first message, then pumps.
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	conn, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	client := &Client{conn: conn, send: make(chan []byte, 32)}

	// Auth handshake: first message must be {"token":"..."}. The socket is
	// reachable before sign-in, so keep what an anonymous peer can make us
	// read tiny and short-lived.
	conn.SetReadLimit(4096)
	conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	_, raw, err := conn.ReadMessage()
	if err != nil {
		conn.Close()
		return
	}
	var hs struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(raw, &hs); err != nil || hs.Token == "" {
		conn.WriteJSON(map[string]string{"type": "ERROR", "data": "auth required"})
		conn.Close()
		return
	}
	// Hub is box-shared: any valid token authenticates, but the token's
	// shop claim scopes which broadcasts this client receives — a till
	// signed into shop A never sees shop B's events.
	tokenShop, err := h.checkToken(hs.Token)
	if err != nil {
		conn.WriteJSON(map[string]string{"type": "ERROR", "data": "invalid token"})
		conn.Close()
		return
	}
	client.shopID = tokenShop
	client.token = hs.Token
	conn.SetReadDeadline(time.Now().Add(90 * time.Second))
	conn.SetPongHandler(func(string) error {
		conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		return nil
	})

	h.register <- client
	go h.writePump(client)
	h.readPump(client)
}

func (h *Hub) readPump(c *Client) {
	defer func() {
		h.unregister <- c
		c.conn.Close()
	}()
	for {
		if _, _, err := c.conn.ReadMessage(); err != nil {
			return
		}
	}
}

func (h *Hub) writePump(c *Client) {
	ticker := time.NewTicker(keepalive)
	defer func() {
		ticker.Stop()
		c.conn.Close()
	}()
	for {
		select {
		case msg, ok := <-c.send:
			if !ok {
				return
			}
			c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.TextMessage, msg); err != nil {
				return
			}
		case <-ticker.C:
			// A deactivated user, or a session killed by a password
			// change, stops receiving live events within one tick (L1).
			c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if _, err := h.checkToken(c.token); err != nil {
				c.conn.WriteJSON(map[string]string{"type": "ERROR", "data": "session ended"})
				return
			}
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}
