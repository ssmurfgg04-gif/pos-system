package handlers

import (
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"

	"posapp/internal/services"
)

// invoice_stock.go — v1.19: stock from a photo of a supplier's invoice.

// InvoicePhotoReady (suppliers.manage): is the paid online reader on for this
// till? When it isn't, the app reads the photo itself.
func (h *H) InvoicePhotoReady(c *gin.Context) {
	h.ok(c, gin.H{"online": h.svc(c).OnlineInvoiceReader(c.Request.Context())})
}

// ReadInvoicePhoto (suppliers.manage) — multipart "pages" (1 to 4 photos).
// Answers what the paper says; nothing is saved, the photos included.
func (h *H) ReadInvoicePhoto(c *gin.Context) {
	p := h.principal(c)
	form, err := c.MultipartForm()
	if err != nil {
		h.fail(c, 400, "add a photo of the invoice first")
		return
	}
	defer form.RemoveAll()
	files := form.File["pages"]
	if len(files) == 0 || len(files) > services.MaxInvoicePages {
		h.fail(c, 400, "add 1 to 4 photos of the invoice")
		return
	}
	pages := make([]services.InvoicePage, 0, len(files))
	for _, fh := range files {
		f, err := fh.Open()
		if err != nil {
			h.fail(c, 400, "that photo could not be opened")
			return
		}
		data, err := io.ReadAll(io.LimitReader(f, services.MaxInvoicePageBytes+1))
		f.Close()
		if err != nil || len(data) > services.MaxInvoicePageBytes {
			h.fail(c, 413, "that photo is too big (over 2 MB)")
			return
		}
		// The type comes from the bytes, never from what the browser says.
		mime := http.DetectContentType(data)
		switch mime {
		case "image/jpeg", "image/png", "image/webp":
		default:
			h.fail(c, 422, "that file is not a photo the till can use. Choose a JPG or PNG picture")
			return
		}
		pages = append(pages, services.InvoicePage{Type: mime, Data: data})
	}
	out, err := h.svc(c).ReadInvoicePhotos(c.Request.Context(), pages, p)
	var unread *services.InvoiceReadError
	if errors.As(err, &unread) {
		h.fail(c, 422, unread.Msg)
		return
	}
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, out)
}

// AddInvoiceStock (suppliers.manage; new products also need
// products.manage) — saves the lines the owner confirmed.
func (h *H) AddInvoiceStock(c *gin.Context) {
	p := h.principal(c)
	var body services.InvoiceStockInput
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "invalid body")
		return
	}
	po, err := h.svc(c).AddInvoiceStock(body, p)
	var dup *services.DuplicateInvoiceError
	switch {
	case errors.As(err, &dup):
		h.failWith(c, 409, gin.H{"error": dup.Error(), "code": "duplicate_invoice",
			"orderNumber": dup.Number, "invoiceNo": dup.InvoiceNo, "addedAt": dup.AddedAt})
	case errors.Is(err, services.ErrCantAddProducts):
		h.fail(c, 403, err.Error())
	case err != nil:
		h.mapErr(c, err)
	default:
		h.created(c, po)
	}
}

// SupplierItemNames (suppliers.manage) — which product each of a supplier's
// own item names meant on past invoices.
func (h *H) SupplierItemNames(c *gin.Context) {
	id, ok := h.pathID(c, "id")
	if !ok {
		return
	}
	list, err := h.svc(c).SupplierItemNames(id)
	if err != nil {
		h.mapErr(c, err)
		return
	}
	h.ok(c, list)
}
