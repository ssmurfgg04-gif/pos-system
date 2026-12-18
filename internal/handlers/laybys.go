package handlers

import (
	"strconv"

	"github.com/gin-gonic/gin"

	"posapp/internal/services"
)

// v1.15 lay-by: deposit now, instalments, goods held until paid.

func (h *H) ListLaybys(c *gin.Context) {
	cust, _ := strconv.ParseInt(c.Query("customerId"), 10, 64)
	out, err := h.svc(c).ListLaybys(c.Query("status"), cust)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, out)
}

func (h *H) GetLayby(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	l, err := h.svc(c).GetLayby(id)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, l)
}

func (h *H) CreateLayby(c *gin.Context) {
	var in services.LaybyCreateRequest
	if err := c.ShouldBindJSON(&in); err != nil {
		h.fail(c, 400, "invalid lay-by")
		return
	}
	l, err := h.svc(c).CreateLayby(h.principal(c), in)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, l)
}

func (h *H) PayLayby(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var in services.LaybyPayRequest
	if err := c.ShouldBindJSON(&in); err != nil {
		h.fail(c, 400, "invalid payment")
		return
	}
	l, err := h.svc(c).PayLayby(h.principal(c), id, in)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, l)
}

func (h *H) CompleteLayby(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	l, err := h.svc(c).CompleteLayby(h.principal(c), id)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, l)
}

func (h *H) CancelLayby(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var in services.LaybyCancelRequest
	if err := c.ShouldBindJSON(&in); err != nil {
		h.fail(c, 400, "invalid cancel")
		return
	}
	l, err := h.svc(c).CancelLayby(h.principal(c), id, in)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, l)
}

// LaybyConfig tells the till the smallest deposit (percent of the total).
func (h *H) LaybyConfig(c *gin.Context) {
	h.ok(c, gin.H{"minDepositPct": h.settings(c).GetInt("layby_min_deposit_pct", 20)})
}
