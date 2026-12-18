package services

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"posapp/internal/models"
	"posapp/internal/scale"
)

// gtin appends the check digit to 12 digits.
func gtin(s string) string {
	for d := byte('0'); d <= '9'; d++ {
		if scale.CheckDigitOK(s + string(d)) {
			return s + string(d)
		}
	}
	panic(s)
}

func TestScaleLabelsReadTheCatalogue(t *testing.T) {
	f := newMoneyTill(t)
	s := f.s
	// Beef by the kilo at KES 700, scale PLU 123 saved as its barcode.
	s.db.Exec(`INSERT INTO products (sku, name, category_id, price_cents, stock_qty_milli, unit, allow_fraction, barcode)
		SELECT 'BEEF', 'Beef', id, 70000, 20000, 'kg', 1, '123' FROM categories LIMIT 1`)
	// Bread, whole loaves at KES 50, PLU 45 as its SKU.
	s.db.Exec(`INSERT INTO products (sku, name, category_id, price_cents, stock_qty_milli, unit, allow_fraction)
		SELECT '00045', 'Bread', id, 5000, 20000, 'pc', 0 FROM categories LIMIT 1`)

	weight := gtin("210012301234") // 1.234 kg of item 123
	if _, err := s.ReadScaleLabel(weight); !errors.Is(err, ErrNotFound) {
		t.Fatalf("labels are off by default: %v", err)
	}
	if _, err := s.settings.Update(map[string]string{"scale_labels_enabled": "true"}); err != nil {
		t.Fatal(err)
	}
	r, err := s.ReadScaleLabel(weight)
	if err != nil || r.ProductName != "Beef" || r.QtyMilli != 1234 || r.Kind != scale.KindWeight {
		t.Fatalf("weight label: %+v %v", r, err)
	}
	// The till sells it as an ordinary 1.234 kg line at the catalogue price.
	o, err := s.Checkout(context.Background(), f.principal(), models.CheckoutRequest{
		Items: []models.CheckoutItem{{ProductID: r.ProductID, QtyMilli: r.QtyMilli}}, PaymentMethod: "cash",
	})
	if err != nil || o.TotalCents != 86380 {
		t.Fatalf("sale: %v %+v", err, o)
	}

	// Price labels: KES 150 of bread is 3 loaves; KES 160 is not whole.
	r, err = s.ReadScaleLabel(gtin("220004500150"))
	if err != nil || r.ProductName != "Bread" || r.QtyMilli != 3000 {
		t.Fatalf("price label: %+v %v", r, err)
	}
	if _, err := s.ReadScaleLabel(gtin("220004500160")); err == nil || !strings.Contains(err.Error(), "scale label") {
		t.Fatalf("part of a loaf: %v", err)
	}
	// An ordinary barcode and an unknown item fall through as not found.
	for _, c := range []string{"5901234123457", gtin("210099901000")} {
		if _, err := s.ReadScaleLabel(c); !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s: %v", c, err)
		}
	}
	// Two products with the same item code is the shop's to fix.
	s.db.Exec(`INSERT INTO products (sku, name, category_id, price_cents, stock_qty_milli, unit, allow_fraction, barcode)
		SELECT 'GOAT', 'Goat', id, 80000, 20000, 'kg', 1, '0123' FROM categories LIMIT 1`)
	if _, err := s.ReadScaleLabel(weight); err == nil || !strings.Contains(err.Error(), "two products") {
		t.Fatalf("clash: %v", err)
	}
	// An inactive product is not on sale.
	s.db.Exec(`UPDATE products SET is_active = 0 WHERE sku = 'GOAT'`)
	if r, err := s.ReadScaleLabel(weight); err != nil || r.ProductName != "Beef" {
		t.Fatalf("inactive ignored: %+v %v", r, err)
	}
}

func TestScaleSettingsAreChecked(t *testing.T) {
	f := newMoneyTill(t)
	bad := map[string]string{
		"scale_label_formats":        "IIIIIIWWWWWWC",
		"scale_label_price_decimals": "3",
		"scale_port":                 "/etc/passwd",
		"scale_baud":                 "1234",
		"scale_request":              strings.Repeat("W", 17),
	}
	for k, v := range bad {
		if _, err := f.s.settings.Update(map[string]string{k: v}); err == nil {
			t.Errorf("%s=%q must be refused", k, v)
		}
	}
	good := map[string]string{"scale_label_formats": "20IIIIIPPPPPC", "scale_port": "COM3", "scale_baud": "4800", "scale_request": `W\r`}
	if _, err := f.s.settings.Update(good); err != nil {
		t.Fatal(err)
	}
	cfg := f.s.ScaleConfig()
	if len(cfg.Formats) != 1 || !cfg.ScaleSet || cfg.LabelsEnabled {
		t.Fatalf("config: %+v", cfg)
	}
}

func TestReadScaleUsesTheTillsPort(t *testing.T) {
	f := newMoneyTill(t)
	old := scaleRead
	defer func() { scaleRead = old }()
	var gotPort, gotReq string
	var gotBaud int
	scaleRead = func(port string, baud int, req string, _ time.Duration) (scale.Reading, error) {
		gotPort, gotBaud, gotReq = port, baud, req
		if port == "" {
			return scale.Reading{}, scale.ErrNoScale
		}
		return scale.Reading{WeightMilli: 750, Stable: true}, nil
	}
	if _, err := f.s.ReadScale(); !errors.Is(err, scale.ErrNoScale) {
		t.Fatalf("no port: %v", err)
	}
	f.s.settings.Update(map[string]string{"scale_port": "/dev/ttyUSB0", "scale_baud": "19200", "scale_request": "P"})
	r, err := f.s.ReadScale()
	if err != nil || r.WeightMilli != 750 || gotPort != "/dev/ttyUSB0" || gotBaud != 19200 || gotReq != "P" {
		t.Fatalf("read: %+v %v %s %d %s", r, err, gotPort, gotBaud, gotReq)
	}
}
