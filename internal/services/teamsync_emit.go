// teamsync_emit.go — the push-side payload builders: EmitOrder,
// EmitProduct, EmitStockDelta, EmitCustomer, EmitLedger, EmitCategory,
// EmitDesign, EmitConfig, EmitVoidReason, EmitQuote. Split out of
// teamsync.go (file-level, same package — no behavior change).

package services

import (
	"log"
	"strings"

	"posapp/internal/auth"
	"posapp/internal/models"
)

// ---- Emit payload builders ----

// EmitOrder builds and queues the full order event (checkout + completions).

func (s *Service) EmitOrder(orderID int64) {
	order, err := s.GetOrder(orderID)
	if err != nil {
		return
	}
	phone := ""
	if order.CustomerID != 0 {
		if c, err := s.GetCustomer(order.CustomerID); err == nil {
			phone = c.Phone
		}
	}
	oe := orderEvent{
		DeviceID:   s.deviceID(),
		ClientUUID: order.ClientUUID, Number: order.Number, Status: order.Status,
		SubtotalCents: order.SubtotalCents, DiscountCents: order.DiscountCents,
		DiscountLabel: order.DiscountLabel, PointsRedeemed: order.PointsRedeemed,
		TaxCents: order.TaxCents, TotalCents: order.TotalCents,
		TaxPercent: order.TaxPercent, TaxIncluded: order.TaxIncluded,
		CashierName: order.CashierName, CashierUsername: s.usernameOf(order.CashierID), CustomerName: order.CustomerName,
		CustomerPhone: phone, Note: order.Note, BuyerPin: order.BuyerPIN,
		InvoiceNumber: order.InvoiceNumber,
		CreatedAt:     order.CreatedAt, PaidAt: order.PaidAt,
		VoidedAt: order.VoidedAt, VoidReason: order.VoidReason,
		Items: []orderEventItem{},
		Payments: []struct {
			Method      string `json:"method"`
			Amount      int64  `json:"amountCents"`
			Status      string `json:"status"`
			Receipt     string `json:"mpesaReceipt"`
			Phone       string `json:"phone"`
			CreatedAt   string `json:"createdAt"`
			CompletedAt string `json:"completedAt"`
		}{},
	}
	for _, it := range order.Items {
		oe.Items = append(oe.Items, orderEventItem{
			SKU: it.SKU, Name: it.Name, QtyMilli: it.QtyMilli, UnitPrice: it.UnitPriceCents,
			LineTotal: it.LineTotalCents, CostCents: it.CostCents,
			TaxType: it.TaxType, TaxRate: it.TaxRate, TaxCents: it.TaxCents, PaidCents: it.PaidCents,
			UnitName: it.UnitName, UnitFactorMilli: it.UnitFactorMilli, UnitQtyMilli: it.UnitQtyMilli,
		})
	}
	for _, pm := range order.Payments {
		oe.Payments = append(oe.Payments, struct {
			Method      string `json:"method"`
			Amount      int64  `json:"amountCents"`
			Status      string `json:"status"`
			Receipt     string `json:"mpesaReceipt"`
			Phone       string `json:"phone"`
			CreatedAt   string `json:"createdAt"`
			CompletedAt string `json:"completedAt"`
		}{pm.Method, pm.AmountCents, pm.Status, pm.MpesaReceipt, pm.Phone, pm.CreatedAt, pm.CompletedAt})
	}
	s.Emit("order", "upsert", oe)
	s.webhookSale(orderID) // v1.15 add-on webhooks (a PAID sale only)
}

// EmitVoid queues a void event for cross-device cancellation.

