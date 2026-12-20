package printer

import (
	"bytes"
	"image"
	"image/color"
	"strings"
	"testing"

	"posapp/internal/models"
)

func TestFormatMoney(t *testing.T) {
	cases := []struct {
		cents  int64
		symbol string
		want   string
	}{
		{55000, "KES", "KES 550.00"},
		{123456789, "KES", "KES 1,234,567.89"},
		{5, "KES", "KES 0.05"},
		{0, "KES", "KES 0.00"},
		{100, "", "1.00"},
		{-250, "KES", "-KES 2.50"},
	}
	for _, c := range cases {
		got := FormatMoney(c.cents, c.symbol)
		if got != c.want {
			t.Errorf("FormatMoney(%d, %q) = %q, want %q", c.cents, c.symbol, got, c.want)
		}
	}
}

func sampleOrder() *models.Order {
	return &models.Order{
		Number: "ORD202609110001", Status: models.OrderPaid,
		SubtotalCents: 100000, TaxCents: 13793, TotalCents: 100000,
		CashierName: "Alex", CustomerName: "Jane",
		CreatedAt: "2026-09-11T10:00:00Z", PaidAt: "2026-09-11T10:01:00Z",
		Items: []models.OrderItem{
			{ID: 1, ProductID: 1, Name: "Classic Cotton Tee, Black", SKU: "TS-001", QtyMilli: 1000, UnitPriceCents: 55000, LineTotalCents: 55000},
			{ID: 2, ProductID: 5, Name: "Ceramic Mug — 11oz", SKU: "MG-001", QtyMilli: 1000, UnitPriceCents: 45000, LineTotalCents: 45000},
		},
		Payments: []models.Payment{
			{ID: 1, OrderID: 1, Method: models.MethodMpesa, Mode: models.ModeSTK, AmountCents: 100000, Status: models.PaymentCompleted, MpesaReceipt: "NLJ7RT61SV", Phone: "254722123456"},
		},
	}
}

func TestRender80mm(t *testing.T) {
	data := BuildReceiptData(sampleOrder(), "My Store", "12 Market St", "+254 700 000000", "Thank you!", "KES")
	raw, err := Render(data, 48)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if len(raw) == 0 {
		t.Fatal("empty render")
	}
	text := extractPrintable(raw)
	for _, want := range []string{
		"MY STORE", "ORD202609110001", "Classic Cotton Tee",
		"Ceramic Mug", "TOTAL", "KES 1,000.00", "NLJ7RT61SV", "Thank you!",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("80mm receipt missing %q", want)
		}
	}
	// ESC @ (init) and GS V (cut) must be present.
	if !bytes.Contains(raw, []byte{0x1b, 0x40}) {
		t.Error("missing ESC @ initialize")
	}
	if !bytes.Contains(raw, []byte{0x1d, 0x56}) {
		t.Error("missing GS V cut")
	}
}

func TestRender58mmTruncates(t *testing.T) {
	data := BuildReceiptData(sampleOrder(), "My Store", "12 Market St", "+254 700 000000", "Thank you!", "KES")
	raw, err := Render(data, 32)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	text := extractPrintable(raw)
	// Long names truncated but the cut marker survives.
	if !strings.Contains(text, "Ceramic Mug") && !strings.Contains(text, "Ceramic M") {
		t.Error("58mm should still include (truncated) item names")
	}
	if !bytes.Contains(raw, []byte{0x1d, 0x56}) {
		t.Error("58mm receipt missing cut")
	}
}

func extractPrintable(raw []byte) string {
	var b strings.Builder
	for _, c := range raw {
		if c >= 0x20 && c < 0x7f {
			b.WriteByte(c)
		} else if c >= 0x80 {
			b.WriteRune(' ') // UTF-8 continuation bytes etc.
		} else {
			b.WriteByte(' ')
		}
	}
	return b.String()
}

func TestTargetParsing(t *testing.T) {
	defer func(g string) { goos = g }(goos)
	goos = "linux" // the Linux device names below; Windows rules: v117 tests
	cases := []struct {
		raw    string
		valid  bool
		enable bool
	}{
		{"", true, false},
		{"tcp://192.168.1.200:9100", true, true},
		{"file:///dev/usb/lp0", true, true},
		{"http://printer", false, true},
		{"192.168.1.200", false, true},
	}
	for _, c := range cases {
		tg := Target(c.raw)
		if tg.Valid() != c.valid {
			t.Errorf("Target(%q).Valid() = %v, want %v", c.raw, tg.Valid(), c.valid)
		}
		if tg.Enabled() != c.enable {
			t.Errorf("Target(%q).Enabled() = %v, want %v", c.raw, tg.Enabled(), c.enable)
		}
	}
	// Unsupported scheme must fail to open.
	if _, err := Target("http://printer").Open(); err == nil {
		t.Error("http target should not open")
	}
}

func TestFileTargetLockedToUSB(t *testing.T) {
	defer func(g string) { goos = g }(goos)
	goos = "linux"
	// Arbitrary file targets would let a compromised admin truncate
	// files (worker opens write-only).
	for _, bad := range []string{"file:///etc/passwd", "file://C:/Windows/win.ini", "file://./pos.db"} {
		if Target(bad).Valid() {
			t.Errorf("target %q must be rejected", bad)
		}
		if _, err := Target(bad).Open(); err == nil {
			t.Errorf("open %q must fail", bad)
		}
	}
	for _, good := range []string{"", "tcp://192.168.1.200:9100", "file:///dev/usb/lp0"} {
		if !Target(good).Valid() {
			t.Errorf("target %q must be valid", good)
		}
	}
}

