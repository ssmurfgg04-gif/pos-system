package services

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"posapp/internal/auth"
	"posapp/internal/models"
)

// OrderFilter narrows ListOrders.
type OrderFilter struct {
	Status  string // PENDING | PAID | VOIDED | ""
	Search  string // order number, customer, receipt, phone
	Cashier int64  // 0 = all (ignored for callers without orders.view.all)
	From    string // YYYY-MM-DD inclusive (optional)
	To      string // YYYY-MM-DD inclusive (optional)
	Limit   int
	Offset  int
}

// canViewAllOrders reports whether p may browse the WHOLE store's sale
// records (every till, every cashier). Everyone else is scoped to their
// own sales — v19 rule: only Admin/Owner browse individual sale records;
// staff keep operational visibility of their own work.
func canViewAllOrders(p *auth.Principal) bool { return p != nil && p.Can("orders.view.all") }

// orderBroadcastPayload is the REDACTED order event pushed over the shop
// WebSocket. Full order objects are never broadcast: WS clients include
// every logged-in device in the shop, and sale details must not leak to
// staff without orders.view.all. Clients needing detail call the scoped
// REST API.
func orderBroadcastPayload(o *models.Order) map[string]any {
	return map[string]any{
		"id": o.ID, "number": o.Number, "status": o.Status,
		"cashierName": o.CashierName, "deviceId": o.DeviceID,
	}
}

// ListOrders returns enriched orders.
//
// DEADLOCK DISCIPLINE: the settings reads (tax/currency are display-only and
// not needed here) and all enrichment happen AFTER the main rows are fully
// collected and closed. No query ever runs while rows are open.
func (s *Service) ListOrders(f OrderFilter, p *auth.Principal) ([]models.Order, error) {
	q := strings.Builder{}
	q.WriteString(`
                SELECT o.id, o.number, o.status, o.subtotal_cents, o.tax_cents, o.total_cents,
                        COALESCE(o.tax_percent,16), COALESCE(o.tax_included,1),
                        COALESCE(o.discount_cents,0), COALESCE(o.discount_label,''), COALESCE(o.points_redeemed,0),
                        o.cashier_id, COALESCE(NULLIF(o.cashier_name,''), NULLIF(u.full_name,''), u.username, ''), COALESCE(o.customer_name,''),
                        COALESCE(o.customer_id,0),
                        COALESCE(o.note,''), COALESCE(o.client_uuid,''), COALESCE(o.discrepancy,0),
                        o.created_at, COALESCE(o.paid_at,''), COALESCE(o.voided_at,''), COALESCE(o.void_reason,''),
                        COALESCE(o.device_id,''),
                        (SELECT COALESCE(SUM(r.total_cents),0) FROM returns r WHERE r.order_id = o.id)
                FROM orders o LEFT JOIN users u ON u.id = o.cashier_id WHERE 1=1`)
	var args []any
	if f.Status != "" {
		q.WriteString(` AND o.status = ?`)
		args = append(args, f.Status)
	}
	if canViewAllOrders(p) {
		if f.Cashier != 0 {
			q.WriteString(` AND o.cashier_id = ?`)
			args = append(args, f.Cashier)
		}
	} else {
		// v19: staff without orders.view.all only ever see their OWN
		// sales. cashierId is caller-supplied and must never widen it.
		q.WriteString(` AND o.cashier_id = ?`)
		args = append(args, p.ID)
	}
	if f.Search != "" {
		like := "%" + strings.ToLower(f.Search) + "%"
		q.WriteString(` AND (LOWER(o.number) LIKE ? OR LOWER(COALESCE(o.customer_name,'')) LIKE ? OR o.id IN (SELECT order_id FROM payments WHERE LOWER(COALESCE(mpesa_receipt,'')) LIKE ? OR phone LIKE ?))`)
		args = append(args, like, like, like, "%"+f.Search+"%")
	}
	// Date filters are EAT calendar days (see dayBounds): from is
	// inclusive, to is the same-day inclusive bound expressed as the
	// NEXT day's exclusive start — a sale at 23:59:59 Nairobi time is
	// "to" day's sale, not the next one's.
	if f.From != "" {
		fm, _ := dayBounds(f.From)
		q.WriteString(` AND o.created_at >= ?`)
		args = append(args, fm)
	}
	if f.To != "" {
		_, tx := dayBounds(f.To)
		q.WriteString(` AND o.created_at < ?`)
		args = append(args, tx)
	}
	q.WriteString(` ORDER BY o.id DESC`)
	if f.Limit <= 0 || f.Limit > 200 {
		f.Limit = 50
	}
	q.WriteString(fmt.Sprintf(` LIMIT %d OFFSET %d`, f.Limit, f.Offset))

	rows, err := s.db.Query(s.db.Rebind(q.String()), args...)
	if err != nil {
		return nil, err
	}
	var orders []models.Order
	for rows.Next() {
		var o models.Order
		var taxIncluded int
		if err := rows.Scan(&o.ID, &o.Number, &o.Status, &o.SubtotalCents, &o.TaxCents, &o.TotalCents,
			&o.TaxPercent, &taxIncluded,
			&o.DiscountCents, &o.DiscountLabel, &o.PointsRedeemed,
			&o.CashierID, &o.CashierName, &o.CustomerName, &o.CustomerID,
			&o.Note, &o.ClientUUID, &o.Discrepancy,
			&o.CreatedAt, &o.PaidAt, &o.VoidedAt, &o.VoidReason, &o.DeviceID, &o.ReturnedCents); err != nil {
			rows.Close()
			return nil, err
		}
		o.TaxIncluded = taxIncluded == 1
		orders = append(orders, o)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Enrich in batch — rows are closed, the connection is free again.
	if len(orders) > 0 {
		ids := make([]string, len(orders))
		for i, o := range orders {
			ids[i] = fmt.Sprint(o.ID)
		}
		itemsByOrder, err := s.itemsForOrders(ids)
		if err != nil {
			return orders, nil // degrade gracefully
		}
		paysByOrder, err := s.paymentsForOrders(ids)
		if err != nil {
			return orders, nil
		}
		for i := range orders {
			orders[i].Items = itemsByOrder[orders[i].ID]
			orders[i].Payments = paysByOrder[orders[i].ID]
		}
	}
	return orders, nil
}

func (s *Service) itemsForOrders(ids []string) (map[int64][]models.OrderItem, error) {
	out := map[int64][]models.OrderItem{}
	q := s.db.Rebind(`SELECT order_id, id, product_id, name, COALESCE(sku,''), qty_milli, unit_price_cents, line_total_cents, COALESCE(cost_cents,0),
                COALESCE(tax_type,''), COALESCE(tax_rate,0), COALESCE(tax_cents,0), COALESCE(paid_cents,0),
                COALESCE(unit_name,''), COALESCE(unit_factor_milli,0), COALESCE(unit_qty_milli,0)
                FROM order_items WHERE order_id IN (` + placeholders(len(ids)) + `) ORDER BY id`)
	args := toAny(ids)
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var orderID int64
		var it models.OrderItem
		if err := rows.Scan(&orderID, &it.ID, &it.ProductID, &it.Name, &it.SKU, &it.QtyMilli, &it.UnitPriceCents, &it.LineTotalCents, &it.CostCents,
			&it.TaxType, &it.TaxRate, &it.TaxCents, &it.PaidCents, &it.UnitName, &it.UnitFactorMilli, &it.UnitQtyMilli); err != nil {
			return out, err
		}
		out[orderID] = append(out[orderID], it)
	}
	return out, rows.Err()
}

