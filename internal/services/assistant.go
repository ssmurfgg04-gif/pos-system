package services

// assistant.go — v1.15 (item 15): a read-only Model Context Protocol (MCP)
// endpoint so an owner can ask an AI assistant ("what is running low?",
// "find yesterday's sale to Wanjiru") about their own shop.
//
// The owner makes a token in Settings and pastes it into their assistant.
// Tokens only read: there is no tool that sells, changes stock, prices or
// settings, and every call is in the audit log. The tool idea follows
// FloCafe's MCP assistant (MIT); NexoPOS's app/Mcp was read for the idea
// only. The JSON-RPC handling here is LedgerPOS's own.

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

const apiTokenMax = 10

type APIToken struct {
	ID         int64  `json:"id"`
	Name       string `json:"name"`
	Prefix     string `json:"prefix"` // the first characters, to tell tokens apart
	CreatedBy  string `json:"createdBy"`
	CreatedAt  string `json:"createdAt"`
	LastUsedAt string `json:"lastUsedAt"`
	Token      string `json:"token,omitempty"` // only once, when made
}

func hashAPIToken(tok string) string {
	h := sha256.Sum256([]byte(tok))
	return hex.EncodeToString(h[:])
}

// APITokenShop reads which shop a token belongs to: "lpk_<shop hex>.<secret>".
// An empty shop part means the till's default shop.
func APITokenShop(tok string) (string, bool) {
	if !strings.HasPrefix(tok, "lpk_") {
		return "", false
	}
	shopHex, secret, ok := strings.Cut(strings.TrimPrefix(tok, "lpk_"), ".")
	if !ok || len(secret) < 32 {
		return "", false
	}
	shop, err := hex.DecodeString(shopHex)
	if err != nil {
		return "", false
	}
	return string(shop), true
}

