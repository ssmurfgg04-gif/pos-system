package handlers

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"posapp/internal/models"
	"posapp/internal/printer"
	"posapp/internal/services"
	"posapp/internal/settings"
)

// GetSettings (settings.manage) — secrets masked as "__SET__".
func (h *H) GetSettings(c *gin.Context) {
	h.ok(c, h.settings(c).Snapshot())
}

type settingsBody struct {
	Values map[string]string `json:"values" binding:"required"`
}

// UpdateSettings (settings.manage). Masked values keep their secret. Every
// value runs through a key allowlist — no arbitrary writes. A masked echo
// ("__SET__") of a key the API cannot write (e.g. jwt_secret echoed by an
// older frontend build) is skipped silently instead of failing the whole
// save — saving the form must never error on read-only secrets. The same
// applies to runtime bookkeeping keys (sync_source, device_id, ...): the
// Settings page round-trips the whole snapshot, and an echo of runtime
// keys must never fail a real edit (the store-name report-as-failed bug).
func (h *H) UpdateSettings(c *gin.Context) {
	p := h.principal(c)
	var body settingsBody
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "values map required")
		return
	}
	allowed := settings.AllowedKeys()
	for k, v := range body.Values {
		if !allowed[k] {
			if settings.IsMaskToken(v) || settings.IsInternalKey(k) {
				// Echo of a key the API cannot write: drop it so
				// Update keeps the stored value (a stale echo must
				// never overwrite live runtime state either).
				delete(body.Values, k)
				continue
			}
			h.fail(c, 400, "unknown setting key: "+k)
			return
		}
		if len(v) > 500 {
			h.fail(c, 400, "value too long for key: "+k)
			return
		}
		if k == "printer_target" {
			v = string(printer.NormalizeTarget(v))
			body.Values[k] = v
		}
		if k == "printer_target" && !printer.Target(v).Valid() {
			// v1.17: a typo used to save, and every later sale skipped
			// printing without a word.
			h.fail(c, 400, "That printer address isn't right. Use Find printers, or type it like 192.168.1.200:9100.")
			return
		}
	}
	// Guardrail: one Supabase project per shop. Reusing the same
	// endpoint+bucket across shops would make a leaked key open multiple
	// shops (defeats per-shop blast radius). Scan other shops' settings.
	if h.Shops != nil {
		if ep, ok := body.Values["offsite_endpoint"]; ok && ep != "" && ep != settings.MaskToken {
			if bucket, ok2 := body.Values["offsite_bucket"]; ok2 && bucket != "" {
				curShop := h.shopID(c)
				for _, sid := range h.Shops.ShopIDs() {
					if sid == curShop {
						continue
					}
					if st, err := h.Shops.Settings(sid); err == nil {
						if st.Get("offsite_endpoint") == ep && st.Get("offsite_bucket") == bucket {
							h.fail(c, 400, "that Supabase project is already used by another shop, create a separate project per shop")
							return
						}
					}
				}
			}
		}
	}
	changed, err := h.settings(c).Update(body.Values)
	var bad *settings.InvalidError
	if errors.As(err, &bad) {
		// v1.17: a value the owner typed is wrong: 400 with the words
		// the screen shows under the field (it used to answer 500).
		h.failWith(c, 400, gin.H{"error": bad.Msg, "field": bad.Key})
		return
	}
	if err != nil {
		h.fail(c, 500, err.Error())
		return
	}
	h.svc(c).Audit(p.ID, p.Username, "SETTINGS_UPDATED", "settings", "", joinKeys(changed))
	// OTA config: whitelisted commercial settings (branding, tax,
	// loyalty, paystack public config, ...) propagate to the rest of
	// the team through the sync log — no reinstall on other tills.
	h.svc(c).NoteLocalStoreIdentity(changed)               // v1.14.1: one team is one branch
	h.svc(c).EmitConfigAs(changed, p.RoleName, p.Username) // M10: receivers check the author
	h.Hub.BroadcastJSONForShop(services.EventSettingsUpdate, h.settings(c).Branding(), h.shopID(c))
	h.ok(c, h.settings(c).Snapshot())
}

