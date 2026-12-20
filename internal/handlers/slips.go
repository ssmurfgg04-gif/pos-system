package handlers

import (
	"errors"

	"github.com/gin-gonic/gin"

	"posapp/internal/printer"
)

// v1.17: Print buttons for the refund slip (Returns list) and a lay-by
// payment slip (lay-by screen).

// PrintReturn (orders.view) queues a return's refund slip.
func (h *H) PrintReturn(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	d, err := h.svc(c).GetReturn(id)
	if err != nil {
		h.fail(c, 404, "return not found")
		return
	}
	h.queueSlip(c, printer.KindReturn, id, d.OrderID)
}

// PrintLaybyPayment (pos.sell) queues the slip of one lay-by payment.
func (h *H) PrintLaybyPayment(c *gin.Context) {
	id, ok := h.pathID(c, "paymentId")
	if !ok {
		return
	}
	var n int
	if err := h.db(c).QueryRow(h.db(c).Rebind(`SELECT COUNT(*) FROM layby_payments WHERE id = ?`), id).Scan(&n); err != nil || n == 0 {
		h.fail(c, 404, "payment not found")
		return
	}
	h.queueSlip(c, printer.KindLayby, id, 0)
}

func (h *H) queueSlip(c *gin.Context, kind string, refID, orderID int64) {
	pw := h.printerFor(c)
	if pw == nil {
		h.fail(c, 409, printer.PlainError(printer.ErrNoPrinter))
		return
	}
	if pw.LoadSlip == nil {
		pw.LoadSlip = h.svc(c).LoadSlip
	}
	jobID, err := pw.QueueSlip(kind, refID, orderID)
	if errors.Is(err, printer.ErrNoPrinter) {
		h.fail(c, 409, printer.PlainError(err))
		return
	}
	if err != nil {
		h.fail(c, 422, printer.PlainError(err))
		return
	}
	h.ok(c, gin.H{"queued": true, "jobId": jobID})
}
