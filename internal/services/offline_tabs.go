package services

// offline_tabs.go — v1.15 wider offline cover.
//
//   - A fingerprint of each sale is kept beside its offline id
//     (client_uuid). The id makes a double send harmless; the fingerprint
//     catches the rarer, worse case of the same id carrying a DIFFERENT
//     sale (a till bug, a restored backup, a copied queue). Before this the
//     second sale was silently answered with the first one and lost.
//   - Tab (account) sales can be rung up offline, up to a small limit per
//     customer (offline_tab_cap_cents). The till enforces the limit while
//     offline; the server records whatever arrives (the goods left the
//     shop) and flags anything over the limit for the owner.
//
// Idea credit: POSNext's offline worker and Dikasir's checkout fingerprint
// (both AGPL; ideas only, this code is our own).

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strings"

	"posapp/internal/models"
)

// ErrClientUUIDReused: a sale arrived with the offline id of a different,
// already recorded sale.
var ErrClientUUIDReused = errors.New("this sale's offline id was already used for a different sale; ring it up again")

// defaultOfflineTabCapCents is KES 2,000.
const defaultOfflineTabCapCents = 200000

// checkoutFingerprint describes WHAT was sold and how it was paid, leaving
// out everything a replay may legitimately add or change (offline time,
// cashier, shelf price, the typed M-Pesa code, phone, note). The same sale
// sent live and then again from the offline queue gets the same value.
func checkoutFingerprint(req models.CheckoutRequest) string {
	type key struct{ productID, unitID int64 }
	qty := map[key]int64{}
	for _, it := range req.Items {
		qty[key{it.ProductID, it.UnitID}] += it.QtyMilli
	}
	keys := make([]key, 0, len(qty))
	for k := range qty {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].productID != keys[j].productID {
			return keys[i].productID < keys[j].productID
		}
		return keys[i].unitID < keys[j].unitID
	})
	var b strings.Builder
	fmt.Fprintf(&b, "v1|m=%s|c=%d|d=%d|r=%d", strings.ToLower(strings.TrimSpace(req.PaymentMethod)), req.CustomerID, req.DiscountCents, req.RedeemPoints)
	for _, k := range keys {
		fmt.Fprintf(&b, "|i=%d:%d:%d", k.productID, k.unitID, qty[k])
	}
	legs := make([]string, 0, len(req.SplitPayments))
	for _, l := range req.SplitPayments {
		legs = append(legs, fmt.Sprintf("%s:%d", strings.ToLower(l.Method), l.AmountCents))
	}
	sort.Strings(legs)
	for _, l := range legs {
		b.WriteString("|l=" + l)
	}
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:16])
}

// fingerprintClash reports whether the stored sale under this offline id
// was a different sale. Sales recorded before v1.15 carry no fingerprint
// and never clash.
func (s *Service) fingerprintClash(orderID int64, fp string) bool {
	var stored string
	if err := s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(client_fingerprint,'') FROM orders WHERE id = ?`), orderID).Scan(&stored); err != nil {
		return false
	}
	return stored != "" && fp != "" && stored != fp
}

// reusedIDFor gives a replayed sale whose id was taken by another sale an
// id of its own. It is built from the fingerprint, so sending the same
// sale again still lands on the same row.
func reusedIDFor(clientUUID, fp string) string {
	base := clientUUID
	if len(base) > 48 {
		base = base[:48]
	}
	tail := fp
	if len(tail) > 12 {
		tail = tail[:12]
	}
	return base + "~" + tail
}

// OfflineTabCapCents is the most one customer may take on their tab while
// the till is offline (0 = offline tab sales are off).
func (s *Service) OfflineTabCapCents() int64 {
	v := s.settings.GetInt("offline_tab_cap_cents", defaultOfflineTabCapCents)
	if v < 0 {
		return 0
	}
	return int64(v)
}

// offlineTabNotes says what the owner should check about a tab sale that
// was rung up offline: over the limit, or rung up while offline tabs were
// off. The sale itself is always recorded.
func (s *Service) offlineTabNotes(payable int64, customerName string) []string {
	cap := s.OfflineTabCapCents()
	switch {
	case cap == 0:
		return []string{fmt.Sprintf("tab sale of %s for %s was rung up offline while offline tabs are turned off", centsText(payable), customerName)}
	case payable > cap:
		return []string{fmt.Sprintf("offline tab sale of %s for %s is over the offline tab limit of %s", centsText(payable), customerName, centsText(cap))}
	}
	return nil
}

func centsText(c int64) string {
	sign := ""
	if c < 0 {
		sign = "-"
		c = -c
	}
	return fmt.Sprintf("%sKES %d.%02d", sign, c/100, c%100)
}