func (s *Service) EmitVoid(orderID int64, reason string) {
	var uuid, number string
	s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(client_uuid,''), number FROM orders WHERE id = ?`), orderID).Scan(&uuid, &number)
	s.Emit("void", "upsert", map[string]any{
		"orderClientUuid": uuid,
		"orderNumber":     number,
		"voidedAt":        nowStamp(),
		"reason":          reason,
	})
	s.webhookVoid(orderID, reason)
}

// EmitProduct queues the full catalog row (admin edits; stock_set marks
// absolute stock changes so other devices follow the last admin write).

func (s *Service) EmitProduct(productID int64, stockSet bool) {
	s.emitProduct(productID, stockSet, "")
}

// emitProduct with a stamp re-sends a row as it was last edited: a till
// that holds that same edit takes in what it didn't understand before, and
// a newer edit anywhere still wins. "" = a new edit, made now.
func (s *Service) emitProduct(productID int64, stockSet bool, stamp string) {
	var pr struct {
		SKU       string
		Barcode   string
		Name      string
		Slug      string
		Price     int64
		Cost      int64
		Stock     int64
		Track     int
		Active    int
		Gift      int
		Wholesale int64
		LowStock  int
		TaxType   string
		ClsCd     string
		// v1.19 sizes and colours
		VGroup, VName, VSize, VColour string
	}
	err := s.db.QueryRow(s.db.Rebind(`
                SELECT COALESCE(p.sku,''), COALESCE(p.barcode,''), p.name, COALESCE(c.slug,''),
                        p.price_cents, p.cost_cents, p.stock_qty_milli, COALESCE(p.track_stock,1), COALESCE(p.is_active,1), COALESCE(p.is_gift_card,0),
                        COALESCE(p.wholesale_price_cents,0), COALESCE(p.low_stock_units,0),
                        COALESCE(p.etims_tax_type,''), COALESCE(p.etims_cls_cd,''),
                        COALESCE(p.variant_group,''), COALESCE(p.variant_name,''), COALESCE(p.variant_size,''), COALESCE(p.variant_colour,'')
                FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?`), productID).
		Scan(&pr.SKU, &pr.Barcode, &pr.Name, &pr.Slug, &pr.Price, &pr.Cost, &pr.Stock, &pr.Track, &pr.Active, &pr.Gift, &pr.Wholesale, &pr.LowStock, &pr.TaxType, &pr.ClsCd,
			&pr.VGroup, &pr.VName, &pr.VSize, &pr.VColour)
	if err != nil {
		return
	}
	// M3: an HLC stamp (never behind any edit this till has seen), also
	// written to the row so local and remote LWW compare the same clock.
	if stamp == "" {
		stamp = s.syncStamp()
		s.db.Exec(s.db.Rebind(`UPDATE products SET updated_at = ? WHERE id = ?`), stamp, productID)
	}
	s.Emit("product", "upsert", map[string]any{
		"uid": s.ensureProductUID(productID), // M2: survives a SKU rename
		"sku": pr.SKU, "barcode": pr.Barcode, "name": pr.Name, "categorySlug": pr.Slug,
		"priceCents": pr.Price, "costCents": pr.Cost, "stockQtyMilli": pr.Stock,
		"stockSet": stockSet, "trackStock": pr.Track == 1, "active": pr.Active == 1,
		"isGiftCard": pr.Gift == 1, "wholesalePriceCents": pr.Wholesale,
		"lowStockUnits": pr.LowStock, "updatedAt": stamp,
		// v1.11: KRA tax type + item class travel with the product, so
		// every till prices VAT and reports to KRA the same way.
		"etimsTaxType": pr.TaxType, "etimsClsCd": pr.ClsCd,
		// v1.15: pack sizes travel with the product, so every till can
		// sell a crate the owner set up on one.
		"units": s.unitsForSync(productID),
		// v1.19: which product this size/colour belongs to. A till on an
		// older version ignores these and still sells it by its full name.
		"variantGroup": pr.VGroup, "variantName": pr.VName,
		"variantSize": pr.VSize, "variantColour": pr.VColour,
	})
}

// EmitStockDelta queues a signed stock movement (sales use per-line deltas
// inside the order event; this covers adjusts, PO receives, stock takes).

func (s *Service) EmitStockDelta(sku string, delta int64) {
	s.emitStockDelta(sku, delta, "")
}

// emitStockDelta carries the product's stable uid (M2: a delta still finds
// a renamed product) and, for sale lines, the order's clientUuid so the
// backfill can tell whether a sale's deltas ever reached the outbox (M5).
func (s *Service) emitStockDelta(sku string, delta int64, orderUUID string) {
	if sku == "" || delta == 0 {
		return
	}
	ev := map[string]any{"sku": sku, "deltaMilli": delta}
	var id int64
	if s.db.QueryRow(s.db.Rebind(`SELECT id FROM products WHERE sku = ?`), sku).Scan(&id) == nil {
		if uid := s.ensureProductUID(id); uid != "" {
			ev["uid"] = uid
		}
	}
	if orderUUID != "" {
		ev["orderClientUuid"] = orderUUID
	}
	s.Emit("stock", "upsert", ev)
	s.webhookStockAfter(sku, delta)
}

// EmitCustomer queues the identity row (balances ride on ledger events).

func (s *Service) EmitCustomer(customerID int64) {
	var name, phone, email, notes, tier string
	var limit int64
	var active int
	err := s.db.QueryRow(s.db.Rebind(`SELECT name, COALESCE(phone,''), COALESCE(email,''), COALESCE(notes,''), credit_limit_cents, COALESCE(is_active,1), COALESCE(price_tier,'retail') FROM customers WHERE id = ?`), customerID).
		Scan(&name, &phone, &email, &notes, &limit, &active, &tier)
	if err != nil {
		return
	}
	stamp := s.syncStamp() // M3, see EmitProduct
	s.db.Exec(s.db.Rebind(`UPDATE customers SET updated_at = ? WHERE id = ?`), stamp, customerID)
	s.Emit("customer", "upsert", map[string]any{
		"uid":  s.ensureCustomerUID(customerID), // M2: survives a phone change
		"name": name, "phone": phone, "email": email, "notes": notes,
		"creditLimitCents": limit, "active": active == 1, "priceTier": tier, "updatedAt": stamp,
	})
}

// emitLedgerForOrder pushes every not-yet-synced ledger movement recorded
// for an order (checkout tab charges, credit/loyalty redemptions, the
// completion earn, a tab settle, a store-credit return). Each row is
// emitted and stamped synced_at in ONE transaction, so it is emitted
// exactly once and a failed outbox write leaves it for the backfill (M5).
// Every event also carries the row's stable ledgerUuid: a receiver that
// already holds that uuid skips it, so even a duplicate cannot move money
// twice (C1).
//
// Void reversals are NOT emitted: Void and applyVoid stamp them synced_at
// = 'void' in their own transaction, and every receiver recomputes them
// from the void event (C2).

func (s *Service) emitLedgerForOrder(orderID int64) {
	rows, err := s.db.Query(s.db.Rebind(`SELECT id, customer_id, kind, amount_cents, points_delta, COALESCE(note,''),
                        COALESCE(client_uuid,''), COALESCE(created_at,'')
                FROM customer_ledger WHERE order_id = ? AND COALESCE(synced_at,'') = '' ORDER BY id`), orderID)
	if err != nil {
		return
	}
	type lr struct {
		id, custID                int64
		kind, note, uuid, created string
		amount, points            int64
	}
	var pending []lr
	for rows.Next() {
		var r lr
		if rows.Scan(&r.id, &r.custID, &r.kind, &r.amount, &r.points, &r.note, &r.uuid, &r.created) == nil {
			pending = append(pending, r)
		}
	}
	rows.Close()
	if len(pending) == 0 {
		return
	}
	var orderUUID string
	s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(client_uuid,'') FROM orders WHERE id = ?`), orderID).Scan(&orderUUID)
	for _, r := range pending {
		if r.uuid == "" { // a row written before v34
			r.uuid = randToken(16)
			s.db.Exec(s.db.Rebind(`UPDATE customer_ledger SET client_uuid = ? WHERE id = ? AND COALESCE(client_uuid,'') = ''`), r.uuid, r.id)
			s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(client_uuid,'') FROM customer_ledger WHERE id = ?`), r.id).Scan(&r.uuid)
		}
		payload := s.ledgerPayload(r.custID, r.kind, r.amount, r.points, r.note, r.created, r.uuid, orderUUID)
		if err := s.emitLedgerRow(r.id, payload); err != nil {
			log.Printf("[sync] ledger emit for order %d: %v", orderID, err)
			s.noteOutboxFailure(err.Error())
		}
	}
}

// emitLedgerRow writes the outbox event and marks the row synced together.
func (s *Service) emitLedgerRow(rowID int64, payload map[string]any) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.Exec(s.db.Rebind(`UPDATE customer_ledger SET synced_at = ? WHERE id = ? AND COALESCE(synced_at,'') = ''`), nowStamp(), rowID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil // a concurrent emit got it first
	}
	if err := s.emitTx(tx, "ledger", "upsert", payload); err != nil {
		return err
	}
	return tx.Commit()
}

// ledgerPayload is the wire form of one ledger movement. phone/name stay
// for older receivers; customerUid, ledgerUuid and orderClientUuid are
// v34 additions (older tills ignore them).
func (s *Service) ledgerPayload(customerID int64, kind string, amount, points int64, note, createdAt, uuid, orderUUID string) map[string]any {
	var phone, name string
	s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(phone,''), name FROM customers WHERE id = ?`), customerID).Scan(&phone, &name)
	if createdAt == "" {
		createdAt = nowStamp()
	}
	ev := map[string]any{
		"phone": phone, "name": name, "kind": kind,
		"amountCents": amount, "pointsDelta": points, "note": note, "createdAt": createdAt,
		"customerUid": s.ensureCustomerUID(customerID),
	}
	if uuid != "" {
		ev["ledgerUuid"] = uuid
	}
	if orderUUID != "" {
		ev["orderClientUuid"] = orderUUID
	}
	return ev
}