func TestRenderWithLogoEmitsRaster(t *testing.T) {
	// 16x16 solid black square → GS v 0 raster header must appear.
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			img.Set(x, y, color.Black)
		}
	}
	data := BuildReceiptData(sampleOrder(), "My Store", "", "", "", "KES")
	data.Logo = img
	raw, err := Render(data, 48)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if !bytes.Contains(raw, []byte{0x1D, 'v', 48, 0}) {
		t.Error("logo render missing GS v 0 raster header")
	}
	// Without a logo the raster header must be absent.
	data.Logo = nil
	raw, err = Render(data, 48)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if bytes.Contains(raw, []byte{0x1D, 'v', 48, 0}) {
		t.Error("logo-less render must not contain raster data")
	}
}

func TestScaleToWidthKeepsAspect(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 100, 50))
	scaled := scaleToWidth(img, 200)
	if scaled.Bounds().Dx() != 200 || scaled.Bounds().Dy() != 100 {
		t.Fatalf("want 200x100, got %v", scaled.Bounds())
	}
	tall := image.NewRGBA(image.Rect(0, 0, 10, 1000))
	if h := scaleToWidth(tall, 100).Bounds().Dy(); h != 256 {
		t.Fatalf("tall logo height should cap at 256, got %d", h)
	}
	if scaleToWidth(image.NewRGBA(image.Rect(0, 0, 0, 0)), 100) != nil {
		t.Fatal("empty image must yield nil")
	}
}

// v1.10: a KRA-signed sale prints TAX INVOICE, the SCU block and a QR
// (ESC/POS GS ( k); an unsigned one prints only a "sending" note.
func TestRenderEtimsSignedReceipt(t *testing.T) {
	d := ReceiptData{StoreName: "Shop", OrderNumber: "ORD1", When: "14/11/2026 14:30",
		Items:         []models.OrderItem{{Name: "Tee", QtyMilli: 1000, UnitPriceCents: 55000, LineTotalCents: 55000}},
		SubtotalCents: 55000, TotalCents: 55000,
		Etims: &models.EtimsStamp{Status: "signed", CurRcptNo: 7, TotRcptNo: 7, SdcID: "KRACU0100000001",
			IntrlData: "INTRLDATA", RcptSign: "SIGNATURE1", SdcDateTime: "20261114143005", QR: "https://etims.kra.go.ke/x?Data=1"}}
	out, err := Render(d, 48)
	if err != nil {
		t.Fatal(err)
	}
	s := string(out)
	for _, want := range []string{"TAX INVOICE", "SCU INFORMATION", "KRACU0100000001/7", "SIGNATURE1", "14/11/2026 14:30:05", "\x1dv0"} {
		if !strings.Contains(s, want) {
			t.Errorf("signed receipt missing %q", want)
		}
	}
	if strings.Contains(s, "\x1d(k") {
		t.Error("default QR must be a raster image (works on every printer), not GS ( k")
	}
	// native mode: the printer's own QR command
	d.QRNative = true
	out, _ = Render(d, 48)
	if !strings.Contains(string(out), "\x1d(k") {
		t.Error("native QR mode must use GS ( k")
	}
	d.QRNative = false
	d.Etims = &models.EtimsStamp{Status: "pending"}
	out, _ = Render(d, 48)
	if s = string(out); strings.Contains(s, "TAX INVOICE") || !strings.Contains(s, "sending to KRA") {
		t.Errorf("pending receipt must not claim TAX INVOICE")
	}
}

// The vendored encoder produces a scannable-size QR for a KRA URL.
func TestQRImageForKRAURL(t *testing.T) {
	img := QRImage("https://etims.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data=P051234567X00ABCDEFGHIJKLMNOP", 256)
	if img == nil || img.Bounds().Dx() != 256 {
		t.Fatalf("QR image: %v", img)
	}
}

// M2: a customer or product name carrying a cash-drawer pulse
// (DLE DC4 fn=1 m=0 t=5) must print as text and never open the drawer.
func TestRenderStripsInjectedDrawerPulse(t *testing.T) {
	pulse := "\x10\x14\x01\x00\x05"
	o := sampleOrder()
	o.CustomerName = "Jane" + pulse
	o.Items[0].Name = "Tee" + pulse + "\x1dV\x00"
	raw, err := Render(BuildReceiptData(o, "My Store", "", "", "", "KES"), 48)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if bytes.Contains(raw, []byte(pulse)) || bytes.Contains(raw, []byte{0x10, 0x14}) {
		t.Fatal("drawer-pulse bytes from receipt text reached the printer")
	}
	if !bytes.Contains(raw, []byte{0x1d, 0x56}) {
		t.Error("the printer's own cut command must still be sent")
	}
	if text := extractPrintable(raw); !strings.Contains(text, "Jane") || !strings.Contains(text, "Tee") {
		t.Errorf("names must still print: %q", text)
	}
}
