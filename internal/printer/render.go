// Package printer renders ESC/POS receipts and drives a persistent,
// crash-recoverable print queue.
package printer

import (
	"bytes"
	"fmt"
	"image"
	"strings"
	"time"

	"posapp/internal/escpos"
	"posapp/internal/qrcode"

	"posapp/internal/models"
)

// FormatMoney renders integer cents as a decimal money string with symbol
// and thousands separators (e.g. "KES 1,234.50").
func FormatMoney(cents int64, symbol string) string {
	return formatMoneyFull(cents, symbol)
}

// thousands inserts commas into the integer part of "12345.67".
func thousands(intPart string) string {
	if len(intPart) <= 3 {
		return intPart
	}
	var out []string
	for len(intPart) > 3 {
		out = append([]string{intPart[len(intPart)-3:]}, out...)
		intPart = intPart[:len(intPart)-3]
	}
	out = append([]string{intPart}, out...)
	return strings.Join(out, ",")
}

// formatMoneyFull is the real formatter (thousands separators included).
func formatMoneyFull(cents int64, symbol string) string {
	neg := cents < 0
	if neg {
		cents = -cents
	}
	s := fmt.Sprintf("%s.%02d", thousands(fmt.Sprintf("%d", cents/100)), cents%100)
	if symbol != "" {
		s = symbol + " " + s
	}
	if neg {
		s = "-" + s
	}
	return s
}

// ReceiptData is everything the renderer needs; built from an order plus
// white-label settings.
type ReceiptData struct {
	StoreName    string
	StoreAddress string
	StorePhone   string
	KraPin       string             // eTIMS: printed under the phone line when set
	BuyerPin     string             // customer KRA PIN — printed on a plain INVOICE (not eTIMS)
	Etims        *models.EtimsStamp // v1.10: KRA signature; "signed" makes this a TAX INVOICE
	// QRNative: print the eTIMS QR with the printer's own GS ( k command
	// instead of as a raster image. Raster (default) works on every printer
	// that prints the logo; native is sharper but some cheap printers
	// don't support it and print nothing.
	QRNative      bool
	GiftCards     []string    // codes minted by this sale — the customer's value
	Logo          image.Image // nil = skip; printed centered above the name
	Footer        string
	Title         string // v1.17: "SALES RECEIPT" etc.; "" = chosen from the sale
	OrderNumber   string
	When          string
	Cashier       string
	Customer      string
	Items         []models.OrderItem
	SubtotalCents int64
	DiscountCents int64  // shown as its own line so Subtotal − Discount + Tax = TOTAL reconciles
	DiscountLabel string // "staff 10%" — the WHY matters at the counter
	PointsCents   int64  // loyalty redemption as MONEY (points × point-cents) — the row must reconcile
	PointsPts     int64  // the point count, shown beside the money
	TaxCents      int64
	TaxPercent    float64 // for the "VAT (16%, incl.)" label — inclusive pricing is Kenya's default
	TaxIncluded   bool
	TotalCents    int64
	Currency      string
	PayLines      []PayLine // v1.17: each way the customer paid, with its amount
	Notes         []string  // plain lines under the payments (cash given, change)
	OwedCents     int64     // v1.17: pay later — what the customer still owes
	Cancelled     bool
	CancelReason  string
}

// PayLine is one way the customer paid: "PAID: Cash" and its amount.
type PayLine struct {
	Label string
	Cents int64
	// NoAmount prints the label alone (a test page's note).
	NoAmount bool
}

// truncate fits s into max printer columns. v1.17: the text is made plain
// ASCII first (the printer counts one column per byte, and a UTF-8 "…"
// printed as three junk characters), and a cut ends in ".".
func truncate(s string, max int) string {
	s = escpos.ToASCII(s)
	if max <= 0 {
		return ""
	}
	if len(s) <= max {
		return s
	}
	if max > 1 {
		return s[:max-1] + "."
	}
	return s[:max]
}

