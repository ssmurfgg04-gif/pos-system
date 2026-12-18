package services

// v115_webhooks_test.go — item 15: signed add-on webhooks and the
// read-only assistant tools.

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestWebhookAddressRules(t *testing.T) {
	for _, ok := range []string{"https://addon.example.com/hook", "http://192.168.1.20:8080/x", "http://127.0.0.1:9000/", "http://localhost/h"} {
		if err := webhookURLOK(ok); err != nil {
			t.Fatalf("%s refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"http://addon.example.com/hook", "ftp://x.example.com", "https://user:pw@x.example.com", "addon.example.com", "", "http://8.8.8.8/x"} {
		if webhookURLOK(bad) == nil {
			t.Fatalf("%q should be refused", bad)
		}
	}
	if _, err := cleanWebhookEvents([]string{"sale.completed", "nope"}); err == nil {
		t.Fatal("unknown event accepted")
	}
	if ev, _ := cleanWebhookEvents([]string{"stock.low", "sale.completed", "stock.low"}); strings.Join(ev, ",") != "sale.completed,stock.low" {
		t.Fatalf("events = %v", ev)
	}
}

func TestWebhookSignatureChecks(t *testing.T) {
	body := []byte(`{"event":"sale.completed"}`)
	now := time.Now()
	h := SignWebhook("whsec_x", now.Unix(), body)
	if !VerifyWebhookSignature("whsec_x", h, body, now, 5*time.Minute) {
		t.Fatal("own signature must verify")
	}
	if VerifyWebhookSignature("whsec_y", h, body, now, 5*time.Minute) {
		t.Fatal("wrong secret must fail")
	}
	if VerifyWebhookSignature("whsec_x", h, []byte(`{"event":"sale.voided"}`), now, 5*time.Minute) {
		t.Fatal("changed body must fail")
	}
	if VerifyWebhookSignature("whsec_x", h, body, now.Add(10*time.Minute), 5*time.Minute) {
		t.Fatal("an old delivery replayed must fail")
	}
	if webhookBackoff(1) != 30*time.Second || webhookBackoff(3) != 2*time.Minute || webhookBackoff(30) != 6*time.Hour {
		t.Fatal("backoff steps changed")
	}
}

type hookCatcher struct {
	mu     sync.Mutex
	status int
	got    []*http.Request
	bodies [][]byte
}

func (h *hookCatcher) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.got = append(h.got, r)
	h.bodies = append(h.bodies, b)
	w.WriteHeader(h.status)
}

func seedPaidOrder(t *testing.T, s *Service, number, paidAt string) int64 {
	t.Helper()
	cashier := seedCashierOnce(t, s)
	res, err := s.db.Exec(s.db.Rebind(`INSERT INTO orders (number, status, subtotal_cents, total_cents, cashier_id, client_uuid, customer_name, created_at, paid_at)
                VALUES (?, 'PAID', 50000, 50000, ?, ?, 'Wanjiru', ?, ?)`), number, cashier, "uuid-"+number, paidAt, paidAt)
	if err != nil {
		t.Fatalf("seed order: %v", err)
	}
	id, _ := res.LastInsertId()
	s.db.Exec(s.db.Rebind(`INSERT INTO payments (order_id, method, amount_cents, status, created_at) VALUES (?, 'cash', 50000, 'COMPLETED', ?)`), id, paidAt)
	return id
}

func TestWebhookSignedDeliveryAndRetry(t *testing.T) {
	s := newSyncTestService(t)
	catch := &hookCatcher{status: 200}
	srv := httptest.NewServer(catch)
	defer srv.Close()

	old := seedPaidOrder(t, s, "ORD-OLD", "2026-01-02T10:00:00.000Z") // before the webhook existed
	w, err := s.CreateWebhook(1, "owner", WebhookRequest{URL: srv.URL + "/hook", Events: []string{WebhookSaleCompleted}})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if !strings.HasPrefix(w.SecretShown, "whsec_") {
		t.Fatalf("secret not shown once: %q", w.SecretShown)
	}
	list, _ := s.ListWebhooks()
	if len(list) != 1 || list[0].SecretShown != "" {
		t.Fatal("the secret must not come back in the list")
	}

	time.Sleep(2 * time.Millisecond)
	id := seedPaidOrder(t, s, "ORD-WH1", nowStamp())
	s.webhookSale(id)
	s.webhookSale(id)         // re-emitted: still one delivery
	s.webhookSale(old)        // a backfill of an older sale reaches no new webhook
	s.webhookVoid(id, "test") // not asked for

	if n := s.DeliverWebhooks(context.Background()); n != 1 {
		t.Fatalf("sent %d, want 1", n)
	}
	if len(catch.got) != 1 {
		t.Fatalf("add-on got %d requests", len(catch.got))
	}
	r := catch.got[0]
	if r.Header.Get("LedgerPOS-Event") != WebhookSaleCompleted {
		t.Fatalf("event header %q", r.Header.Get("LedgerPOS-Event"))
	}
	if !VerifyWebhookSignature(w.SecretShown, r.Header.Get("LedgerPOS-Signature"), catch.bodies[0], time.Now(), 5*time.Minute) {
		t.Fatal("delivery signature does not verify with the shown secret")
	}
	var body struct {
		Event string         `json:"event"`
		Ref   string         `json:"ref"`
		Data  map[string]any `json:"data"`
	}
	json.Unmarshal(catch.bodies[0], &body)
	if body.Ref != "ORD-WH1" || body.Data["totalCents"].(float64) != 50000 || body.Data["customerName"] != "Wanjiru" {
		t.Fatalf("body = %s", catch.bodies[0])
	}
	if s.DeliverWebhooks(context.Background()) != 0 {
		t.Fatal("a sent delivery must not go twice")
	}

	// The add-on is down: the delivery waits and is retried later.
	catch.status = 500
	id2 := seedPaidOrder(t, s, "ORD-WH2", nowStamp())
	s.webhookSale(id2)
	if s.DeliverWebhooks(context.Background()) != 0 {
		t.Fatal("a 500 is not a delivery")
	}
	var status, next string
	var attempts int
	s.db.QueryRow(`SELECT status, attempts, next_at FROM webhook_deliveries WHERE ref = 'ORD-WH2'`).Scan(&status, &attempts, &next)
	if status != "PENDING" || attempts != 1 || next <= nowStamp() {
		t.Fatalf("after a failure: %s %d %s", status, attempts, next)
	}
	list, _ = s.ListWebhooks()
	if list[0].LastStatus != "failing" || list[0].Pending != 1 {
		t.Fatalf("webhook state %+v", list[0])
	}
	// Due again: the add-on is back.
	catch.status = 204
	s.db.Exec(`UPDATE webhook_deliveries SET next_at = '2000-01-01T00:00:00.000Z' WHERE ref = 'ORD-WH2'`)
	if s.DeliverWebhooks(context.Background()) != 1 {
		t.Fatal("retry did not send")
	}

	// A paused webhook queues nothing; a removed one takes its outbox.
	off := false
	if _, err := s.UpdateWebhook(1, "owner", w.ID, WebhookRequest{Active: &off}); err != nil {
		t.Fatal(err)
	}
	s.webhookSale(seedPaidOrder(t, s, "ORD-WH3", nowStamp()))
	var queued int
	s.db.QueryRow(`SELECT COUNT(*) FROM webhook_deliveries WHERE ref = 'ORD-WH3'`).Scan(&queued)
	if queued != 0 {
		t.Fatal("a paused webhook must not queue")
	}
	if err := s.DeleteWebhook(1, "owner", w.ID); err != nil {
		t.Fatal(err)
	}
	s.db.QueryRow(`SELECT COUNT(*) FROM webhook_deliveries`).Scan(&queued)
	if queued != 0 {
		t.Fatal("deleting a webhook leaves its deliveries")
	}
}

func TestWebhookStockLowOncePerCrossing(t *testing.T) {
	s := newSyncTestService(t)
	if _, err := s.CreateWebhook(1, "owner", WebhookRequest{URL: "https://addon.example.com/h", Events: []string{WebhookStockLow}}); err != nil {
		t.Fatal(err)
	}
	s.db.Exec(`INSERT INTO products (sku, name, category_id, price_cents, stock_qty_milli, low_stock_units) VALUES ('SUGAR1', 'Sugar 1kg', 1, 16000, 4000, 5)`)
	s.webhookStockAfter("SUGAR1", -2000) // 6 → 4, crossed 5
	s.webhookStockAfter("SUGAR1", -1000) // was already low
	s.webhookStockAfter("SUGAR1", 3000)  // a delivery in
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM webhook_deliveries WHERE event = 'stock.low'`).Scan(&n)
	if n != 1 {
		t.Fatalf("stock.low queued %d times", n)
	}
}

func TestAssistantTokensAndTools(t *testing.T) {
	s := newSyncTestService(t)
	tok, err := s.CreateAPIToken(1, "owner", "Claude on my laptop")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(tok.Token, "lpk_") {
		t.Fatalf("token %q", tok.Token)
	}
	if _, ok := APITokenShop(tok.Token); !ok {
		t.Fatal("own token does not parse")
	}
	if _, _, live := s.CheckAPIToken(tok.Token); !live {
		t.Fatal("new token not live")
	}
	if _, _, live := s.CheckAPIToken(tok.Token + "x"); live {
		t.Fatal("a wrong token passed")
	}
	if _, err := s.CreateAPIToken(1, "owner", "  "); err == nil {
		t.Fatal("a token needs a name")
	}

	s.db.Exec(`INSERT INTO products (sku, name, category_id, price_cents, stock_qty_milli, low_stock_units, barcode) VALUES ('MAIZE2', 'Maize flour 2kg', 1, 21000, 3000, 5, '6161100000011')`)
	s.db.Exec(`INSERT INTO products (sku, name, category_id, price_cents, stock_qty_milli, low_stock_units) VALUES ('RICE1', 'Rice 1kg', 1, 18000, 40000, 5)`)
	seedPaidOrder(t, s, "ORD-A1", nowStamp())

	low, err := s.CallMCPTool("low_stock", nil)
	if err != nil {
		t.Fatal(err)
	}
	lb, _ := json.Marshal(low)
	if !strings.Contains(string(lb), "MAIZE2") || strings.Contains(string(lb), "RICE1") {
		t.Fatalf("low_stock = %s", lb)
	}
	found, _ := s.CallMCPTool("find_product", json.RawMessage(`{"query":"6161100000011"}`))
	fb, _ := json.Marshal(found)
	if !strings.Contains(string(fb), "Maize flour") {
		t.Fatalf("find_product = %s", fb)
	}
	sum, err := s.CallMCPTool("sales_summary", nil)
	if err != nil {
		t.Fatal(err)
	}
	if m := sum.(map[string]any); m["paidSales"].(int) != 1 || m["totalCents"].(int64) != 50000 {
		t.Fatalf("summary = %v", m)
	}
	sales, _ := s.CallMCPTool("search_sales", json.RawMessage(`{"query":"wanjiru"}`))
	sb, _ := json.Marshal(sales)
	if !strings.Contains(string(sb), "ORD-A1") {
		t.Fatalf("search_sales = %s", sb)
	}
	if _, err := s.CallMCPTool("get_sale", json.RawMessage(`{"number":"ORD-A1"}`)); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []struct{ tool, args string }{
		{"get_sale", `{"number":"NOPE"}`},
		{"find_product", `{}`},
		{"search_sales", `{"from":"18-12-2026"}`},
		{"search_sales", `{"from":"2026-12-10","to":"2026-12-01"}`},
		{"search_sales", `{"status":"DELETED"}`},
		{"sell_something", `{}`},
	} {
		if _, err := s.CallMCPTool(bad.tool, json.RawMessage(bad.args)); err == nil {
			t.Fatalf("%s %s should fail", bad.tool, bad.args)
		}
	}
	for _, tool := range MCPTools() {
		if tool.Annotations["readOnlyHint"] != true {
			t.Fatalf("%s is not marked read-only", tool.Name)
		}
	}

	list, _ := s.ListAPITokens()
	if len(list) != 1 || list[0].Token != "" || list[0].LastUsedAt == "" {
		t.Fatalf("token list %+v", list)
	}
	if err := s.RevokeAPIToken(1, "owner", list[0].ID); err != nil {
		t.Fatal(err)
	}
	if _, _, live := s.CheckAPIToken(tok.Token); live {
		t.Fatal("a removed token still works")
	}
}
