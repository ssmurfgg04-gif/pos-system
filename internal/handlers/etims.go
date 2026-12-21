package handlers

// etims.go — v1.10.0 KRA eTIMS settings endpoints (services/etims.go).

import (
	"github.com/gin-gonic/gin"

	"posapp/internal/services"
)

// EtimsStatus (settings.manage): connection, defaults and the send queue.
func (h *H) EtimsStatus(c *gin.Context) {
	h.ok(c, h.svc(c).EtimsStatusNow())
}

// EtimsConnect (settings.manage): register this store's OSCU device with KRA.
func (h *H) EtimsConnect(c *gin.Context) {
	p := h.principal(c)
	var in services.EtimsConnectInput
	if err := c.ShouldBindJSON(&in); err != nil {
		h.fail(c, 400, err.Error())
		return
	}
	dev, err := h.svc(c).EtimsConnect(in)
	if err != nil {
		h.failOwnerAware(c, 422, err)
		return
	}
	h.svc(c).Audit(p.ID, p.Username, "ETIMS_CONNECTED", "settings", "", in.Env+" "+in.Tin+"/"+in.BhfID)
	h.svc(c).ShareEtimsSettings(p.RoleName, p.Username) // every till reports its own sales
	h.ok(c, dev)
}

// EtimsDisable (settings.manage): stop sending new sales.
func (h *H) EtimsDisable(c *gin.Context) {
	p := h.principal(c)
	h.svc(c).EtimsDisable()
	h.svc(c).Audit(p.ID, p.Username, "ETIMS_DISABLED", "settings", "", "")
	h.svc(c).ShareEtimsSettings(p.RoleName, p.Username)
	h.ok(c, h.svc(c).EtimsStatusNow())
}

// EtimsClasses (settings.manage | products.manage): search KRA item classes.
func (h *H) EtimsClasses(c *gin.Context) {
	list, err := h.svc(c).EtimsClasses(c.Query("q"))
	if err != nil {
		h.fail(c, 422, err.Error())
		return
	}
	h.ok(c, list)
}

type etimsDefaultsBody struct {
	DefaultClsCd string `json:"defaultClsCd"`
	DefaultTax   string `json:"defaultTax"`
}

// EtimsDefaults (settings.manage): default item class + tax type.
func (h *H) EtimsDefaults(c *gin.Context) {
	var b etimsDefaultsBody
	if err := c.ShouldBindJSON(&b); err != nil {
		h.fail(c, 400, err.Error())
		return
	}
	if err := h.svc(c).EtimsSetDefaults(b.DefaultClsCd, b.DefaultTax); err != nil {
		h.fail(c, 422, err.Error())
		return
	}
	if b.DefaultTax != "" {
		p := h.principal(c)
		h.svc(c).ShareEtimsSettings(p.RoleName, p.Username)
	}
	h.ok(c, h.svc(c).EtimsStatusNow())
}

// EtimsDismissBranchWarning (settings.manage): the tills of this team
// are one branch after all (v1.14.1).
func (h *H) EtimsDismissBranchWarning(c *gin.Context) {
	p := h.principal(c)
	h.svc(c).DismissBranchWarning()
	h.svc(c).Audit(p.ID, p.Username, "BRANCH_WARNING_DISMISSED", "settings", "", "")
	h.ok(c, h.svc(c).EtimsStatusNow())
}

// EtimsRetry (settings.manage): send failed invoices again now.
func (h *H) EtimsRetry(c *gin.Context) {
	n := h.svc(c).EtimsRetryFailed()
	go h.svc(c).EtimsTick()
	h.ok(c, gin.H{"requeued": n})
}

// ---- v1.15: supplier invoices, imports and KRA notices ----------------------

func (h *H) EtimsSupplierInvoices(c *gin.Context) {
	list, err := h.svc(c).ListSupplierInvoices(c.Query("status"))
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, list)
}

func (h *H) EtimsRefreshSupplierInvoices(c *gin.Context) {
	res, err := h.svc(c).EtimsRefreshSupplierInvoices()
	if err != nil {
		h.fail(c, 422, err.Error())
		return
	}
	h.ok(c, res)
}

type etimsDecisionBody struct {
	Decision string `json:"decision"` // accept | reject
	// Lines maps the supplier's line number to one of our product IDs.
	Lines     map[int]int64 `json:"lines"`
	ProductID int64         `json:"productId"`
}

func (h *H) EtimsDecideSupplierInvoice(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var b etimsDecisionBody
	if err := c.ShouldBindJSON(&b); err != nil {
		h.fail(c, 400, "invalid body")
		return
	}
	inv, err := h.svc(c).DecideSupplierInvoice(id, b.Decision, b.Lines, h.principal(c))
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, inv)
}

func (h *H) EtimsImports(c *gin.Context) {
	list, err := h.svc(c).ListImportItems(c.Query("status"))
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, list)
}

func (h *H) EtimsRefreshImports(c *gin.Context) {
	res, err := h.svc(c).EtimsRefreshImports()
	if err != nil {
		h.fail(c, 422, err.Error())
		return
	}
	h.ok(c, res)
}

func (h *H) EtimsDecideImport(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var b etimsDecisionBody
	if err := c.ShouldBindJSON(&b); err != nil {
		h.fail(c, 400, "invalid body")
		return
	}
	if err := h.svc(c).DecideImportItem(id, b.Decision, b.ProductID, h.principal(c)); err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, gin.H{"ok": true})
}

func (h *H) EtimsNotices(c *gin.Context) {
	list, err := h.svc(c).ListEtimsNotices()
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, list)
}

func (h *H) EtimsRefreshNotices(c *gin.Context) {
	res, err := h.svc(c).EtimsRefreshNotices()
	if err != nil {
		h.fail(c, 422, err.Error())
		return
	}
	h.ok(c, res)
}

func (h *H) EtimsNoticeRead(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	if err := h.svc(c).MarkEtimsNoticeRead(id); err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, gin.H{"ok": true})
}