// wrap splits s into lines of at most width columns, breaking between
// words (a word longer than a line is split). v1.17: addresses, product
// names, the footer and KRA fields wrap instead of being cut off.
func wrap(s string, width int) []string {
	s = escpos.ToASCII(s)
	if width <= 0 {
		return nil
	}
	var out []string
	for _, para := range strings.Split(s, "\n") {
		words := strings.Fields(para)
		if len(words) == 0 {
			continue
		}
		line := ""
		for _, w := range words {
			for len(w) > width {
				if line != "" {
					out = append(out, line)
					line = ""
				}
				out = append(out, w[:width])
				w = w[width:]
			}
			if w == "" {
				continue
			}
			switch {
			case line == "":
				line = w
			case len(line)+1+len(w) <= width:
				line += " " + w
			default:
				out = append(out, line)
				line = w
			}
		}
		if line != "" {
			out = append(out, line)
		}
	}
	return out
}

func padlr(l, r string, width int) string {
	// l left-aligned, r right-aligned within width columns
	l, r = escpos.ToASCII(l), escpos.ToASCII(r)
	lw, rw := len(l), len(r)
	space := width - lw - rw
	if space < 1 {
		return truncate(l, width)
	}
	return l + strings.Repeat(" ", space) + r
}

// labelValue prints "label   value" on one line when it fits, and the
// label with the value wrapped under it when it doesn't (nothing is cut).
func labelValue(p *escpos.Escpos, label, value string, width int) {
	label, value = escpos.ToASCII(label), escpos.ToASCII(value)
	if len(label)+1+len(value) <= width {
		p.Write(padlr(label, value, width) + "\n")
		return
	}
	p.Write(truncate(label, width) + "\n")
	for _, l := range wrap(value, width-2) {
		p.Write("  " + l + "\n")
	}
}

// trimPct formats 16.00 → "16", 13.5 → "13.5" for the VAT label.
func trimPct(f float64) string {
	s := strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.2f", f), "0"), ".")
	if s == "" {
		return "0"
	}
	return s
}

// signed reports whether KRA signed the sale (a TAX INVOICE).
func (d ReceiptData) signed() bool { return d.Etims != nil && d.Etims.Status == "signed" }

// title is the heading under the shop details.
func (d ReceiptData) title() string {
	switch {
	case d.Title != "":
		return d.Title
	case d.Cancelled:
		return "CANCELLED SALE"
	case d.signed():
		return "TAX INVOICE"
	case d.BuyerPin != "":
		return "INVOICE"
	default:
		return "SALES RECEIPT"
	}
}

// writeShopHeader prints the logo, shop name, address, phone and PIN,
// all centred, then the title. Shared by receipts and slips.
func writeShopHeader(p *escpos.Escpos, logo image.Image, name, addr, phone, pin, title string, widthCols int) error {
	p.Initialize()
	p.Align(escpos.JustifyCenter)
	if logo != nil {
		if _, err := p.PrintImage(logo); err != nil {
			return err
		}
		p.Write("\n")
	}
	// Shop name in double size (v1.17: this used to send "normal" here and
	// an out-of-range size on every other line).
	p.Size(2, 2)
	p.Bold(true)
	for _, l := range wrap(strings.ToUpper(name), widthCols/2) {
		p.Write(l + "\n")
	}
	p.Bold(false)
	p.Size(1, 1)
	for _, l := range wrap(addr, widthCols) {
		p.Write(l + "\n")
	}
	if phone != "" {
		p.Write(truncate("Tel: "+phone, widthCols) + "\n")
	}
	if pin != "" {
		p.Write(truncate("KRA PIN: "+pin, widthCols) + "\n")
	}
	if title != "" {
		p.Bold(true)
		p.Write(truncate(title, widthCols) + "\n")
		p.Bold(false)
	}
	return nil
}

