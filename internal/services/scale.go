package services

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"posapp/internal/models"
	"posapp/internal/scale"
)

// v1.15 shop scales: labels with the weight or price in the barcode, and a
// scale wired to the till. See internal/scale for the formats.

// ScaleConfig is what the till needs to read scale labels and the scale.
type ScaleConfig struct {
	LabelsEnabled bool     `json:"labelsEnabled"`
	Formats       []string `json:"formats"`
	PriceDecimals int      `json:"priceDecimals"`
	ScaleSet      bool     `json:"scaleSet"` // a scale port is set on this till
}

// ScaleLabelResult is a scale label read against the catalogue.
type ScaleLabelResult struct {
	ProductID   int64  `json:"productId"`
	ProductName string `json:"productName"`
	Kind        string `json:"kind"`      // weight | price
	Value       int64  `json:"value"`     // thousandths of a kg, or cents
	QtyMilli    int64  `json:"qtyMilli"`  // the line's quantity
	ItemCode    string `json:"itemCode"`  // as printed
	LabelCode   string `json:"labelCode"` // the whole barcode
}

// ScaleConfig reads the scale settings.
func (s *Service) ScaleConfig() ScaleConfig {
	// An install that never saved the setting reads the shipped default
	// (the common EAN-13 weight and price layouts).
	fs, _ := scale.ParseFormats(s.settings.GetString("scale_label_formats", "21IIIIIWWWWWC,22IIIIIPPPPPC"))
	if fs == nil {
		fs = []string{}
	}
	return ScaleConfig{
		LabelsEnabled: s.settings.GetBool("scale_labels_enabled", false),
		Formats:       fs,
		PriceDecimals: s.settings.GetInt("scale_label_price_decimals", 0),
		ScaleSet:      s.settings.Get("scale_port") != "",
	}
}

// ReadScaleLabel finds the product and quantity on a scale label. It
// answers ErrNotFound when the code is no scale label or no product has
// its item code, so the till can fall back to an ordinary barcode.
func (s *Service) ReadScaleLabel(code string) (*ScaleLabelResult, error) {
	cfg := s.ScaleConfig()
	if !cfg.LabelsEnabled {
		return nil, ErrNotFound
	}
	l, ok := scale.Match(cfg.Formats, code, cfg.PriceDecimals)
	if !ok {
		return nil, ErrNotFound
	}
	trimmed := strings.TrimLeft(l.ItemCode, "0")
	if trimmed == "" {
		return nil, ErrNotFound
	}
	rows, err := s.db.Query(s.db.Rebind(`SELECT id, name, sku, barcode, unit, allow_fraction, price_cents
		FROM products WHERE is_active = 1 AND (barcode LIKE ? OR sku LIKE ?) ORDER BY id`), "%"+trimmed, "%"+trimmed)
	if err != nil {
		return nil, err
	}
	type cand struct {
		id               int64
		name, unit       string
		frac             bool
		price            int64
		byBarcode, bySKU bool
	}
	var hits []cand
	for rows.Next() {
		var c cand
		var sku, barcode string
		var frac int
		if err := rows.Scan(&c.id, &c.name, &sku, &barcode, &c.unit, &frac, &c.price); err != nil {
			rows.Close()
			return nil, err
		}
		c.frac = frac == 1
		c.byBarcode = scale.ItemCodeMatches(l.ItemCode, barcode)
		c.bySKU = scale.ItemCodeMatches(l.ItemCode, sku)
		if c.byBarcode || c.bySKU {
			hits = append(hits, c)
		}
	}
	rows.Close()
	// A product whose barcode is the item code wins over one whose SKU is.
	var pick []cand
	for _, c := range hits {
		if c.byBarcode {
			pick = append(pick, c)
		}
	}
	if len(pick) == 0 {
		pick = hits
	}
	if len(pick) == 0 {
		return nil, ErrNotFound
	}
	if len(pick) > 1 {
		return nil, fmt.Errorf("two products use scale label item code %s; give one of them another barcode", l.ItemCode)
	}
	c := pick[0]
	q, err := scale.QtyMilli(l, c.unit, c.price, c.frac, models.MaxOrderQtyMilli)
	if err != nil {
		return nil, fmt.Errorf("%s: scale label: %s", c.name, err.Error())
	}
	return &ScaleLabelResult{ProductID: c.id, ProductName: c.name, Kind: l.Kind, Value: l.Value,
		QtyMilli: q, ItemCode: l.ItemCode, LabelCode: strings.TrimSpace(code)}, nil
}

// One reader at a time: two cashiers pressing Weigh must not open the
// same port twice.
var scaleMu sync.Mutex

// scaleRead is swapped in tests.
var scaleRead = scale.Read

// ReadScale weighs on the scale wired to this till.
func (s *Service) ReadScale() (scale.Reading, error) {
	scaleMu.Lock()
	defer scaleMu.Unlock()
	return scaleRead(s.settings.Get("scale_port"), s.settings.GetInt("scale_baud", 9600), s.settings.Get("scale_request"), 2*time.Second)
}