// EmitLedger queues a balance-moving ledger row that has no order (opening
// balance, account payment, adjustment, credit top-up). Each caller emits
// its row exactly once; order-linked rows go through emitLedgerForOrder.

func (s *Service) EmitLedger(customerID int64, kind string, amount, points int64, note string) {
	s.Emit("ledger", "upsert", s.ledgerPayload(customerID, kind, amount, points, note, "", "", ""))
}

// EmitCategory queues a category upsert/delete.

func (s *Service) EmitCategory(name, slug string, delete bool) {
	if delete {
		s.Emit("category", "delete", map[string]any{"slug": slug, "name": name})
		return
	}
	s.Emit("category", "upsert", map[string]any{"slug": slug, "name": name})
}

// EmitDesign queues a design-board change.

func (s *Service) EmitDesign(title, productName, customerName, notes, status string) {
	s.Emit("design", "upsert", map[string]any{
		"title": title, "productName": productName, "customerName": customerName,
		"notes": notes, "status": status, "updatedAt": nowStamp(),
	})
}

// EmitShift queues a cash-drawer shift (open or close) so the whole team
// sees every till's sessions — before v1.4.6 shifts were the one major
// entity that never left the machine they were opened on (an admin on
// another device simply could not see a shift opened elsewhere). The
// local user_id never ships: ids differ per device, so the payload
// carries the username and receivers resolve (or fall back) locally.

