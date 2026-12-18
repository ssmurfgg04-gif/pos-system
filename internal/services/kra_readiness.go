package services

// kra_readiness.go — v1.15.0 "Is this shop ready for KRA?" One score out of
// 100 for the owner, built from things LedgerPOS already knows: is eTIMS
// connected, is the business PIN well formed, does every product carry a KRA
// item class and tax type, and is the send queue clear. Read-only: it only
// explains, it never changes a setting.

import (
	"fmt"
	"regexp"
	"strings"
	"time"
)

// ReadinessCheck is one line of the score: what was checked, whether it
// passed, the points it is worth and a plain sentence on what to do.
type ReadinessCheck struct {
	Key    string `json:"key"`
	Label  string `json:"label"`
	OK     bool   `json:"ok"`
	Points int    `json:"points"` // earned
	Max    int    `json:"max"`
	Detail string `json:"detail"`
}

type KraReadiness struct {
	Score  int              `json:"score"` // 0..100
	Checks []ReadinessCheck `json:"checks"`
}

// readinessInputs is everything the score needs, gathered once so the
// arithmetic stays a pure function the tests can drive directly.
type readinessInputs struct {
	Enabled, Connected bool
	KraPin             string
	DefaultClsCd       string
	ActiveProducts     int
	NoClass            int // active products with no KRA item class of their own
	BadTax             int // active products whose own tax type is set but not A-E
	Failed             int
	StalePending       int // pending sends older than an hour
	BranchWarning      string
}

var kraPinRe = regexp.MustCompile(`^[A-Z]\d{9}[A-Z]$`)

func scoreKraReadiness(in readinessInputs) KraReadiness {
	r := KraReadiness{Checks: []ReadinessCheck{}}
	add := func(key, label string, max, pts int, detail string) {
		if pts < 0 {
			pts = 0
		}
		if pts > max {
			pts = max
		}
		r.Checks = append(r.Checks, ReadinessCheck{Key: key, Label: label, OK: pts == max, Points: pts, Max: max, Detail: detail})
		r.Score += pts
	}

	// 1. Connected (30).
	switch {
	case in.Enabled && in.Connected:
		add("connected", "eTIMS connected", 30, 30, "Sales are being signed by KRA.")
	case in.Enabled:
		add("connected", "eTIMS connected", 30, 0, "eTIMS is switched on but LedgerPOS Cloud can't see the KRA device. Check the internet, then reconnect in Settings → eTIMS.")
	default:
		add("connected", "eTIMS connected", 30, 0, "Connect this shop's OSCU device in Settings → eTIMS.")
	}

	// 2. Business PIN (15).
	pin := strings.ToUpper(strings.TrimSpace(in.KraPin))
	switch {
	case pin == "":
		add("pin", "Business KRA PIN", 15, 0, "No KRA PIN is saved, so receipts can't show it.")
	case !kraPinRe.MatchString(pin):
		add("pin", "Business KRA PIN", 15, 0, fmt.Sprintf("%q doesn't look like a KRA PIN (one letter, nine digits, one letter).", pin))
	default:
		add("pin", "Business KRA PIN", 15, 15, "PIN "+pin+" is in the right format.")
	}

	// 3. Item classes and tax types (20). With a shop-wide default class,
	// products without their own still send (worth full points, with a
	// note); without a default, every product needs its own.
	switch {
	case in.ActiveProducts == 0:
		add("items", "Products have KRA item classes", 20, 20, "No products yet.")
	case in.BadTax > 0:
		pts := 20 * (in.ActiveProducts - in.BadTax) / in.ActiveProducts
		add("items", "Products have KRA item classes", 20, pts, fmt.Sprintf("%d product(s) have a tax type KRA won't accept. Pick A to E on each.", in.BadTax))
	case in.NoClass == 0:
		add("items", "Products have KRA item classes", 20, 20, "Every product has its own KRA item class.")
	case strings.TrimSpace(in.DefaultClsCd) != "":
		add("items", "Products have KRA item classes", 20, 20, fmt.Sprintf("%d product(s) use the shop's default class %s. That's fine if it fits them.", in.NoClass, in.DefaultClsCd))
	default:
		pts := 20 * (in.ActiveProducts - in.NoClass) / in.ActiveProducts
		add("items", "Products have KRA item classes", 20, pts, fmt.Sprintf("%d product(s) have no KRA item class and there is no shop default. Set a default in Settings → eTIMS.", in.NoClass))
	}

	// 4. Send queue (25).
	switch {
	case in.Failed > 0:
		add("queue", "Send queue clear", 25, 0, fmt.Sprintf("%d sale(s) KRA refused. Open Settings → eTIMS to see why and retry.", in.Failed))
	case in.StalePending > 0:
		add("queue", "Send queue clear", 25, 10, fmt.Sprintf("%d sale(s) have waited over an hour to reach KRA. Check the internet.", in.StalePending))
	default:
		add("queue", "Send queue clear", 25, 25, "Nothing is stuck.")
	}

	// 5. One branch (10).
	if strings.TrimSpace(in.BranchWarning) != "" {
		add("branch", "Tills report as one branch", 10, 0, in.BranchWarning)
	} else {
		add("branch", "Tills report as one branch", 10, 10, "No sign of a second branch on this device.")
	}
	return r
}

// KraReadinessFor scores this shop. st is the eTIMS status the caller
// already fetched (so the page makes one cloud call, not two).
func (s *Service) KraReadinessFor(st EtimsStatus) KraReadiness {
	in := readinessInputs{Enabled: st.Enabled, KraPin: s.settings.Get("kra_pin"), Failed: st.Failed, BranchWarning: st.BranchWarning}
	if st.Device != nil {
		in.Connected, _ = st.Device["connected"].(bool)
		in.DefaultClsCd, _ = st.Device["defaultClsCd"].(string)
		if t, _ := st.Device["tin"].(string); in.KraPin == "" {
			in.KraPin = t
		}
	}
	_ = s.db.QueryRow(`SELECT COUNT(*),
		COALESCE(SUM(CASE WHEN TRIM(COALESCE(etims_cls_cd,'')) = '' THEN 1 ELSE 0 END),0),
		COALESCE(SUM(CASE WHEN TRIM(COALESCE(etims_tax_type,'')) <> '' AND UPPER(TRIM(etims_tax_type)) NOT IN ('A','B','C','D','E') THEN 1 ELSE 0 END),0)
		FROM products WHERE is_active = 1`).Scan(&in.ActiveProducts, &in.NoClass, &in.BadTax)
	cut := time.Now().UTC().Add(-time.Hour).Format("2006-01-02T15:04:05.000Z")
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM etims_receipts WHERE status = 'pending' AND created_at < ?`, cut).Scan(&in.StalePending)
	return scoreKraReadiness(in)
}