func (s *Service) CreateAPIToken(userID int64, username, name string) (APIToken, error) {
	name = strings.TrimSpace(name)
	if name == "" || len([]rune(name)) > 40 {
		return APIToken{}, fmt.Errorf("%w: give the token a short name (up to 40 letters), like \"Claude on my laptop\"", ErrInvalidInput)
	}
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM api_tokens WHERE revoked_at = ''`).Scan(&n)
	if n >= apiTokenMax {
		return APIToken{}, fmt.Errorf("%w: a shop can have up to %d assistant tokens; remove one first", ErrInvalidInput, apiTokenMax)
	}
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return APIToken{}, err
	}
	tok := "lpk_" + hex.EncodeToString([]byte(s.shopID)) + "." + hex.EncodeToString(b)
	prefix := tok[:min(len(tok), 12)]
	if _, err := s.db.Exec(s.db.Rebind(`INSERT INTO api_tokens (name, token_hash, prefix, created_by, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?)`),
		name, hashAPIToken(tok), prefix, userID, username, nowStamp()); err != nil {
		return APIToken{}, err
	}
	s.Audit(userID, username, "API_TOKEN_CREATED", "api_token", "", truncStr(name, 80))
	list, err := s.ListAPITokens()
	if err != nil {
		return APIToken{}, err
	}
	for _, t := range list {
		if t.Prefix == prefix && t.Name == name {
			t.Token = tok
			return t, nil
		}
	}
	return APIToken{}, ErrNotFound
}

func (s *Service) ListAPITokens() ([]APIToken, error) {
	rows, err := s.db.Query(`SELECT id, name, prefix, created_by_name, created_at, last_used_at FROM api_tokens WHERE revoked_at = '' ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []APIToken{}
	for rows.Next() {
		var t APIToken
		if err := rows.Scan(&t.ID, &t.Name, &t.Prefix, &t.CreatedBy, &t.CreatedAt, &t.LastUsedAt); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Service) RevokeAPIToken(userID int64, username string, id int64) error {
	res, err := s.db.Exec(s.db.Rebind(`UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at = ''`), nowStamp(), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	s.Audit(userID, username, "API_TOKEN_REVOKED", "api_token", fmt.Sprint(id), "")
	return nil
}

// CheckAPIToken returns the token's name when it is live.
func (s *Service) CheckAPIToken(tok string) (int64, string, bool) {
	if _, ok := APITokenShop(tok); !ok {
		return 0, "", false
	}
	var id int64
	var name string
	if s.db.QueryRow(s.db.Rebind(`SELECT id, name FROM api_tokens WHERE token_hash = ? AND revoked_at = ''`), hashAPIToken(tok)).Scan(&id, &name) != nil {
		return 0, "", false
	}
	s.db.Exec(s.db.Rebind(`UPDATE api_tokens SET last_used_at = ? WHERE id = ?`), nowStamp(), id)
	return id, name, true
}

// ---- tools ----

type MCPTool struct {
	Name        string         `json:"name"`
	Title       string         `json:"title"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
	Annotations map[string]any `json:"annotations"`
}

func obj(props map[string]any, required ...string) map[string]any {
	o := map[string]any{"type": "object", "properties": props, "additionalProperties": false}
	if len(required) > 0 {
		o["required"] = required
	}
	return o
}

var (
	propLimit = map[string]any{"type": "integer", "minimum": 1, "maximum": 50, "description": "How many to return (default 20)."}
	propDate  = func(d string) map[string]any {
		return map[string]any{"type": "string", "pattern": `^\d{4}-\d{2}-\d{2}$`, "description": d}
	}
)

// MCPTools lists what the assistant may ask. All read only.
func MCPTools() []MCPTool {
	ro := map[string]any{"readOnlyHint": true, "destructiveHint": false, "openWorldHint": false}
	return []MCPTool{
		{Name: "low_stock", Title: "Items running low", Annotations: ro,
			Description: "Products whose stock is at or below their low-stock level, lowest first. Quantities are in the product's unit.",
			InputSchema: obj(map[string]any{"limit": propLimit})},
		{Name: "find_product", Title: "Find a product", Annotations: ro,
			Description: "Search products by name, SKU or barcode. Prices are in cents (KES x 100).",
			InputSchema: obj(map[string]any{"query": map[string]any{"type": "string", "minLength": 1, "maxLength": 80}, "limit": propLimit}, "query")},
		{Name: "search_sales", Title: "Search sales", Annotations: ro,
			Description: "Find sales by receipt number or customer name within dates (East Africa time, inclusive). Amounts are in cents.",
			InputSchema: obj(map[string]any{
				"query":  map[string]any{"type": "string", "maxLength": 80, "description": "Receipt number or customer name; empty for all."},
				"from":   propDate("First day, YYYY-MM-DD (default: today)."),
				"to":     propDate("Last day, YYYY-MM-DD (default: same as from)."),
				"status": map[string]any{"type": "string", "enum": []string{"PAID", "PENDING", "VOIDED"}},
				"limit":  propLimit,
			})},
		{Name: "get_sale", Title: "One sale in full", Annotations: ro,
			Description: "The lines and payments of one sale, by its receipt number. Amounts are in cents.",
			InputSchema: obj(map[string]any{"number": map[string]any{"type": "string", "minLength": 1, "maxLength": 40}}, "number")},
		{Name: "sales_summary", Title: "Sales totals", Annotations: ro,
			Description: "Paid sales count and total, takings by payment method, and voids, for a date range (East Africa time, inclusive). Amounts are in cents.",
			InputSchema: obj(map[string]any{"from": propDate("First day (default: today)."), "to": propDate("Last day (default: same as from).")})},
	}
}

// CallMCPTool runs one tool. Errors are shown to the assistant as text.
func (s *Service) CallMCPTool(name string, raw json.RawMessage) (any, error) {
	var a struct {
		Query  string `json:"query"`
		Limit  int    `json:"limit"`
		From   string `json:"from"`
		To     string `json:"to"`
		Status string `json:"status"`
		Number string `json:"number"`
	}
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, fmt.Errorf("the arguments are not valid JSON for %s", name)
		}
	}
	if a.Limit <= 0 || a.Limit > 50 {
		a.Limit = 20
	}
	a.Query = strings.TrimSpace(a.Query)
	if len(a.Query) > 80 {
		a.Query = a.Query[:80]
	}
	switch name {
	case "low_stock":
		return s.mcpLowStock(a.Limit)
	case "find_product":
		if a.Query == "" {
			return nil, fmt.Errorf("query is required")
		}
		return s.mcpFindProduct(a.Query, a.Limit)
	case "search_sales":
		from, to, err := mcpRange(a.From, a.To)
		if err != nil {
			return nil, err
		}
		if a.Status != "" && a.Status != "PAID" && a.Status != "PENDING" && a.Status != "VOIDED" {
			return nil, fmt.Errorf("status must be PAID, PENDING or VOIDED")
		}
		return s.mcpSearchSales(a.Query, from, to, a.Status, a.Limit)
	case "get_sale":
		n := strings.TrimSpace(a.Number)
		if n == "" {
			return nil, fmt.Errorf("number is required")
		}
		var id int64
		if s.db.QueryRow(s.db.Rebind(`SELECT id FROM orders WHERE number = ?`), n).Scan(&id) != nil {
			return nil, fmt.Errorf("no sale with number %s", n)
		}
		o, err := s.GetOrder(id)
		if err != nil {
			return nil, err
		}
		return webhookOrderData(o), nil
	case "sales_summary":
		from, to, err := mcpRange(a.From, a.To)
		if err != nil {
			return nil, err
		}
		return s.mcpSummary(from, to)
	}
	return nil, fmt.Errorf("unknown tool %s", name)
}

// mcpRange turns inclusive EAT days into the UTC stamp window.
func mcpRange(from, to string) (string, string, error) {
	if from == "" {
		from = eatToday()
	}
	if to == "" {
		to = from
	}
	f, err1 := time.ParseInLocation("2006-01-02", from, eastAfrica)
	t, err2 := time.ParseInLocation("2006-01-02", to, eastAfrica)
	if err1 != nil || err2 != nil {
		return "", "", fmt.Errorf("dates are YYYY-MM-DD")
	}
	if t.Before(f) {
		return "", "", fmt.Errorf("the last day is before the first day")
	}
	if t.Sub(f) > 366*24*time.Hour {
		return "", "", fmt.Errorf("ask for a year at most")
	}
	return eatStamp(f), eatStamp(t.AddDate(0, 0, 1)), nil
}

func milliUnits(m int64) float64 { return float64(m) / 1000 }

func (s *Service) mcpLowStock(limit int) (any, error) {
	def := int64(s.settings.GetInt("low_stock_threshold", 5))
	rows, err := s.db.Query(s.db.Rebind(`SELECT name, sku, COALESCE(unit,''), stock_qty_milli,
                CASE WHEN COALESCE(low_stock_units,0) > 0 THEN low_stock_units ELSE ? END AS lim
                FROM products WHERE track_stock = 1 AND is_active = 1
                  AND stock_qty_milli <= 1000 * (CASE WHEN COALESCE(low_stock_units,0) > 0 THEN low_stock_units ELSE ? END)
                ORDER BY stock_qty_milli, name LIMIT `+fmt.Sprint(limit)), def, def)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var name, sku, unit string
		var milli, lim int64
		if err := rows.Scan(&name, &sku, &unit, &milli, &lim); err != nil {
			return nil, err
		}
		items = append(items, map[string]any{"name": name, "sku": sku, "unit": unit, "inStock": milliUnits(milli), "lowStockAt": lim})
	}
	return map[string]any{"count": len(items), "items": items}, rows.Err()
}

func (s *Service) mcpFindProduct(q string, limit int) (any, error) {
	like := "%" + strings.ToLower(q) + "%"
	rows, err := s.db.Query(s.db.Rebind(`SELECT name, sku, COALESCE(barcode,''), COALESCE(unit,''), price_cents, stock_qty_milli, COALESCE(track_stock,1), COALESCE(is_active,1)
                FROM products WHERE LOWER(name) LIKE ? OR LOWER(sku) LIKE ? OR barcode = ?
                ORDER BY is_active DESC, name LIMIT `+fmt.Sprint(limit)), like, like, q)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var name, sku, bc, unit string
		var price, milli int64
		var track, active int
		if err := rows.Scan(&name, &sku, &bc, &unit, &price, &milli, &track, &active); err != nil {
			return nil, err
		}
		it := map[string]any{"name": name, "sku": sku, "barcode": bc, "unit": unit, "priceCents": price, "active": active == 1}
		if track == 1 {
			it["inStock"] = milliUnits(milli)
		}
		items = append(items, it)
	}
	return map[string]any{"count": len(items), "items": items}, rows.Err()
}

func (s *Service) mcpSearchSales(q, from, to, status string, limit int) (any, error) {
	where := `created_at >= ? AND created_at < ?`
	args := []any{from, to}
	if status != "" {
		where += ` AND status = ?`
		args = append(args, status)
	}
	if q != "" {
		where += ` AND (number = ? OR LOWER(COALESCE(customer_name,'')) LIKE ?)`
		args = append(args, q, "%"+strings.ToLower(q)+"%")
	}
	rows, err := s.db.Query(s.db.Rebind(`SELECT number, status, total_cents, COALESCE(customer_name,''), created_at
                FROM orders WHERE `+where+` ORDER BY created_at DESC LIMIT `+fmt.Sprint(limit)), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var num, st, cust, at string
		var total int64
		if err := rows.Scan(&num, &st, &total, &cust, &at); err != nil {
			return nil, err
		}
		items = append(items, map[string]any{"number": num, "status": st, "totalCents": total, "customerName": cust, "createdAt": at})
	}
	return map[string]any{"count": len(items), "sales": items}, rows.Err()
}

func (s *Service) mcpSummary(from, to string) (any, error) {
	var count int
	var total int64
	if err := s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*), COALESCE(SUM(total_cents),0) FROM orders WHERE status = 'PAID' AND created_at >= ? AND created_at < ?`),
		from, to).Scan(&count, &total); err != nil {
		return nil, err
	}
	var voids int
	s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM orders WHERE status = 'VOIDED' AND created_at >= ? AND created_at < ?`), from, to).Scan(&voids)
	rows, err := s.db.Query(s.db.Rebind(`SELECT p.method, COALESCE(SUM(p.amount_cents),0) FROM payments p JOIN orders o ON o.id = p.order_id
                WHERE p.status = 'COMPLETED' AND o.status = 'PAID' AND o.created_at >= ? AND o.created_at < ? GROUP BY p.method ORDER BY p.method`), from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	by := map[string]int64{}
	for rows.Next() {
		var m string
		var c int64
		if err := rows.Scan(&m, &c); err != nil {
			return nil, err
		}
		by[m] = c
	}
	return map[string]any{"paidSales": count, "totalCents": total, "byMethodCents": by, "voided": voids}, rows.Err()
}
