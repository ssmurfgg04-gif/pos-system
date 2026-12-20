package printer

import (
	"bytes"
	"image"
	"strings"

	"posapp/internal/escpos"
	"posapp/internal/models"
)

// Slip kinds a print job can carry besides a sale's receipt (v1.17).
const (
	KindSale   = "sale"   // the sale's receipt (order_id)
	KindReturn = "return" // refund slip / KRA credit note (ref_id = returns.id)
	KindLayby  = "layby"  // lay-by deposit or instalment (ref_id = layby_payments.id)
)

// Slip is a short paper document that isn't a sale's receipt: a refund
// slip or a lay-by payment slip. It prints in the same layout as the
// receipt so the customer sees one shop style.
type Slip struct {
	Title      string // "REFUND SLIP", "CREDIT NOTE", "LAY-BY PAYMENT"
	Number     string
	When       string
	Cashier    string
	Customer   string
	Before     []SlipRow // rows under the number (e.g. "For receipt")
	Items      []SlipItem
	TotalLabel string
	TotalCents int64
	After      []SlipRow // rows under the total (method, balance left)
	Etims      *models.EtimsStamp
	Sign       bool // leave a line for the customer to sign
}

// SlipRow is one "label   value" line.
type SlipRow struct{ Label, Value string }

// SlipItem is one line of goods on a slip.
type SlipItem struct {
	Name       string
	QtyMilli   int64
	PriceCents int64
	TotalCents int64
}

// SlipShop is the shop header printed on a slip.
type SlipShop struct {
	Name, Address, Phone, KraPin, Footer, Currency string
	Logo                                           image.Image
	QRNative                                       bool
}

// RenderSlip produces the ESC/POS bytes of a slip.
func RenderSlip(s Slip, shop SlipShop, widthCols int) ([]byte, error) {
	var buf bytes.Buffer
	p := escpos.New(&buf)
	if err := writeShopHeader(p, shop.Logo, shop.Name, shop.Address, shop.Phone, shop.KraPin, s.Title, widthCols); err != nil {
		return nil, err
	}
	p.Write(strings.Repeat("-", widthCols) + "\n")
	p.Justify(escpos.JustifyLeft)
	p.Write(padlr("Number:", s.Number, widthCols) + "\n")
	if s.When != "" {
		p.Write(padlr("Date:", truncate(s.When, widthCols-6), widthCols) + "\n")
	}
	if s.Cashier != "" {
		p.Write(padlr("Served by:", truncate(s.Cashier, widthCols-11), widthCols) + "\n")
	}
	if s.Customer != "" {
		p.Write(padlr("Customer:", truncate(s.Customer, widthCols-10), widthCols) + "\n")
	}
	for _, r := range s.Before {
		labelValue(p, r.Label, r.Value, widthCols)
	}
	if len(s.Items) > 0 {
		p.Write(strings.Repeat("-", widthCols) + "\n")
		for _, it := range s.Items {
			p.Bold(true)
			for _, l := range wrap(it.Name, widthCols) {
				p.Write(l + "\n")
			}
			p.Bold(false)
			line := formatQtyMilli(it.QtyMilli) + " x " + formatMoneyFull(it.PriceCents, "")
			p.Write(padlr("  "+line, formatMoneyFull(it.TotalCents, ""), widthCols) + "\n")
		}
	}
	p.Write(strings.Repeat("-", widthCols) + "\n")
	if s.TotalLabel != "" {
		writeTotal(p, s.TotalLabel, formatMoneyFull(s.TotalCents, shop.Currency), widthCols)
		p.Write(strings.Repeat("-", widthCols) + "\n")
	}
	for _, r := range s.After {
		labelValue(p, r.Label, r.Value, widthCols)
	}
	if s.Sign {
		writeSignature(p, "Customer signature", widthCols)
	}
	p.Write("\n")
	if s.Etims != nil {
		writeEtimsBlock(p, s.Etims, widthCols, shop.QRNative)
	}
	writeFooter(p, shop.Footer, widthCols)
	if err := p.PrintAndCut(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
