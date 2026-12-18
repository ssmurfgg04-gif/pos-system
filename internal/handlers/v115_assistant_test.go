package handlers_test

// v115_assistant_test.go — item 15 over HTTP: owner-only settings routes,
// and the read-only MCP endpoint's token, origin and JSON-RPC rules.

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func mcpCall(t *testing.T, engine *gin.Engine, token, origin string, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("POST", "/api/mcp", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)
	return w
}

func TestAssistantEndpointReadOnlyAndTokenGated(t *testing.T) {
	engine, admin, cashier, _ := newTestServer(t)

	if w := do(t, engine, "POST", "/api/v1/api-tokens", cashier, map[string]any{"name": "x"}); w.Code != http.StatusForbidden {
		t.Fatalf("cashier made a token: %d", w.Code)
	}
	w := do(t, engine, "POST", "/api/v1/api-tokens", admin, map[string]any{"name": "Claude on my laptop"})
	if w.Code != 200 {
		t.Fatalf("create token: %d %s", w.Code, w.Body.String())
	}
	tok := decode(t, w)["data"].(map[string]any)["token"].(string)

	initMsg := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}`
	if w := mcpCall(t, engine, "", "", initMsg); w.Code != http.StatusUnauthorized || w.Header().Get("WWW-Authenticate") == "" {
		t.Fatalf("no token: %d", w.Code)
	}
	if w := mcpCall(t, engine, admin, "", initMsg); w.Code != http.StatusUnauthorized {
		t.Fatalf("a staff session must not open the assistant endpoint: %d", w.Code)
	}
	if w := mcpCall(t, engine, tok, "https://evil.example", initMsg); w.Code != http.StatusForbidden {
		t.Fatalf("a browser page from another site got in: %d", w.Code)
	}

	w = mcpCall(t, engine, tok, "", initMsg)
	var res struct {
		Result map[string]any `json:"result"`
		Error  map[string]any `json:"error"`
	}
	json.Unmarshal(w.Body.Bytes(), &res)
	if w.Code != 200 || res.Result["protocolVersion"] != "2025-06-18" {
		t.Fatalf("initialize: %d %s", w.Code, w.Body.String())
	}
	if w := mcpCall(t, engine, tok, "", `{"jsonrpc":"2.0","method":"notifications/initialized"}`); w.Code != http.StatusAccepted {
		t.Fatalf("notification: %d", w.Code)
	}

	w = mcpCall(t, engine, tok, "", `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)
	res.Result, res.Error = nil, nil
	json.Unmarshal(w.Body.Bytes(), &res)
	tools, _ := res.Result["tools"].([]any)
	if len(tools) != 5 {
		t.Fatalf("tools/list: %s", w.Body.String())
	}
	for _, x := range tools {
		name := x.(map[string]any)["name"].(string)
		for _, bad := range []string{"create", "update", "delete", "sell", "void", "set"} {
			if strings.Contains(name, bad) {
				t.Fatalf("tool %s writes", name)
			}
		}
	}

	w = mcpCall(t, engine, tok, "", `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"low_stock","arguments":{}}}`)
	res.Result, res.Error = nil, nil
	json.Unmarshal(w.Body.Bytes(), &res)
	if res.Result["isError"] != false || res.Result["content"] == nil {
		t.Fatalf("low_stock: %s", w.Body.String())
	}
	w = mcpCall(t, engine, tok, "", `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"find_product","arguments":{}}}`)
	res.Result, res.Error = nil, nil
	json.Unmarshal(w.Body.Bytes(), &res)
	if res.Result["isError"] != true {
		t.Fatalf("a tool error must come back as isError: %s", w.Body.String())
	}
	for body, code := range map[string]float64{
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"void_sale","arguments":{}}}`: -32602,
		`{"jsonrpc":"2.0","id":6,"method":"resources/write"}`:                                         -32601,
		`[{"jsonrpc":"2.0","id":7,"method":"ping"}]`:                                                  -32600,
		`not json`: -32600,
	} {
		w := mcpCall(t, engine, tok, "", body)
		res.Result, res.Error = nil, nil
		json.Unmarshal(w.Body.Bytes(), &res)
		if res.Error == nil || res.Error["code"].(float64) != code {
			t.Fatalf("%s → %s", body, w.Body.String())
		}
	}

	if w := do(t, engine, "GET", "/api/mcp", "", nil); w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET /api/mcp: %d", w.Code)
	}

	list := do(t, engine, "GET", "/api/v1/api-tokens", admin, nil)
	items := decode(t, list)["data"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["token"] != nil {
		t.Fatalf("token list leaks the token: %s", list.Body.String())
	}
	id := int(items[0].(map[string]any)["id"].(float64))
	if w := do(t, engine, "DELETE", "/api/v1/api-tokens/"+strconv.Itoa(id), admin, nil); w.Code != 200 {
		t.Fatalf("revoke: %d", w.Code)
	}
	if w := mcpCall(t, engine, tok, "", initMsg); w.Code != http.StatusUnauthorized {
		t.Fatalf("a removed token still works: %d", w.Code)
	}
}

func TestWebhookSettingsOwnerOnly(t *testing.T) {
	engine, admin, cashier, _ := newTestServer(t)
	body := map[string]any{"url": "https://addon.example.com/hook", "events": []string{"sale.completed"}}
	if w := do(t, engine, "POST", "/api/v1/webhooks", cashier, body); w.Code != http.StatusForbidden {
		t.Fatalf("cashier added a webhook: %d", w.Code)
	}
	w := do(t, engine, "POST", "/api/v1/webhooks", admin, body)
	if w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	if s, _ := decode(t, w)["data"].(map[string]any)["secret"].(string); !strings.HasPrefix(s, "whsec_") {
		t.Fatal("the signing secret is shown once on create")
	}
	if w := do(t, engine, "POST", "/api/v1/webhooks", admin, map[string]any{"url": "http://addon.example.com/h", "events": []string{"sale.completed"}}); w.Code != http.StatusBadRequest {
		t.Fatalf("plain http to the internet accepted: %d", w.Code)
	}
	list := do(t, engine, "GET", "/api/v1/webhooks", admin, nil)
	if strings.Contains(list.Body.String(), "whsec_") {
		t.Fatal("the list must not show the secret")
	}
}
