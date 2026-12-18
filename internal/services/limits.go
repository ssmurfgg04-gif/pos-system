package services

// limits.go — v1.15.0 discount and write-off caps. The owner sets a cap
// for the whole till (settings) and/or per role (Users → Roles). The
// smaller non-zero cap wins. Going over it needs someone with
// limits.override: the cashier themselves if their role has it, otherwise
// a supervisor's PIN (approvals.go). No cap set means nothing changes.

import (
	"fmt"

	"posapp/internal/auth"
)

// smallestCap returns the smallest positive value (0 = no cap at all).
func smallestCap(caps ...int64) int64 {
	var out int64
	for _, c := range caps {
		if c > 0 && (out == 0 || c < out) {
			out = c
		}
	}
	return out
}

func (s *Service) roleCaps(roleID int64) (discountPct, writeoffCents int64) {
	if roleID == 0 {
		return 0, 0
	}
	_ = s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(max_discount_pct,0), COALESCE(max_writeoff_cents,0) FROM roles WHERE id = ?`), roleID).
		Scan(&discountPct, &writeoffCents)
	return
}

// DiscountCapPct is the cap that applies to p (0 = none).
func (s *Service) DiscountCapPct(p *auth.Principal) int64 {
	var role int64
	if p != nil {
		role, _ = s.roleCaps(p.RoleID)
	}
	return smallestCap(role, int64(s.settings.GetInt("discount_cap_pct", 0)))
}

// WriteoffCapCents is the cap that applies to p (0 = none).
func (s *Service) WriteoffCapCents(p *auth.Principal) int64 {
	var role int64
	if p != nil {
		_, role = s.roleCaps(p.RoleID)
	}
	return smallestCap(role, int64(s.settings.GetInt("writeoff_cap_cents", 0)))
}

func (s *Service) checkDiscountCap(p *auth.Principal, discount, subtotal int64, a Approval) error {
	capPct := s.DiscountCapPct(p)
	if capPct <= 0 || subtotal <= 0 || discount*100 <= capPct*subtotal {
		return nil
	}
	pct := float64(discount) * 100 / float64(subtotal)
	_, err := s.VerifyApprover(p, "limits.override", a,
		fmt.Sprintf("A %.0f%% discount is over the %d%% this till allows. A supervisor needs to approve it.", pct, capPct))
	return err
}

func (s *Service) checkWriteoffCap(p *auth.Principal, productID, qtyMilli, batchID int64, a Approval) error {
	capCents := s.WriteoffCapCents(p)
	if capCents <= 0 {
		return nil
	}
	var cost int64
	if batchID > 0 {
		_ = s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(cost_cents,0) FROM product_batches WHERE id = ?`), batchID).Scan(&cost)
	}
	if cost == 0 {
		_ = s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(cost_cents,0) FROM products WHERE id = ?`), productID).Scan(&cost)
	}
	value := qtyMilli * cost / 1000
	if value <= capCents {
		return nil
	}
	_, err := s.VerifyApprover(p, "limits.override", a,
		fmt.Sprintf("This write-off is worth %s at cost, over the %s limit. A supervisor needs to approve it.", kes(value), kes(capCents)))
	return err
}