// itemCount says how many things were bought: "3 items" (whole units
// summed), or the number of lines when some are sold by weight.
func itemCount(items []models.OrderItem) string {
	var units int64
	whole := true
	for _, it := range items {
		if it.QtyMilli%1000 != 0 {
			whole = false
		}
		units += it.QtyMilli / 1000
	}
	n := int64(len(items))
	if whole {
		n = units
	}
	if n == 1 {
		return "1 item"
	}
	return fmt.Sprintf("%d items", n)
}

// Render produces ESC/POS bytes. widthCols: 48 (80mm) or 32 (58mm).
func Render(d ReceiptData, widthCols int) ([]byte, error) {
	var buf bytes.Buffer
	p := escpos.New(&buf)

	if err := writeShopHeader(p, d.Logo, d.StoreName, d.StoreAddress, d.StorePhone, d.KraPin, d.title(), widthCols); err != nil {
		return nil, err
	}
	if d.BuyerPin != "" {
		p.Write(truncate("Buyer PIN: "+d.BuyerPin, widthCols) + "\n")
		if !d.signed() {
			// Not "TAX INVOICE": that title belongs to invoices signed by
			// KRA eTIMS (control-unit number + QR).
			p.Write(truncate("Not a KRA eTIMS tax invoice", widthCols) + "\n")
		}
	}
	p.Write(strings.Repeat("-", widthCols) + "\n")

	p.Justify(escpos.JustifyLeft)
	p.Size(1, 1)
	p.Write(padlr("Receipt no:", d.OrderNumber, widthCols) + "\n")
	p.Write(padlr("Date:", truncate(d.When, widthCols-12), widthCols) + "\n")
	if d.Cashier != "" {
		p.Write(padlr("Served by:", truncate(d.Cashier, widthCols-11), widthCols) + "\n")
	}
	if d.Customer != "" {
		p.Write(padlr("Customer:", truncate(d.Customer, widthCols-10), widthCols) + "\n")
	}
	p.Write(strings.Repeat("-", widthCols) + "\n")

	// On a KRA-signed receipt each line carries its VAT letter (A-E), as
	// KRA's own sample receipts do.
	letters := d.signed()
	for _, it := range d.Items {
		p.Bold(true)
		for _, l := range wrap(it.Name, widthCols) {
			p.Write(l + "\n")
		}
		p.Bold(false)
		line := fmt.Sprintf("%s x %s", formatQtyMilli(it.QtyMilli), formatMoneyFull(it.UnitPriceCents, ""))
		amt := formatMoneyFull(it.LineTotalCents, "")
		if letters {
			tt := it.TaxType
			if tt == "" || tt == "X" {
				tt = "-"
			}
			amt += " " + tt
		}
		p.Write(padlr("  "+line, amt, widthCols) + "\n")
	}

	p.Write(strings.Repeat("-", widthCols) + "\n")
	p.Write(itemCount(d.Items) + "\n")
	p.Write(padlr("Subtotal", formatMoneyFull(d.SubtotalCents, d.Currency), widthCols) + "\n")
	if d.DiscountCents != 0 {
		lbl := "Discount"
		if d.DiscountLabel != "" {
			lbl = "Discount (" + d.DiscountLabel + ")"
		}
		p.Write(padlr(truncate(lbl, widthCols-14), "-"+formatMoneyFull(d.DiscountCents, ""), widthCols) + "\n")
	}
	if d.PointsCents != 0 {
		lbl := fmt.Sprintf("Points used (%d pts)", d.PointsPts)
		p.Write(padlr(truncate(lbl, widthCols-14), "-"+formatMoneyFull(d.PointsCents, ""), widthCols) + "\n")
	}
	if d.TaxCents != 0 {
		groups := models.VatBreakdown(d.Items)
		lbl := fmt.Sprintf("VAT (%s%%)", trimPct(d.TaxPercent))
		if d.TaxIncluded {
			lbl = fmt.Sprintf("VAT (%s%%, incl.)", trimPct(d.TaxPercent))
		}
		if groups != nil {
			lbl = "VAT"
			if d.TaxIncluded {
				lbl = "VAT (incl.)"
			}
		}
		if !d.TaxIncluded && d.PointsCents > 0 {
			lbl = "VAT in amount paid" // v1.11: points reduce VAT; doesn't add up row by row
		}
		p.Write(padlr(truncate(lbl, widthCols-14), formatMoneyFull(d.TaxCents, d.Currency), widthCols) + "\n")
		// v1.11 mixed rates: VAT analysis per rate (KRA wants the split).
		for _, g := range groups {
			l := "  " + models.VatGroupLabel(g, trimPct) + " on " + formatMoneyFull(g.GrossCents, "")
			p.Write(padlr(truncate(l, widthCols-12), formatMoneyFull(g.TaxCents, ""), widthCols) + "\n")
		}
	}
	writeTotal(p, "TOTAL", formatMoneyFull(d.TotalCents, d.Currency), widthCols)
	p.Write(strings.Repeat("-", widthCols) + "\n")
	for _, pl := range d.PayLines {
		if pl.NoAmount {
			for _, l := range wrap(pl.Label, widthCols) {
				p.Write(l + "\n")
			}
			continue
		}
		labelValue(p, pl.Label, formatMoneyFull(pl.Cents, ""), widthCols)
	}
	for _, n := range d.Notes {
		p.Write(truncate(n, widthCols) + "\n")
	}
	if d.OwedCents > 0 {
		p.Bold(true)
		p.Write(padlr("Owed:", formatMoneyFull(d.OwedCents, d.Currency), widthCols) + "\n")
		p.Bold(false)
		writeSignature(p, "Customer signature", widthCols)
	}
	if d.Cancelled {
		p.Align(escpos.JustifyCenter)
		p.Bold(true)
		p.Write("*** CANCELLED ***\n")
		p.Bold(false)
		if d.CancelReason != "" {
			for _, l := range wrap("Reason: "+d.CancelReason, widthCols) {
				p.Write(l + "\n")
			}
		}
		p.Justify(escpos.JustifyLeft)
	}
	for _, code := range d.GiftCards {
		p.Write(truncate("Gift card: "+code, widthCols) + "\n")
	}
	p.Write("\n")
	if d.Etims != nil {
		writeEtimsBlock(p, d.Etims, widthCols, d.QRNative)
	}

	writeFooter(p, d.Footer, widthCols)
	if err := p.PrintAndCut(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// writeTotal prints the big TOTAL line (double size when it fits).
func writeTotal(p *escpos.Escpos, label, amount string, widthCols int) {
	p.Bold(true)
	if len(amount)+len(label)+1 <= widthCols/2 {
		// double height and width: half the columns
		p.Size(2, 2)
		p.Write(padlr(label, amount, widthCols/2) + "\n")
	} else {
		p.Size(1, 2) // a very large total keeps full width, double height
		p.Write(padlr(label, amount, widthCols) + "\n")
	}
	p.Bold(false)
	p.Size(1, 1)
}

// writeSignature leaves room for the customer to sign.
func writeSignature(p *escpos.Escpos, label string, widthCols int) {
	p.Write("\n" + label + ":\n\n")
	p.Write(strings.Repeat("_", widthCols-4) + "\n")
}

// writeFooter prints the shop's footer, centred and wrapped.
func writeFooter(p *escpos.Escpos, footer string, widthCols int) {
	if strings.TrimSpace(footer) != "" {
		p.Align(escpos.JustifyCenter)
		for _, line := range wrap(footer, widthCols) {
			p.Write(line + "\n")
		}
		p.Justify(escpos.JustifyLeft)
	}
	p.Write("\n")
}

// MaskPhone hides the middle of a phone number on paper: 0712***678.
func MaskPhone(phone string) string {
	var d []byte
	for i := 0; i < len(phone); i++ {
		if phone[i] >= '0' && phone[i] <= '9' {
			d = append(d, phone[i])
		}
	}
	s := string(d)
	if strings.HasPrefix(s, "254") && len(s) == 12 {
		s = "0" + s[3:]
	}
	if len(s) < 7 {
		return s
	}
	return s[:4] + "***" + s[len(s)-3:]
}

// methodName is the plain name of a way to pay.
func methodName(method string) string {
	switch method {
	case models.MethodCash:
		return "Cash"
	case models.MethodMpesa:
		return "M-Pesa"
	case models.MethodAccount:
		return "Pay later"
	case models.MethodLayby:
		return "Lay-by instalments"
	case models.MethodCredit:
		return "Store credit"
	case models.MethodPaystack:
		return "Card / mobile money"
	}
	return method
}

// BuildReceiptData assembles the render payload from an order + settings.
func BuildReceiptData(o *models.Order, storeName, storeAddr, storePhone, footer, currency string) ReceiptData {
	when := o.PaidAtOrCreated()
	if t, err := time.Parse(time.RFC3339, when); err == nil {
		when = t.Local().Format("02/01/2006 15:04") // Kenya reads day-first
	}
	cancelled := o.Status == models.OrderVoided
	// Every leg prints with its amount and an HONEST label: a leg the
	// provider has not confirmed yet must never say "PAID" (cashiers
	// re-print pending orders from the order screen), and a cancelled
	// sale says the money was given back, not "PAID".
	var payLines []PayLine
	var notes []string
	var owed int64
	for _, pm := range o.Payments {
		if pm.Status == models.PaymentFailed {
			continue
		}
		if cancelled {
			label := methodName(pm.Method) + " - given back"
			if pm.Method == models.MethodAccount {
				label = "Pay later - cancelled"
			}
			payLines = append(payLines, PayLine{Label: label, Cents: pm.AmountCents})
			continue
		}
		done := pm.Status == models.PaymentCompleted
		switch pm.Method {
		case models.MethodCash:
			payLines = append(payLines, PayLine{Label: "PAID: Cash", Cents: pm.AmountCents})
			if pm.TenderedCents > pm.AmountCents {
				notes = append(notes,
					"Cash given: "+FormatMoney(pm.TenderedCents, currency),
					"Change: "+FormatMoney(pm.TenderedCents-pm.AmountCents, currency))
			}
		case models.MethodMpesa:
			label := "M-Pesa (not paid yet)"
			if done {
				label = "PAID: M-Pesa"
				if pm.MpesaReceipt != "" {
					label += " " + pm.MpesaReceipt
				}
			}
			if pm.Phone != "" {
				label += " " + MaskPhone(pm.Phone)
			}
			payLines = append(payLines, PayLine{Label: label, Cents: pm.AmountCents})
		case models.MethodAccount:
			label := "Pay later (paid since)"
			if !done {
				label = "Pay later (still owed)"
				owed += pm.AmountCents
			}
			payLines = append(payLines, PayLine{Label: label, Cents: pm.AmountCents})
		case models.MethodLayby:
			payLines = append(payLines, PayLine{Label: "PAID: lay-by instalments", Cents: pm.AmountCents})
		case models.MethodCredit:
			label := "PAID: Store credit"
			if !done {
				label = "Store credit (not paid yet)"
			}
			payLines = append(payLines, PayLine{Label: label, Cents: pm.AmountCents})
		case models.MethodPaystack:
			label := "Card / mobile money (not paid yet)"
			if done {
				label = "PAID: Card / mobile money"
			}
			payLines = append(payLines, PayLine{Label: label, Cents: pm.AmountCents})
		default:
			payLines = append(payLines, PayLine{Label: methodName(pm.Method), Cents: pm.AmountCents})
		}
	}
	return ReceiptData{
		StoreName: storeName, StoreAddress: storeAddr, StorePhone: storePhone,
		Footer: footer, OrderNumber: o.Number, When: when,
		Cashier: o.CashierName, Customer: o.CustomerName,
		Items: o.Items, SubtotalCents: o.SubtotalCents,
		DiscountCents: o.DiscountCents, DiscountLabel: o.DiscountLabel,
		TaxCents:    o.TaxCents,
		TaxPercent:  o.TaxPercent,
		TaxIncluded: o.TaxIncluded,
		TotalCents:  o.TotalCents, Currency: currency,
		PayLines: payLines, Notes: notes, OwedCents: owed,
		Cancelled: cancelled, CancelReason: o.VoidReason,
		BuyerPin: o.BuyerPIN,
	}
}

// formatQtyMilli renders a milli-unit quantity for the receipt: whole
// numbers plain ("2"), fractional with up to three decimals ("0.5").
func formatQtyMilli(m int64) string {
	if m%1000 == 0 {
		return fmt.Sprintf("%d", m/1000)
	}
	s := fmt.Sprintf("%.3f", float64(m)/1000.0)
	s = strings.TrimRight(s, "0")
	s = strings.TrimRight(s, ".")
	return s
}

// writeEtimsBlock prints the KRA control-unit block of a signed sale (or a
// one-line note while it is still being sent).
func writeEtimsBlock(p *escpos.Escpos, st *models.EtimsStamp, widthCols int, native bool) {
	if st.Status != "signed" {
		p.Align(escpos.JustifyCenter)
		p.Write(truncate("KRA eTIMS: sending to KRA", widthCols) + "\n\n")
		p.Justify(escpos.JustifyLeft)
		return
	}
	p.Write(strings.Repeat("-", widthCols) + "\n")
	p.Align(escpos.JustifyCenter)
	p.Bold(true)
	p.Write("SCU INFORMATION\n")
	p.Bold(false)
	p.Justify(escpos.JustifyLeft)
	row := func(k, v string) { labelValue(p, k, v, widthCols) }
	row("Date:", EtimsDate(st.SdcDateTime))
	row("SCU ID:", st.SdcID)
	row("CU invoice:", fmt.Sprintf("%s/%d", st.SdcID, st.CurRcptNo))
	row("Receipt no:", fmt.Sprintf("%d/%d NS", st.CurRcptNo, st.TotRcptNo))
	row("Internal data:", st.IntrlData)
	row("Signature:", st.RcptSign)
	if st.MrcNo != "" {
		row("MRC no:", st.MrcNo)
	}
	if st.QR != "" {
		p.Align(escpos.JustifyCenter) // sent now: the QR picture goes before any text
		printed := false
		if !native {
			// ~45% of the paper width: 58mm = 384 dots, 80mm = 576 dots
			px := 256
			if widthCols < 40 {
				px = 176
			}
			if img := QRImage(st.QR, px); img != nil {
				if _, err := p.PrintImage(img); err == nil {
					printed = true
				}
			}
		}
		if !printed {
			size := uint8(5)
			if widthCols < 40 {
				size = 4
			}
			_, _ = p.QRCode(st.QR, true, size, escpos.QRCodeErrorCorrectionLevelM)
		}
		p.Write("\n")
		p.Justify(escpos.JustifyLeft)
	}
	p.Write(strings.Repeat("-", widthCols) + "\n")
}

// EtimsDate turns KRA's yyyyMMddHHmmss into 14/11/2026 14:30:05.
func EtimsDate(s string) string {
	if len(s) != 14 {
		return s
	}
	return s[6:8] + "/" + s[4:6] + "/" + s[0:4] + " " + s[8:10] + ":" + s[10:12] + ":" + s[12:14]
}

// QRImage renders text as a QR code image (medium error correction, quiet
// zone included), scaled to px pixels. nil when the text can't be encoded.
func QRImage(text string, px int) image.Image {
	q, err := qrcode.New(text, qrcode.Medium)
	if err != nil {
		return nil
	}
	return q.Image(px)
}
