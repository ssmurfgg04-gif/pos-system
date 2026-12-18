// Package scale reads shop-scale output for the till (v1.15).
//
// Two halves:
//
//   - label.go: barcodes that a shop's label scale prints with the weight
//     or the price inside (EAN-13 labels starting 20-29 at butcheries and
//     greengrocers). The idea of a token pattern comes from OpenSourcePOS
//     (app/Libraries/Token_lib.php, MIT); this code is written fresh for
//     LedgerPOS's milli-unit quantities and integer cents.
//   - serial*.go: reading the weight from a scale wired to the till PC
//     over a serial (COM / ttyUSB) port.
//
// A label format is a pattern the same length as the barcode, one symbol
// per digit:
//
//	0-9  this digit must match (the shop's prefix, e.g. "21")
//	I    item code (matched to a product's barcode or SKU)
//	W    weight in thousandths of a kilogram or litre (grams, ml)
//	P    price, in shillings (scale_label_price_decimals sets cents)
//	X    any digit, ignored (a flag digit some scales print)
//	C    check digit, verified (GTIN mod 10), only as the last symbol
//
// "21IIIIIWWWWWC" reads 2100123012345 as item 00123, 1.234 kg.
package scale

import (
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
)

// Kinds of value a label carries.
const (
	KindWeight = "weight"
	KindPrice  = "price"
)

// MaxFormats caps how many label formats a shop can configure.
const MaxFormats = 8

// Label is what a scale barcode says.
type Label struct {
	Format   string `json:"format"`
	ItemCode string `json:"itemCode"` // digits as printed, leading zeros kept
	Kind     string `json:"kind"`     // weight | price
	// Value is thousandths of a kg/l for a weight, cents for a price.
	Value int64 `json:"value"`
}

// ValidateFormat checks one label pattern.
func ValidateFormat(f string) error {
	n := len(f)
	if n < 8 || n > 18 {
		return fmt.Errorf("scale label format %q must be 8 to 18 symbols, one for each digit of the barcode", f)
	}
	if f[0] < '0' || f[0] > '9' {
		return fmt.Errorf("scale label format %q must start with the shop's prefix digits, like 21", f)
	}
	runs := map[byte]int{}
	var prev byte
	for i := 0; i < n; i++ {
		c := f[i]
		switch {
		case c >= '0' && c <= '9', c == 'X':
		case c == 'I', c == 'W', c == 'P':
			if c != prev {
				runs[c]++
			}
		case c == 'C':
			if i != n-1 {
				return fmt.Errorf("scale label format %q: the check digit C can only be last", f)
			}
		default:
			return fmt.Errorf("scale label format %q: use only digits and the letters I, W, P, X and C", f)
		}
		prev = c
	}
	if runs['I'] != 1 {
		return fmt.Errorf("scale label format %q needs one group of I for the item code", f)
	}
	if runs['W']+runs['P'] != 1 {
		return fmt.Errorf("scale label format %q needs one group of W (weight) or P (price), not both", f)
	}
	if strings.Count(f, "W") > 7 || strings.Count(f, "P") > 9 || strings.Count(f, "I") > 13 {
		return fmt.Errorf("scale label format %q has too many digits for one value", f)
	}
	return nil
}

// ParseFormats splits the setting (comma or space separated) and checks
// each pattern. An empty setting is no formats.
func ParseFormats(s string) ([]string, error) {
	fields := strings.FieldsFunc(strings.ToUpper(s), func(r rune) bool { return r == ',' || r == ' ' || r == ';' || r == '\n' })
	if len(fields) > MaxFormats {
		return nil, fmt.Errorf("at most %d scale label formats", MaxFormats)
	}
	for _, f := range fields {
		if err := ValidateFormat(f); err != nil {
			return nil, err
		}
	}
	return fields, nil
}

// CheckDigitOK verifies a GTIN (EAN-8, UPC-A, EAN-13, GTIN-14) check digit.
func CheckDigitOK(code string) bool {
	if len(code) < 2 {
		return false
	}
	sum := 0
	for i := len(code) - 2; i >= 0; i-- {
		d := int(code[i] - '0')
		if (len(code)-2-i)%2 == 0 {
			d *= 3
		}
		sum += d
	}
	return (10-sum%10)%10 == int(code[len(code)-1]-'0')
}

// Match reads code with the first format that fits. priceDecimals is how
// many of the P digits are cents (0 for whole shillings, 2 for cents).
func Match(formats []string, code string, priceDecimals int) (*Label, bool) {
	code = strings.TrimSpace(code)
	if code == "" {
		return nil, false
	}
	for _, c := range code {
		if c < '0' || c > '9' {
			return nil, false
		}
	}
	for _, f := range formats {
		if l, ok := matchOne(f, code, priceDecimals); ok {
			return l, true
		}
	}
	return nil, false
}

func matchOne(f, code string, priceDecimals int) (*Label, bool) {
	if len(f) != len(code) {
		return nil, false
	}
	var item, val strings.Builder
	kind := ""
	for i := 0; i < len(f); i++ {
		switch c := f[i]; c {
		case 'I':
			item.WriteByte(code[i])
		case 'W':
			kind = KindWeight
			val.WriteByte(code[i])
		case 'P':
			kind = KindPrice
			val.WriteByte(code[i])
		case 'X':
		case 'C':
			if !CheckDigitOK(code) {
				return nil, false
			}
		default:
			if code[i] != c {
				return nil, false
			}
		}
	}
	v, err := strconv.ParseInt(val.String(), 10, 64)
	if err != nil || v <= 0 {
		return nil, false
	}
	if kind == KindPrice {
		switch {
		case priceDecimals <= 0:
			v *= 100
		case priceDecimals == 1:
			v *= 10
		}
	}
	return &Label{Format: f, ItemCode: item.String(), Kind: kind, Value: v}, true
}

// ItemCodeMatches reports whether a product barcode or SKU is the item
// code on a label: the same digits once leading zeros are dropped, so a
// product saved as "123" matches item 00123.
func ItemCodeMatches(itemCode, candidate string) bool {
	candidate = strings.TrimSpace(candidate)
	if candidate == "" {
		return false
	}
	for _, c := range candidate {
		if c < '0' || c > '9' {
			return false
		}
	}
	a := strings.TrimLeft(itemCode, "0")
	b := strings.TrimLeft(candidate, "0")
	return a != "" && a == b
}

// ErrWholeUnits is returned when a label would sell part of a product that
// is only sold whole.
var ErrWholeUnits = errors.New("this product is sold in whole units, so a scale label can't sell part of one")

// QtyMilli turns a label into the line quantity for a product: weight
// labels give the weight (grams become ×1000 for a product sold by the
// gram), price labels divide by the product's price. maxQty caps it.
func QtyMilli(l *Label, unit string, unitPriceCents int64, allowFraction bool, maxQty int64) (int64, error) {
	var q int64
	switch l.Kind {
	case KindWeight:
		q = l.Value
		if unit == "g" || unit == "ml" {
			q = l.Value * 1000
		}
	case KindPrice:
		if unitPriceCents <= 0 {
			return 0, errors.New("this product has no price, so a price label can't be read")
		}
		q = int64(math.Round(float64(l.Value) * 1000 / float64(unitPriceCents)))
	default:
		return 0, errors.New("unknown scale label")
	}
	if q <= 0 {
		return 0, errors.New("the scale label's quantity rounds to nothing")
	}
	if q > maxQty {
		return 0, errors.New("the scale label's quantity exceeds maximum")
	}
	if !allowFraction && q%1000 != 0 {
		return 0, ErrWholeUnits
	}
	return q, nil
}