func (s *Service) EmitShift(shiftID int64) {
	var ev struct {
		ClientUUID   string `json:"clientUuid"`
		DeviceID     string `json:"deviceId"`
		UserName     string `json:"userName"`
		FullName     string `json:"fullName,omitempty"` // v34: attribution check on receivers
		OpeningFloat int64  `json:"openingFloatCents"`
		Expected     int64  `json:"expectedCents"`
		Counted      int64  `json:"countedCents"`
		Variance     int64  `json:"varianceCents"`
		OpenedAt     string `json:"openedAt"`
		ClosedAt     string `json:"closedAt"`
		CountDetail  string `json:"countDetail,omitempty"` // v1.15 cash-up
		SignoffBy    string `json:"signoffBy,omitempty"`
		CloseNote    string `json:"closeNote,omitempty"`
	}
	err := s.db.QueryRow(s.db.Rebind(`
                SELECT COALESCE(sh.client_uuid,''), COALESCE(u.username,''), COALESCE(u.full_name,''), sh.opening_float_cents,
                        sh.expected_cents, sh.counted_cents, sh.variance_cents, sh.opened_at, COALESCE(sh.closed_at,''),
                        COALESCE(sh.count_detail,''), COALESCE(sh.signoff_by,''), COALESCE(sh.close_note,'')
                FROM shifts sh JOIN users u ON u.id = sh.user_id WHERE sh.id = ?`), shiftID).
		Scan(&ev.ClientUUID, &ev.UserName, &ev.FullName, &ev.OpeningFloat, &ev.Expected, &ev.Counted,
			&ev.Variance, &ev.OpenedAt, &ev.ClosedAt, &ev.CountDetail, &ev.SignoffBy, &ev.CloseNote)
	if err != nil {
		return
	}
	if ev.ClientUUID == "" {
		return // pre-v20 shift, nothing to key replay on
	}
	ev.DeviceID = s.deviceID()
	s.Emit("shift", "upsert", ev)
}

