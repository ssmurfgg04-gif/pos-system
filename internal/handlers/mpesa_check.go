package handlers

import (
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"

	"posapp/internal/mpesa"
)

// MpesaCheckReport lists typed M-Pesa codes that are not verified yet,
// with a per-cashier summary (v40, payments.reconcile).
func (h *H) MpesaCheckReport(c *gin.Context) {
	rep, err := h.svc(c).MpesaCheckReport(h.principal(c))
	if err != nil {
		h.fail(c, 500, err.Error())
		return
	}
	h.ok(c, rep)
}

// MpesaStatementImport takes a CSV/XLSX M-Pesa statement (multipart "file").
func (h *H) MpesaStatementImport(c *gin.Context) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, mpesa.MaxStatementBytes+(1<<20))
	file, hdr, err := c.Request.FormFile("file")
	if err != nil {
		h.fail(c, 400, "statement file required (multipart field 'file')")
		return
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, mpesa.MaxStatementBytes+1))
	if err != nil {
		h.fail(c, 400, "could not read the file")
		return
	}
	res, err := h.svc(c).ImportMpesaStatement(hdr.Filename, data, h.principal(c))
	if err != nil {
		switch {
		case errors.Is(err, mpesa.ErrStatementPDF), errors.Is(err, mpesa.ErrStatementFormat),
			errors.Is(err, mpesa.ErrStatementNoLines), errors.Is(err, mpesa.ErrStatementTooBig):
			h.fail(c, 400, err.Error())
		default:
			h.fail(c, 400, "could not import the statement: "+err.Error())
		}
		return
	}
	h.ok(c, res)
}
