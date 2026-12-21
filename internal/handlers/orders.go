package handlers

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"posapp/internal/models"
	"posapp/internal/services"
)

// ListOrders (orders.view) with filters.
func (h *H) ListOrders(c *gin.Context) {
	f := services.OrderFilter{
		Status: c.Query("status"),
		Search: strings.TrimSpace(c.Query("search")),
		Limit:  50,
	}
	if v := c.Query("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			f.Limit = n
		}
	}
	if v := c.Query("offset"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			f.Offset = n
		}
	}
	if v := c.Query("cashierId"); v != "" {
		if id, err := strconv.ParseInt(v, 10, 64); err == nil {
			f.Cashier = id
		}
	}
	f.From, f.To = c.Query("from"), c.Query("to")
	orders, err := h.svc(c).ListOrders(f, h.principal(c))
	if err != nil {
		h.fail(c, 500, err.Error())
		return
	}
	if orders == nil {
		orders = []models.Order{}
	}
	h.ok(c, orders)
}

// ListOrderCashiers (orders.view, orders.view.all required) — the filter
// dropdown's options for the Orders page. Staff without orders.view.all
// only ever see their own sales, so a cashier picker is meaningless (and
// an information leak) for them: 403.
func (h *H) ListOrderCashiers(c *gin.Context) {
	p := h.principal(c)
	if !p.Can("orders.view.all") {
		h.fail(c, 403, "the cashier filter needs full order access")
		return
	}
	rows, err := h.db(c).Query(h.db(c).Rebind(`
                SELECT u.id, COALESCE(NULLIF(u.full_name,''), u.username)
                FROM users u WHERE u.is_active = 1 ORDER BY 2`))
	if err != nil {
		h.fail(c, 500, err.Error())
		return
	}
	defer rows.Close()
	type cashier struct {
		ID   int64  `json:"id"`
		Name string `json:"name"`
	}
	out := []cashier{}
	for rows.Next() {
		var cs cashier
		if err := rows.Scan(&cs.ID, &cs.Name); err == nil {
			out = append(out, cs)
		}
	}
	h.ok(c, out)
}

// GetOrder (orders.view).
func (h *H) GetOrder(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	order, err := h.svc(c).GetOrderScoped(h.principal(c), id)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	// Detail view rides the connected lifecycle: fulfilment jobs for
	// this sale (scoped like the board) + the activity timeline.
	order.Jobs = h.svc(c).ListDesignJobs(h.principal(c), "", id)
	h.ok(c, order)
}

// Checkout (pos.sell) — the POS terminal's Charge button.
func (h *H) Checkout(c *gin.Context) {
	p := h.principal(c)
	var req models.CheckoutRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		h.fail(c, 400, err.Error())
		return
	}
	if req.ClientUUID == "" {
		req.ClientUUID = fmt.Sprintf("srv-%d-%d", time.Now().UnixNano(), p.ID)
	}
	order, err := h.svc(c).Checkout(c.Request.Context(), p, req)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.created(c, order)
}

// VoidOrder (pos.void).
func (h *H) VoidOrder(c *gin.Context) {
	p := h.principal(c)
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var body models.VoidRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "reason required")
		return
	}
	order, err := h.svc(c).Void(id, body.Reason, p)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, order)
}

// RetrySTK (pos.sell) — re-push with (possibly corrected) phone.
func (h *H) RetrySTK(c *gin.Context) {
	p := h.principal(c)
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var body models.STKRetryRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "phone required")
		return
	}
	order, err := h.svc(c).RetrySTKWithPhone(c.Request.Context(), id, body.Phone, p)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, order)
}

// ManualConfirm (payments.manual) — the till receipt-code fallback.
func (h *H) ManualConfirm(c *gin.Context) {
	p := h.principal(c)
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var body models.ManualEntryRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "receiptCode required")
		return
	}
	order, err := h.svc(c).ManualConfirm(id, body.ReceiptCode, p)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, order)
}

// OrderRecheck (pos.sell) — re-verify an order's M-Pesa charges against
// the provider and complete the sale if the money actually arrived.
// The recovery path for late PIN entries: the customer paid after the till
// stopped watching, and the order is stuck Pending. Always returns the
// order plus a cashier-readable message; never voids, never double-completes.
func (h *H) OrderRecheck(c *gin.Context) {
	p := h.principal(c)
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	order, msg, err := h.svc(c).RecheckPayment(id, p)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, gin.H{"order": order, "message": msg})
}

// Sync (pos.sell) — replay of offline-queued checkouts.
func (h *H) Sync(c *gin.Context) {
	p := h.principal(c)
	var req models.SyncRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		h.fail(c, 400, err.Error())
		return
	}
	results := h.svc(c).Sync(c.Request.Context(), p, req.Transactions)
	if results == nil {
		results = []models.SyncResult{}
	}
	h.ok(c, results)
}

// v1.17: the server-made HTML receipt page (/orders/:id/receipt) is
// gone. The app never used it, and it titled buyer-PIN sales "Tax
// Invoice". The screen, the paper and the WhatsApp picture are the three
// receipts, and they now use the same words.

// ReceiptImage (orders.view) — the branded receipt PNG (watermarked, see
// internal/services/receipt_watermark.go) for the Share-via-WhatsApp
// button. ?download=1 sets an attachment filename; default is inline so
// the browser/Web Share path can treat it as a plain image.
func (h *H) ReceiptImage(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	order, err := h.svc(c).GetOrderScoped(h.principal(c), id)
	if err != nil {
		h.fail(c, 404, "order not found")
		return
	}
	png, err := h.svc(c).ReceiptPNG(order)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	if c.Query("download") == "1" {
		c.Header("Content-Disposition", fmt.Sprintf(`attachment; filename="receipt-%s.png"`, order.Number))
	}
	c.Data(http.StatusOK, "image/png", png)
}

// SetReceiptPhone (orders.view) — remembers the WhatsApp number the receipt
// was sent to on the sale, so the next time the receipt opens the number is
// already there. The sale must be one this user may see.
func (h *H) SetReceiptPhone(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var body struct {
		Phone string `json:"phone"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "Type the whole number, like 0712 345 678.")
		return
	}
	if _, err := h.svc(c).GetOrderScoped(h.principal(c), id); err != nil {
		h.mapErr(c, err)
		return
	}
	norm, err := h.svc(c).SetReceiptPhone(id, body.Phone)
	if err != nil {
		if errors.Is(err, services.ErrNotFound) {
			h.mapErr(c, err)
			return
		}
		h.fail(c, 400, "Type the whole number, like 0712 345 678.")
		return
	}
	h.ok(c, gin.H{"phone": norm})
}