func joinKeys(keys []string) string {
	out := ""
	for i, k := range keys {
		if i > 0 {
			out += ", "
		}
		out += k
	}
	return out
}

// printerFor is the request's shop print queue.
func (h *H) printerFor(c *gin.Context) *printer.Worker {
	if pw := h.svc(c).Printer(); pw != nil {
		return pw
	}
	return h.Printer
}

// TestPrint (printer.test) prints a test receipt on the chosen printer, or
// on {"target": "..."} to try a printer from Find printers before saving.
func (h *H) TestPrint(c *gin.Context) {
	p := h.principal(c)
	var body struct {
		Target string `json:"target"`
	}
	_ = c.ShouldBindJSON(&body)
	pw := h.printerFor(c)
	// v1.17: a typed address is tidied like on save (192.168.1.200 is a
	// network printer on port 9100), so "Test this address" tests what
	// the owner typed, not the saved printer.
	try := printer.Target(strings.TrimSpace(body.Target))
	if try.Enabled() {
		try = printer.NormalizeTarget(string(try))
	}
	if try.Enabled() && !try.Valid() {
		h.fail(c, 422, printer.PlainError(fmt.Errorf("invalid printer target %q", try)))
		return
	}
	if err := pw.TestPrint(try); err != nil {
		h.fail(c, 422, printer.PlainError(err))
		return
	}
	used := string(try)
	if used == "" {
		used = string(pw.Target())
	}
	h.svc(c).Audit(p.ID, p.Username, "PRINTER_TESTED", "printer", used, "")
	h.ok(c, gin.H{"printed": true})
}

// KickDrawer (printer.test) opens the cash drawer for a till test.
func (h *H) KickDrawer(c *gin.Context) {
	p := h.principal(c)
	pw := h.printerFor(c)
	if err := pw.Kick(); err != nil {
		h.fail(c, 422, printer.PlainError(err))
		return
	}
	h.svc(c).Audit(p.ID, p.Username, "DRAWER_KICKED", "printer", string(pw.Target()), "")
	h.ok(c, gin.H{"kicked": true})
}

// FindPrinters (printer.test) lists the printers this till can reach:
// installed in Windows, cable and Bluetooth ports, and network printers.
func (h *H) FindPrinters(c *gin.Context) {
	ctx, cancel := context.WithTimeout(c.Request.Context(), 12*time.Second)
	defer cancel()
	found := printer.Discover(ctx)
	if found == nil {
		found = []printer.Found{}
	}
	h.ok(c, gin.H{"printers": found, "current": string(h.printerFor(c).Target())})
}

// PrinterStatus (any signed-in user) says whether a receipt printer is
// set up and how the last receipt went, in plain words.
func (h *H) PrinterStatus(c *gin.Context) {
	h.ok(c, h.printerFor(c).Summary())
}

// PrintOrder (orders.view) queues the receipt of a sale on the receipt
// printer: the Print button and "Print again". 409 when no printer is set
// up, so the screen can offer the Windows print window instead.
func (h *H) PrintOrder(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	var exists int
	if err := h.db(c).QueryRow(h.db(c).Rebind(`SELECT 1 FROM orders WHERE id = ?`), id).Scan(&exists); err != nil {
		h.fail(c, 404, "sale not found")
		return
	}
	jobID, err := h.printerFor(c).Reprint(id)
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

// ListPrintJobs (printer.test) — queue diagnostics.
func (h *H) ListPrintJobs(c *gin.Context) {
	jobs := h.printerFor(c).ListJobs(50)
	if jobs == nil {
		jobs = []models.PrintJob{}
	}
	h.ok(c, jobs)
}