func (s *Service) paymentsForOrders(ids []string) (map[int64][]models.Payment, error) {
	out := map[int64][]models.Payment{}
	q := s.db.Rebind(`SELECT order_id, id, method, COALESCE(mode,''), amount_cents, status,
                COALESCE(phone,''), COALESCE(email,''), COALESCE(mpesa_receipt,''), COALESCE(checkout_request_id,''), COALESCE(result_desc,''),
                COALESCE(discrepancy,0), created_at, COALESCE(completed_at,''), COALESCE(tendered_cents,0)
                FROM payments WHERE order_id IN (` + placeholders(len(ids)) + `) ORDER BY id`)
	args := toAny(ids)
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var orderID int64
		var pm models.Payment
		if err := rows.Scan(&orderID, &pm.ID, &pm.Method, &pm.Mode, &pm.AmountCents, &pm.Status,
			&pm.Phone, &pm.Email, &pm.MpesaReceipt, &pm.CheckoutRequestID, &pm.ResultDesc, &pm.Discrepancy,
			&pm.CreatedAt, &pm.CompletedAt, &pm.TenderedCents); err != nil {
			return out, err
		}
		pm.PromptSent = pm.CheckoutRequestID != ""
		out[orderID] = append(out[orderID], pm)
	}
	return out, rows.Err()
}

