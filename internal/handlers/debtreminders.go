package handlers

// debtreminders.go — SMS reminders to customers who owe the shop.

import (
	"github.com/gin-gonic/gin"

	"posapp/internal/services"
)

// DebtReminders (marketing.send) — GET /api/v1/debt-reminders
func (h *H) DebtReminders(c *gin.Context) {
	out, err := h.svc(c).DebtReminders()
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, out)
}

// PreviewDebtReminders (marketing.send) — POST /api/v1/debt-reminders/preview
// {message, afterDays, everyDays, maxTimes}: what these choices would send.
func (h *H) PreviewDebtReminders(c *gin.Context) {
	var body services.DebtReminderConfig
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "invalid body")
		return
	}
	out, err := h.svc(c).PreviewDebtReminders(body)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, out)
}

// SaveDebtReminders (settings.money) — PUT /api/v1/debt-reminders
// {message, afterDays, everyDays, maxTimes, auto?}
func (h *H) SaveDebtReminders(c *gin.Context) {
	var body services.SaveDebtRemindersRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "invalid body")
		return
	}
	out, err := h.svc(c).SaveDebtReminders(body, h.principal(c))
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, out)
}

// TestDebtReminder (settings.money) — POST /api/v1/debt-reminders/test {phone, message}
func (h *H) TestDebtReminder(c *gin.Context) {
	var body struct {
		Phone   string `json:"phone" binding:"required"`
		Message string `json:"message"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "phone required")
		return
	}
	if err := h.svc(c).TestDebtReminder(body.Phone, body.Message); err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, gin.H{"sent": true})
}

// CustomerReminder (marketing.send) — GET /api/v1/customers/:id/reminder
func (h *H) CustomerReminder(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	out, err := h.svc(c).CustomerReminderFor(id)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, out)
}

// SendDebtReminder (marketing.send) — POST /api/v1/customers/:id/reminder {message?}
func (h *H) SendDebtReminder(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var body struct {
		Message string `json:"message"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "invalid body")
		return
	}
	out, err := h.svc(c).SendDebtReminder(id, body.Message, h.principal(c))
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, out)
}

// SetDebtReminderOff (customers.manage) — PUT /api/v1/customers/:id/reminders-off {off}
func (h *H) SetDebtReminderOff(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var body struct {
		Off bool `json:"off"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "invalid body")
		return
	}
	if err := h.svc(c).SetDebtReminderOff(id, body.Off, h.principal(c)); err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, gin.H{"off": body.Off})
}