// EmitReturn queues a completed return so the team sees refunds on every
// till. The receiver re-keys the doc on clientUuid and does NOT restock or
// move customer money: stock rides the product events, credit rides the
// ledger event (double-applying here would double the money).

func (s *Service) EmitReturn(doc *models.ReturnDoc) {
	if doc == nil || doc.ClientUUID == "" {
		return
	}
	// lineIndex is the line's position in the sale (order_items by id):
	// order item ids are per till, positions are the same everywhere
	// because applyOrder inserts the lines in the sale's order.
	pos := map[int64]int{}
	if rows, err := s.db.Query(s.db.Rebind(`SELECT id FROM order_items WHERE order_id = ? ORDER BY id`), doc.OrderID); err == nil {
		i := 0
		for rows.Next() {
			var id int64
			if rows.Scan(&id) == nil {
				pos[id] = i
			}
			i++
		}
		rows.Close()
	}
	items := []map[string]any{}
	for _, it := range doc.Items {
		m := map[string]any{
			"orderItemId": it.OrderItemID, "sku": it.SKU, "name": it.Name,
			"qtyMilli": it.QtyMilli, "unitPriceCents": it.UnitPriceCents,
			"lineTotalCents": it.LineTotalCents,
		}
		if i, ok := pos[it.OrderItemID]; ok {
			m["lineIndex"] = i
		}
		items = append(items, m)
	}
	s.Emit("return", "upsert", map[string]any{
		"clientUuid": doc.ClientUUID, "number": doc.Number,
		"orderNumber": doc.OrderNumber, "orderClientUuid": doc.OrderClientUUID,
		"totalCents": doc.TotalCents, "method": doc.Method, "reason": doc.Reason,
		"createdByName": doc.CreatedByName, "createdAt": doc.CreatedAt,
		"items": items,
	})
	s.webhookReturn(doc)
}

// EmitExpense queues one recorded expense.

func (s *Service) EmitExpense(e *models.Expense) {
	if e == nil {
		return
	}
	s.Emit("expense", "upsert", map[string]any{
		"clientUuid": e.ClientUUID, "number": e.Number, "typeName": e.TypeName,
		"amountCents": e.AmountCents, "method": e.Method, "reference": e.Reference,
		"note": e.Note, "spentOn": e.SpentOn, "createdByName": e.CreatedByName,
		"createdAt": e.CreatedAt,
	})
}

// usernameOf is the local username for a user id ("" when unknown) — sent
// beside the display name so receiving tills attribute the sale exactly.
func (s *Service) usernameOf(id int64) string {
	var u string
	_ = s.db.QueryRow(s.db.Rebind(`SELECT username FROM users WHERE id = ?`), id).Scan(&u)
	return u
}

// principalDisplayName is the name stamped on a sale: full name, else username.
func principalDisplayName(p *auth.Principal) string {
	if p == nil {
		return ""
	}
	if n := strings.TrimSpace(p.FullName); n != "" {
		return n
	}
	return p.Username
}