func placeholders(n int) string {
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

func toAny(ss []string) []any {
	out := make([]any, len(ss))
	for i, v := range ss {
		out[i] = v
	}
	return out
}

// GetOrder loads one fully-enriched order (sequential queries only).
func (s *Service) GetOrder(orderID int64) (*models.Order, error) {
	var o models.Order
	var taxIncluded int
	err := s.db.QueryRow(s.db.Rebind(`
                SELECT o.id, o.number, o.status, o.subtotal_cents, o.tax_cents, o.total_cents,
                        COALESCE(o.tax_percent,16), COALESCE(o.tax_included,1),
                        COALESCE(o.discount_cents,0), COALESCE(o.discount_label,''), COALESCE(o.points_redeemed,0),
                        o.cashier_id, COALESCE(NULLIF(o.cashier_name,''), NULLIF(u.full_name,''), u.username, ''), COALESCE(o.customer_name,''),
                        COALESCE(o.customer_id,0),
                        COALESCE(o.note,''), COALESCE(o.client_uuid,''), COALESCE(o.discrepancy,0),
                        o.created_at, COALESCE(o.paid_at,''), COALESCE(o.voided_at,''), COALESCE(o.void_reason,''),
                        COALESCE(o.buyer_pin,''), COALESCE(o.invoice_number,''), COALESCE(o.device_id,''),
                        (SELECT COALESCE(SUM(r.total_cents),0) FROM returns r WHERE r.order_id = o.id),
                        COALESCE(o.receipt_phone,'')
                FROM orders o LEFT JOIN users u ON u.id = o.cashier_id
                WHERE o.id = ?`), orderID).
		Scan(&o.ID, &o.Number, &o.Status, &o.SubtotalCents, &o.TaxCents, &o.TotalCents,
			&o.TaxPercent, &taxIncluded,
			&o.DiscountCents, &o.DiscountLabel, &o.PointsRedeemed,
			&o.CashierID, &o.CashierName, &o.CustomerName, &o.CustomerID,
			&o.Note, &o.ClientUUID, &o.Discrepancy,
			&o.CreatedAt, &o.PaidAt, &o.VoidedAt, &o.VoidReason,
			&o.BuyerPIN, &o.InvoiceNumber, &o.DeviceID, &o.ReturnedCents, &o.ReceiptPhone)
	if err != nil {
		return nil, ErrNotFound
	}
	o.TaxIncluded = taxIncluded == 1
	o.Etims = s.etimsStampFor("S", orderID)
	items, err := s.itemsForOrders([]string{fmt.Sprint(orderID)})
	if err == nil {
		o.Items = items[orderID]
	}
	pays, err := s.paymentsForOrders([]string{fmt.Sprint(orderID)})
	if err == nil {
		o.Payments = pays[orderID]
	}
	// Gift-card codes minted by this sale — the on-screen receipt is a
	// delivery vehicle for the code exactly like paper and the image.
	if rows, err := s.db.Query(`SELECT code FROM gift_cards WHERE order_id = ? ORDER BY id`, orderID); err == nil {
		defer rows.Close()
		for rows.Next() {
			var code string
			if rows.Scan(&code) == nil {
				o.GiftCards = append(o.GiftCards, code)
			}
		}
	}
	o.CustomerPhone = s.customerPhone(&o)
	return &o, nil
}

// GetOrderScoped loads an order for a USER-FACING request: callers without
// orders.view.all may only load their own sales. Out-of-scope ids answer
// ErrNotFound (not 403) so id probing reveals nothing. Internal flows
// (callbacks, sweeps, sync apply) keep using GetOrder directly.
func (s *Service) GetOrderScoped(p *auth.Principal, orderID int64) (*models.Order, error) {
	o, err := s.GetOrder(orderID)
	if err != nil {
		return nil, err
	}
	if !canViewAllOrders(p) && o.CashierID != p.ID {
		return nil, ErrNotFound
	}
	return o, nil
}

// AssertOrderVisible is the cheap guard for endpoints that touch an order
// without needing its full payload (events timeline, notify). Unknown and
// out-of-scope are the same error — nothing leaks.
func (s *Service) AssertOrderVisible(p *auth.Principal, orderID int64) error {
	var cashierID int64
	if err := s.db.QueryRow(s.db.Rebind(`SELECT cashier_id FROM orders WHERE id = ?`), orderID).Scan(&cashierID); err != nil {
		return ErrNotFound
	}
	if !canViewAllOrders(p) && cashierID != p.ID {
		return ErrNotFound
	}
	return nil
}

func (s *Service) GetOrderByClientUUID(uuid string) (*models.Order, error) {
	var id int64
	if err := s.db.QueryRow(`SELECT id FROM orders WHERE client_uuid = ?`, uuid).Scan(&id); err != nil {
		return nil, ErrNotFound
	}
	return s.GetOrder(id)
}

func (s *Service) GetOrderByPayment(paymentID int64) (*models.Order, error) {
	var id int64
	if err := s.db.QueryRow(`SELECT order_id FROM payments WHERE id = ?`, paymentID).Scan(&id); err != nil {
		return nil, ErrNotFound
	}
	return s.GetOrder(id)
}

// Sync replays offline-queued checkouts idempotently (client_uuid keyed).
func (s *Service) Sync(ctx context.Context, p *auth.Principal, reqs []models.CheckoutRequest) []models.SyncResult {
	results := make([]models.SyncResult, 0, len(reqs))
	for _, r := range reqs {
		results = append(results, s.replayOne(ctx, p, r))
	}
	return results
}

// isSyncRejection classifies offline-sync failures: true = the server
// understood the sale and definitively refused it (the queue may drop it
// after showing staff); false = transient/unknown — retry, never delete.
// Sentinel matching (errors.Is) can't be fooled by a message that merely
// CONTAINS a keyword — the string-sniffing it replaces deleted real sales
// whenever an unfamiliar error contained "invalid" or "not found".
func isSyncRejection(err error) bool {
	switch {
	case errors.Is(err, ErrInsufficientStock),
		errors.Is(err, ErrInvalidState),
		errors.Is(err, ErrOrderAlreadyPaid),
		errors.Is(err, ErrDuplicateReceipt),
		errors.Is(err, ErrOverpayment),
		errors.Is(err, ErrNoStoreCredit),
		errors.Is(err, ErrLoyaltyPoints),
		errors.Is(err, ErrNotFound):
		return true
	}
	return false
}
