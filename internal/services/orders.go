package services

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"math"
	"strconv"
	"strings"
	"time"

	"posapp/internal/auth"
	"posapp/internal/models"
	"posapp/internal/money"
	"posapp/internal/mpesa"
)

var (
	ErrNotFound          = errors.New("not found")
	ErrInsufficientStock = errors.New("insufficient stock")
	ErrInvalidState      = errors.New("invalid state transition")
	ErrDuplicateReceipt  = errors.New("receipt code already recorded")
	ErrOrderAlreadyPaid  = errors.New("order already paid")
	ErrOverpayment       = errors.New("payment exceeds balance")
	ErrNoStoreCredit     = errors.New("not enough store credit")
	ErrLoyaltyPoints     = errors.New("not enough loyalty points")
	ErrNotConfigured     = errors.New("payment provider not configured")
	// ErrSTKPromptBusy — a Buni STK prompt is already live on the
	// customer's phone. KCB USSD sessions are per MSISDN: pushing again
	// while one is open is rejected with 4999 "Duplicated MSISDN. MSISDN
	// has an existing USSD Session". The cooldown guard turns that into
	// an actionable 409 instead of a raw KCB error on the counter.
	ErrSTKPromptBusy = errors.New("an M-Pesa request was sent to this phone moments ago. Wait for the customer to enter their PIN or cancel it, then try again")
)

// nowStamp is the fixed-width millisecond timestamp used for all
// app-written time columns. Fixed width keeps string comparisons
// chronologically exact (variable RFC3339Nano trimming would not).
func nowStamp() string {
	return time.Now().UTC().Format(nowStampLayout)
}

// nowStampLayout is the exact shape of nowStamp — parsing and re-formatting
// stamps (e.g. shift-report window padding) must round-trip byte-for-byte.
const nowStampLayout = "2006-01-02T15:04:05.000Z"

// NowStamp is the exported form for handlers: product/customer writes MUST
// use the same fixed-width format as sync events, or the cross-device LWW
// comparison (a byte-wise string compare) breaks — SQLite's default
// CURRENT_TIMESTAMP ('2026-10-03 18:00:00') loses every same-day compare
// against the sync format ('2026-10-03T18:00:00.000Z').
func NowStamp() string { return nowStamp() }

// checkoutLine is a validated cart line with server-side pricing.
// Quantities are integer milli-units (1000 = one unit, v1.8.0).
type checkoutLine struct {
	productID      int64
	name, sku      string
	qtyMilli       int64
	unitPriceCents int64
	lineTotalCents int64 // frozen at sale time: round(price × milli / 1000)
	costCents      int64 // v1.7.0: unit cost snapshot frozen into order_items at sale time
	trackStock     bool
	trackBatches   bool // v1.8.0: FEFO lot allocation on deduction
	allowFraction  bool
	isGiftCard     bool
	taxType        string  // v1.11: KRA tax type A-E, or X (outside VAT: gift cards)
	taxRate        float64 // v1.11: VAT percent frozen on the line
	taxCents       int64   // v1.11: the line's share of the order VAT
	paidCents      int64   // v1.11: what the customer pays for the line, VAT incl., after discount + points
	// v1.15 packs: set when the line was sold as a pack. qtyMilli is then
	// the base quantity (packs × factor) and the line total is exactly
	// packs × pack price.
	unitID          int64
	unitName        string
	unitFactorMilli int64
	unitQtyMilli    int64 // packs, in milli (2000 = 2 crates)
	packPriceCents  int64
}

// lineKey merges repeated cart lines: the same product sold as pieces and
// as crates stays two lines.
type lineKey struct{ productID, unitID int64 }

// setPackQty sets a pack line's pack count and its base quantity.
func (l *checkoutLine) setPackQty(packsMilli int64) error {
	if packsMilli%models.MilliPerUnit != 0 {
		return fmt.Errorf("%s is sold in whole packs", l.unitName)
	}
	packs := packsMilli / models.MilliPerUnit
	if packs > models.MaxOrderQtyMilli/l.unitFactorMilli {
		return fmt.Errorf("quantity exceeds maximum (%d milli)", models.MaxOrderQtyMilli)
	}
	l.unitQtyMilli = packsMilli
	l.qtyMilli = packs * l.unitFactorMilli
	return nil
}

// roundToShilling rounds cents to the nearest whole shilling (M-Pesa STK
// only accepts integer amounts).
func roundToShilling(cents int64) int64 {
	return int64(math.Round(float64(cents)/100.0) * 100)
}

// recordRoundingTx writes an MPESA_ROUNDING audit row when an STK leg asks
// for a different amount than the exact payable (L5), so the up-to-50-cent
// gap between payments and the order total is explained, not silent.
// Runs inside the checkout transaction (a separate write would deadlock
// against the open tx on a single pooled connection).
func recordRoundingTx(s *Service, tx *sql.Tx, p *auth.Principal, orderNumber string, exact, requested int64) error {
	if exact == requested {
		return nil
	}
	var uid int64
	var uname string
	if p != nil {
		uid, uname = p.ID, p.Username
	}
	_, err := tx.Exec(s.db.Rebind(
		`INSERT INTO audit_log (user_id, username, action, entity, entity_id, details) VALUES (?, ?, ?, ?, ?, ?)`),
		uid, uname, "MPESA_ROUNDING", "order", orderNumber,
		fmt.Sprintf("M-Pesa STK requests whole shillings: requested %d cents for a payable of %d (difference %+d cents)", requested, exact, requested-exact))
	return err
}

// Checkout creates an order atomically. Cash orders complete immediately;
// M-Pesa orders start PENDING and (in auto/stk mode) receive an STK push
// AFTER commit — network calls never run inside the transaction.
func (s *Service) Checkout(ctx context.Context, p *auth.Principal, req models.CheckoutRequest) (*models.Order, error) {
	// Idempotent replay (offline sync double-submits are the norm). v1.15:
	// the same id with a different basket is a different sale, never a
	// double send — refuse it instead of answering with the old sale.
	fingerprint := ""
	if req.ClientUUID != "" {
		fingerprint = checkoutFingerprint(req)
		if existing, err := s.GetOrderByClientUUID(req.ClientUUID); err == nil {
			if s.fingerprintClash(existing.ID, fingerprint) {
				return nil, ErrClientUUIDReused
			}
			return existing, nil
		}
	}

	// Offline replay (Service.Sync only): the sale already happened at the
	// till. It keeps its original time, shelf price and cashier, and is
	// recorded even when stock has since run out — the money was taken, so
	// losing the sale would be worse than a negative count the owner fixes.
	replay := req.Replay
	rc := s.replayContext(req, p)
	var replayNotes []string // facts the owner must review (flag + timeline)
	if replay && rc.cashierID != p.ID && !p.Can("payments.override_price") {
		// Review #4: the upload names who rang the sale up, and nothing
		// proves it. Keep the name (a shift change while offline is
		// real) but say who sent it and flag it, so a sale can't be
		// quietly put under another cashier.
		replayNotes = append(replayNotes, fmt.Sprintf("rung up offline as %s, sent from %s's login", rc.cashierName, principalDisplayName(p)))
	}

	method := req.PaymentMethod
	mode := req.PaymentMode
	if method == models.MethodMpesa {
		switch mode {
		case "", models.ModeAuto, models.ModeSTK, models.ModeManual:
			if mode == "" {
				mode = s.settings.GetString("payment_mode", models.ModeAuto)
			}
		default:
			return nil, fmt.Errorf("invalid payment mode %q", mode)
		}
	} else if method == models.MethodLayby {
		// v1.15: only CompleteLayby rings up a lay-by sale (LaybyID is
		// never read from JSON); the money was paid in instalments.
		if req.LaybyID == 0 || replay {
			return nil, fmt.Errorf("invalid payment method %q", method)
		}
		if len(req.SplitPayments) > 0 || req.RedeemPoints > 0 || req.DiscountCents != 0 {
			return nil, fmt.Errorf("a lay-by sale takes no split, points or discount")
		}
	} else if method != models.MethodCash && method != models.MethodAccount && method != models.MethodCredit {
		return nil, fmt.Errorf("invalid payment method %q", method)
	}
	if req.LaybyID != 0 && method != models.MethodLayby {
		return nil, fmt.Errorf("invalid payment method %q", method)
	}
	if method == models.MethodCredit && !s.settings.GetBool("credit_enabled", true) {
		return nil, fmt.Errorf("store credit is disabled")
	}
	// Tab checkout needs a live, active customer — ANY customer works
	// (v1.5.0 policy: tab is always allowed, the credit-limit field is
	// advisory only, and refusing someone is a human call at the counter,
	// not a software gate). Credit checkout still needs a live customer
	// with enough prepaid store credit.
	var tabCustomer *models.Customer
	if method == models.MethodAccount || method == models.MethodCredit {
		if req.CustomerID == 0 {
			return nil, fmt.Errorf("%s checkout needs a customer", method)
		}
		var err error
		tabCustomer, err = s.GetCustomer(req.CustomerID)
		if err != nil {
			return nil, err
		}
		if !tabCustomer.Active {
			if !replay || method != models.MethodAccount {
				return nil, fmt.Errorf("customer is inactive")
			}
			// v1.15: the goods went home on the tab while the till was
			// offline; record the debt and let the owner see why.
			replayNotes = append(replayNotes, fmt.Sprintf("%s was made inactive before this offline tab sale arrived", tabCustomer.Name))
		}
	}
	// Loyalty redemption spends points as payment: always tied to a
	// customer, permission-gated, capped by settings.
	var redeemCents int64
	var redeemSpent int64
	if req.RedeemPoints > 0 {
		if !p.Can("loyalty.redeem") {
			return nil, fmt.Errorf("redeeming points requires loyalty.redeem permission")
		}
		if !s.settings.GetBool("loyalty_enabled", true) {
			return nil, fmt.Errorf("loyalty program is disabled")
		}
		if req.CustomerID == 0 {
			return nil, fmt.Errorf("redeeming points needs a customer")
		}
		if tabCustomer == nil {
			var err error
			tabCustomer, err = s.GetCustomer(req.CustomerID)
			if err != nil {
				return nil, err
			}
			if !tabCustomer.Active {
				return nil, fmt.Errorf("customer is inactive")
			}
		}
	}

	// v1.16: a sale for a chosen customer (tab, store credit, points)
	// carries their name, so the receipt says whose tab it went on.
	if tabCustomer != nil && strings.TrimSpace(req.CustomerName) == "" {
		req.CustomerName = tabCustomer.Name
	}

	// CRM auto-capture (shared customer history): a sale carrying a
	// phone with no explicit customer picks up the CRM record for that
	// phone — or creates a lightweight one. This is what makes the
	// customer book fill itself during normal trading.
	if req.CustomerID == 0 && s.settings.GetBool("crm_auto_capture", true) {
		phone := strings.TrimSpace(req.CustomerPhone)
		if phone == "" && req.CustomerName != "" {
			// No phone at all: nothing to key history on.
			phone = ""
		}
		if phone != "" {
			if existing := s.FindCustomerByPhone(phone); existing != nil {
				req.CustomerID = existing.ID
				if req.CustomerName == "" {
					req.CustomerName = existing.Name
				}
			} else if name := strings.TrimSpace(req.CustomerName); name != "" {
				if c, err := s.CreateCustomer(name, phone, "", "auto-captured at checkout", 0, "retail", p); err == nil {
					req.CustomerID = c.ID
				}
			}
		}
	}

	// Validate lines with server-side price re-read (never trust client
	// prices). Duplicate product ids merge quantities. Hard ceilings
	// keep price*qty below int64 range (overflow would flip totals
	// negative) — far above any real sale.
	if len(req.Items) == 0 {
		return nil, errors.New("empty cart")
	}
	if len(req.Items) > models.MaxOrderLines {
		return nil, fmt.Errorf("too many lines (max %d)", models.MaxOrderLines)
	}
	acc := map[lineKey]checkoutLine{}
	var orderIdx []lineKey
	for _, it := range req.Items {
		key := lineKey{it.ProductID, it.UnitID}
		if it.QtyMilli <= 0 {
			return nil, errors.New("quantity must be positive")
		}
		if it.QtyMilli > models.MaxOrderQtyMilli {
			return nil, fmt.Errorf("quantity exceeds maximum (%d milli)", models.MaxOrderQtyMilli)
		}
		if prev, ok := acc[key]; ok {
			if prev.unitID > 0 {
				if err := prev.setPackQty(prev.unitQtyMilli + it.QtyMilli); err != nil {
					return nil, err
				}
				acc[key] = prev
				continue
			}
			prev.qtyMilli += it.QtyMilli
			if prev.qtyMilli > models.MaxOrderQtyMilli {
				return nil, fmt.Errorf("quantity exceeds maximum (%d milli)", models.MaxOrderQtyMilli)
			}
			acc[key] = prev
			continue
		}
		var l checkoutLine
		var track, active, batches, fraction, gift int
		err := s.db.QueryRow(s.db.Rebind(
			`SELECT id, name, COALESCE(sku,''), price_cents, COALESCE(track_stock,1), COALESCE(is_active,1), COALESCE(cost_cents,0),
                                COALESCE(track_batches,0), COALESCE(allow_fraction,0), COALESCE(is_gift_card,0), COALESCE(etims_tax_type,'')
                         FROM products WHERE id = ?`), it.ProductID).
			Scan(&l.productID, &l.name, &l.sku, &l.unitPriceCents, &track, &active, &l.costCents, &batches, &fraction, &gift, &l.taxType)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return nil, fmt.Errorf("product %d: %w", it.ProductID, ErrNotFound)
			}
			return nil, fmt.Errorf("product %d: %w", it.ProductID, err)
		}
		if active != 1 {
			if !replay {
				return nil, fmt.Errorf("product %d is inactive", it.ProductID)
			}
			replayNotes = append(replayNotes, fmt.Sprintf("%s was sold offline after it was switched off", l.name))
		}
		l.trackStock = track == 1
		l.trackBatches = batches == 1
		l.allowFraction = fraction == 1
		l.isGiftCard = gift == 1
		if it.UnitID > 0 {
			// v1.15 pack line: the pack's price, whole packs, no override.
			// An offline sale already happened, so replay takes a pack
			// that was switched off since.
			u, err := s.productUnit(it.UnitID)
			if err != nil {
				return nil, err
			}
			if u.ProductID != it.ProductID {
				return nil, fmt.Errorf("pack %d is not a pack of %s: %w", it.UnitID, l.name, ErrInvalidInput)
			}
			if u.PriceCents <= 0 || (!u.Active && !replay) {
				return nil, fmt.Errorf("%s is not sold as a %s: %w", l.name, u.Name, ErrInvalidInput)
			}
			if it.UnitPriceCents != 0 && it.UnitPriceCents != u.PriceCents {
				return nil, fmt.Errorf("a pack's price cannot be changed at the till: %w", ErrInvalidInput)
			}
			if l.isGiftCard {
				return nil, fmt.Errorf("gift cards are not sold in packs: %w", ErrInvalidInput)
			}
			l.unitID, l.unitName, l.unitFactorMilli, l.packPriceCents = u.ID, u.Name, u.FactorMilli, u.PriceCents
			if err := l.setPackQty(it.QtyMilli); err != nil {
				return nil, err
			}
			acc[key] = l
			orderIdx = append(orderIdx, key)
			continue
		}
		// Price override is a permission-gated feature.
		if it.UnitPriceCents != 0 && it.UnitPriceCents != l.unitPriceCents && replay && s.productChangedSince(it.ProductID, rc.capturedAt) &&
			it.UnitPriceCents > 0 && it.UnitPriceCents <= models.MaxPriceCents &&
			s.shelfPriceAt(it.ProductID, rc.capturedAt, l.unitPriceCents) == it.UnitPriceCents {
			// The shelf price changed AFTER the offline sale and the
			// price history shows this was the price then: the customer
			// paid the old price, so the record keeps it. Any other
			// claimed price falls through to the permission gate below
			// (review #4: a hand-made upload could name any price).
			replayNotes = append(replayNotes, fmt.Sprintf("%s kept its offline price %d (shelf price now %d)", l.name, it.UnitPriceCents, l.unitPriceCents))
			l.unitPriceCents = it.UnitPriceCents
		} else if it.UnitPriceCents != 0 && it.UnitPriceCents != l.unitPriceCents {
			// A lay-by keeps the price it was opened at.
			if !p.Can("payments.override_price") && req.LaybyID == 0 {
				return nil, fmt.Errorf("price override requires payments.override_price permission")
			}
			if it.UnitPriceCents < 0 || it.UnitPriceCents > models.MaxPriceCents {
				return nil, errors.New("price override out of range")
			}
			l.unitPriceCents = it.UnitPriceCents
		}
		if l.unitPriceCents > models.MaxPriceCents {
			return nil, fmt.Errorf("product %d price out of range", it.ProductID)
		}
		// Whole-unit products reject fractional quantities (0.3 of a bar
		// of soap is not a sale, it is a keying error) — fraction products
		// (kg/l/…) accept any milli granularity.
		if !l.allowFraction && it.QtyMilli%models.MilliPerUnit != 0 {
			return nil, fmt.Errorf("%s is sold in whole units", l.name)
		}
		l.qtyMilli = it.QtyMilli
		acc[key] = l
		orderIdx = append(orderIdx, key)
	}
	lines := make([]checkoutLine, 0, len(orderIdx))
	for _, k := range orderIdx {
		l := acc[k]
		if l.unitID > 0 {
			// The per-base-unit price is for reports and KRA; the line
			// total below is the exact pack total.
			l.unitPriceCents = (l.packPriceCents*models.MilliPerUnit + l.unitFactorMilli/2) / l.unitFactorMilli
		}
		lines = append(lines, l)
	}

	// Totals with configurable, VAT-inclusive-by-default math (integer
	// cents). Formulas live in internal/money (cross-language contract
	// with frontend/src/lib/money.ts — golden fixtures pin both).
	pct := s.settings.GetFloat("tax_percent", 16)
	if !(pct >= 0 && pct <= models.MaxTaxPercent) { // NaN-proof: NaN fails every compare
		return nil, fmt.Errorf("tax_percent misconfigured (0-%d)", models.MaxTaxPercent)
	}
	included := s.settings.GetBool("tax_included", true)
	var subtotal int64
	for i := range lines {
		l := &lines[i]
		if l.unitPriceCents > 0 && l.qtyMilli > math.MaxInt64/l.unitPriceCents {
			return nil, errors.New("line total overflow")
		}
		l.lineTotalCents = milliLineTotal(l.unitPriceCents, l.qtyMilli)
		if l.unitID > 0 {
			packs := l.unitQtyMilli / models.MilliPerUnit
			if l.packPriceCents > 0 && packs > math.MaxInt64/l.packPriceCents {
				return nil, errors.New("line total overflow")
			}
			l.lineTotalCents = packs * l.packPriceCents
		}
		subtotal += l.lineTotalCents
		if subtotal < 0 {
			return nil, errors.New("order total overflow")
		}
	}

	// Order-level discount: permission-gated, validated against the
	// subtotal, carried on the order for receipts and reports. A zero-value
	// basket (0.00-priced items) accepts only a zero discount — the old
	// check rejected EVERY discount when subtotal was 0 ("range (0 to -1)"),
	// making zero-priced products unsellable.
	discount := req.DiscountCents
	if discount < 0 || (subtotal > 0 && discount >= subtotal) || (subtotal == 0 && discount != 0) {
		return nil, fmt.Errorf("discount out of range (0 to %d)", max64(subtotal-1, 0))
	}
	if discount > 0 && !p.Can("payments.apply_discount") {
		return nil, fmt.Errorf("applying a discount requires payments.apply_discount permission")
	}
	// v1.15 discount cap: over this role's or this till's limit needs a
	// supervisor. An offline sale already happened, so replay records it.
	if discount > 0 && !replay {
		if err := s.checkDiscountCap(p, discount, subtotal, Approval{ApproverID: req.ApproverID, ApproverPIN: req.ApproverPIN}); err != nil {
			return nil, err
		}
	}
	// v1.11 per-line VAT: each line sells at its product's rate (exempt,
	// zero-rated, 8%, gift cards outside VAT); a sale where every line has
	// the shop rate is exactly the old single-rate maths (money.ComputeLines).
	mlines := make([]money.Line, len(lines))
	for i := range lines {
		lines[i].taxType, lines[i].taxRate = s.vatFor(lines[i].taxType, lines[i].isGiftCard, pct)
		mlines[i] = money.Line{AmountCents: lines[i].lineTotalCents, Rate: lines[i].taxRate}
	}
	priced := money.ComputeLines(mlines, discount, 0, included)
	tax, total := priced.TaxCents, priced.TotalCents

	// Loyalty redemption: points × point value, capped at a configured
	// share of the order total. The spent points are deducted now and
	// refunded automatically if the order is later voided.
	if req.RedeemPoints > 0 {
		pc := s.settings.GetInt("loyalty_point_cents", 100)
		maxPct := s.settings.GetInt("loyalty_max_percent", 50)
		if pc < 0 {
			pc = 100
		}
		if maxPct < 0 || maxPct > 100 {
			maxPct = 50
		}
		capCents := total * int64(maxPct) / 100
		wantCents := req.RedeemPoints * int64(pc)
		redeemCents = wantCents
		if redeemCents > capCents {
			redeemCents = capCents - (capCents % int64(pc)) // whole points only
		}
		if redeemCents < 0 {
			redeemCents = 0
		}
		redeemSpent = 0
		if pc > 0 {
			redeemSpent = redeemCents / int64(pc)
		}
		if redeemSpent == 0 {
			return nil, fmt.Errorf("points value too small to apply on this order")
		}
		if tabCustomer.LoyaltyPoints < redeemSpent {
			return nil, fmt.Errorf("%w: has %d, wants %d", ErrLoyaltyPoints, tabCustomer.LoyaltyPoints, redeemSpent)
		}
	}
	// Payable is what changes hands (discount + points already applied).
	payable := total - redeemCents
	// v1.15: a tab sale rung up offline is checked against the offline
	// tab limit; it is recorded either way, flagged when over.
	if replay && method == models.MethodAccount && tabCustomer != nil && req.OfflineCapturedAt != "" {
		replayNotes = append(replayNotes, s.offlineTabNotes(payable, tabCustomer.Name)...)
	}
	// VAT is the VAT INSIDE what is paid: points reduce it like a discount
	// (receipt and KRA eTIMS then show the same VAT).
	if redeemCents > 0 {
		priced = money.ComputeLines(mlines, discount, redeemCents, included)
		tax = priced.TaxCents
	}
	for i := range lines {
		lines[i].taxCents = priced.Lines[i].TaxCents
		lines[i].paidCents = priced.Lines[i].PaidCents
	}

	immediateCash := method == models.MethodCash
	immediateCredit := method == models.MethodCredit
	immediateLayby := method == models.MethodLayby
	var laybyReleased []laybyRelease
	laybyNote := ""
	isManual := method == models.MethodMpesa && mode == models.ModeManual

	// ---- Split / mixed tender (optional multi-leg payment) ----
	// Loyalty redemption is not a leg (it already reduced the payable);
	// account tabs cannot be split; at most one async leg (mpesa) stays
	// PENDING — cash/credit legs complete at the till. A paystack leg is
	// INVALID since the v1.4.4 rail retirement: it could never complete
	// without its rail, so it must not enter a split.
	var legs []models.SplitLeg
	isSplit := len(req.SplitPayments) > 0
	splitAllInstant := false
	splitAsyncMethod := ""
	if isSplit {
		if method == models.MethodAccount {
			return nil, fmt.Errorf("split tender cannot include account tabs")
		}
		sum := int64(0)
		asyncCount := 0
		for _, lg := range req.SplitPayments {
			if lg.AmountCents <= 0 {
				return nil, fmt.Errorf("split legs need positive amounts")
			}
			sum += lg.AmountCents
			switch lg.Method {
			case models.MethodCash, models.MethodCredit:
			case models.MethodMpesa:
				asyncCount++
				if splitAsyncMethod == "" {
					splitAsyncMethod = lg.Method
				}
			default:
				return nil, fmt.Errorf("invalid split method %q", lg.Method)
			}
		}
		if sum != payable {
			return nil, fmt.Errorf("split total (%d) does not match the amount due (%d)", sum, payable)
		}
		if asyncCount > 1 {
			return nil, fmt.Errorf("only one of the two payments can be M-Pesa or card")
		}
		legs = req.SplitPayments
		splitAllInstant = asyncCount == 0
		if splitAsyncMethod == models.MethodMpesa && req.PaymentMode == models.ModeManual {
			isManual = true // async leg settled by receipt entry
		}
		// A credit leg pays from prepaid store credit — load the
		// customer now (single-method checkout does this earlier).
		for _, lg := range legs {
			if lg.Method == models.MethodCredit {
				if req.CustomerID == 0 {
					return nil, fmt.Errorf("credit split needs a customer")
				}
				if tabCustomer == nil {
					var err error
					tabCustomer, err = s.GetCustomer(req.CustomerID)
					if err != nil {
						return nil, err
					}
					if !tabCustomer.Active {
						return nil, fmt.Errorf("customer is inactive")
					}
				}
				break
			}
		}
	}

	var orderID int64
	var orderNumber string

	// Retry loop: order numbers are unique per day (ORD{YYYYMMDD}{seq}).
	// Six attempts: the allocator heals forward past any existing number and
	// skips ahead per attempt, so a collision can no longer deadlock checkout
	// (the old 3-attempt loop re-minted the SAME number every time — its
	// counter bump rolled back with the failed tx — and every payment method
	// died with "could not allocate order number" all day).
	var lastNumber string
	// v19: stamp the originating till on the sale. The device-id claim
	// (first boot only) does its own DB write, so it MUST resolve BEFORE
	// the checkout transaction opens — calling it inside the tx would
	// self-deadlock the pool (SQLITE_BUSY on the second connection).
	origin := s.deviceID()
	for attempt := 0; attempt < 6; attempt++ {
		tx, err := s.db.Begin()
		if err != nil {
			return nil, err
		}
		number, err := s.nextOrderNumber(tx, attempt)
		if err != nil {
			tx.Rollback()
			return nil, err
		}
		lastNumber = number
		now := nowStamp()
		if rc.stamp != "" {
			now = rc.stamp // the sale's real time — keeps it in the right shift/day report
		}
		stockNotes := []string(nil)
		// All-instant = single cash/credit OR a split with no async
		// leg. A split's paymentMethod is only the primary display
		// method — the legs decide, so ignore the flags when splitting.
		allInstant := (!isSplit && (immediateCash || immediateCredit || immediateLayby)) ||
			(isSplit && splitAllInstant)
		status := models.OrderPending
		paidAt := ""
		if allInstant {
			status = models.OrderPaid
			paidAt = now
		}
		taxIncludedInt := 0
		if included {
			taxIncludedInt = 1
		}
		res, err := tx.Exec(s.db.Rebind(`
                        INSERT INTO orders (number, status, subtotal_cents, tax_cents, total_cents, tax_percent, tax_included, discount_cents, discount_label, points_redeemed, cashier_id, cashier_name, customer_name, note, client_uuid, created_at, paid_at, customer_id, buyer_pin, invoice_number, device_id, client_fingerprint)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
			number, status, subtotal, tax, payable, pct, taxIncludedInt, discount, truncStr(req.DiscountLabel, 120), redeemSpent, rc.cashierID, rc.cashierName, req.CustomerName, req.Note, req.ClientUUID, now, paidAt, req.CustomerID, strings.ToUpper(strings.TrimSpace(req.BuyerPIN)), number, origin, fingerprint)
		if err != nil {
			tx.Rollback()
			if isUniqueViolation(err) {
				// A concurrent request won the race. If it was
				// our own client_uuid, return the winner instead
				// of minting a duplicate (offline sync bursts
				// collide here, not on the order number). Spin
				// briefly: the winner may not have committed yet.
				if req.ClientUUID != "" {
					for i := 0; i < 20; i++ {
						if existing, qerr := s.GetOrderByClientUUID(req.ClientUUID); qerr == nil {
							return existing, nil
						}
						time.Sleep(25 * time.Millisecond)
					}
				}
				continue // concurrent number allocation — retry with next seq
			}
			return nil, err
		}
		id, _ := res.LastInsertId()

		// v1.17.1: keep the number the cashier typed for this customer
		// on the sale, so the WhatsApp receipt box fills itself even for
		// a walk-in with no saved customer (or with auto-capture off).
		if ph := strings.TrimSpace(req.CustomerPhone); ph != "" {
			if norm, nerr := receiptPhone(ph); nerr == nil {
				if _, err := tx.Exec(s.db.Rebind(`UPDATE orders SET receipt_phone = ? WHERE id = ?`), norm, id); err != nil {
					tx.Rollback()
					return nil, err
				}
			}
		}

		// Line items freeze name/sku/price/cost at sale time; batch-tracked
		// lines that deduct NOW (instant tender) allocate their lots below.
		itemIDs := make([]int64, len(lines))
		for li, l := range lines {
			res, err := tx.Exec(s.db.Rebind(`
                                INSERT INTO order_items (order_id, product_id, name, sku, qty_milli, qty, unit_price_cents, line_total_cents, cost_cents, tax_type, tax_rate, tax_cents, paid_cents,
                                        unit_name, unit_factor_milli, unit_qty_milli)
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
				id, l.productID, l.name, l.sku, l.qtyMilli, l.qtyMilli/1000, l.unitPriceCents, l.lineTotalCents, l.costCents, l.taxType, l.taxRate, l.taxCents, l.paidCents,
				l.unitName, l.unitFactorMilli, l.unitQtyMilli)
			if err != nil {
				tx.Rollback()
				return nil, err
			}
			itemIDs[li], _ = res.LastInsertId()
		}

		if isSplit {
			// Mixed tender: one payment row per leg. Instant legs
			// (cash, credit) complete inside this tx — that money
			// is already in the drawer / off the credit balance.
			// An async leg stays PENDING; stock deducts exactly
			// once — now if everything is instant, otherwise when
			// the async leg completes via completePayment.
			for _, lg := range legs {
				switch lg.Method {
				case models.MethodCash:
					if _, err := tx.Exec(s.db.Rebind(`INSERT INTO payments (order_id, method, mode, amount_cents, status, created_at, completed_at)
                                                VALUES (?, 'cash', '', ?, 'COMPLETED', ?, ?)`), id, lg.AmountCents, now, now); err != nil {
						tx.Rollback()
						return nil, err
					}
				case models.MethodCredit:
					if tabCustomer == nil {
						tx.Rollback()
						return nil, fmt.Errorf("credit leg needs a customer")
					}
					var credit int64
					if err := tx.QueryRow(`SELECT store_credit_cents FROM customers WHERE id = ?`+s.db.ForUpdate(), tabCustomer.ID).Scan(&credit); err != nil {
						tx.Rollback()
						return nil, err
					}
					if credit < lg.AmountCents {
						tx.Rollback()
						return nil, fmt.Errorf("%w: %s has %d, leg needs %d", ErrNoStoreCredit, tabCustomer.Name, credit, lg.AmountCents)
					}
					if _, err := tx.Exec(s.db.Rebind(`INSERT INTO payments (order_id, method, mode, amount_cents, status, created_at, completed_at)
                                                VALUES (?, 'credit', '', ?, 'COMPLETED', ?, ?)`), id, lg.AmountCents, now, now); err != nil {
						tx.Rollback()
						return nil, err
					}
					if err := recordLedgerTx(tx, s.db.Rebind, tabCustomer.ID, id, models.LedgerCreditRedeem,
						-lg.AmountCents, 0, "store credit (split) "+number, p.ID); err != nil {
						tx.Rollback()
						return nil, err
					}
				case models.MethodMpesa:
					amount := lg.AmountCents
					phone := ""
					legMode := mode
					if legMode == "" {
						legMode = models.ModeAuto
					}
					if legMode != models.ModeManual {
						amount = roundToShilling(lg.AmountCents)
						ph, err := mpesa.NormalizePhone(lg.Phone)
						if err != nil {
							tx.Rollback()
							return nil, fmt.Errorf("split M-Pesa leg: %w", err)
						}
						phone = ph
					}
					if _, err := tx.Exec(s.db.Rebind(`INSERT INTO payments (order_id, method, mode, amount_cents, status, phone, created_at)
                                                VALUES (?, 'mpesa', ?, ?, 'PENDING', ?, ?)`), id, legMode, amount, phone, now); err != nil {
						tx.Rollback()
						return nil, err
					}
					if err := recordRoundingTx(s, tx, p, number, lg.AmountCents, amount); err != nil {
						tx.Rollback()
						return nil, err
					}
				}
			}
			// Points redeemed on a split deduct now; a void refunds them.
			if redeemSpent > 0 {
				var pts int64
				if err := tx.QueryRow(`SELECT loyalty_points FROM customers WHERE id = ?`+s.db.ForUpdate(), tabCustomer.ID).Scan(&pts); err != nil {
					tx.Rollback()
					return nil, err
				}
				if pts < redeemSpent {
					tx.Rollback()
					return nil, fmt.Errorf("%w: %s has %d, wants %d", ErrLoyaltyPoints, tabCustomer.Name, pts, redeemSpent)
				}
				if err := recordLedgerTx(tx, s.db.Rebind, tabCustomer.ID, id, models.LedgerLoyalty,
					0, -redeemSpent, "points redeemed "+number, p.ID); err != nil {
					tx.Rollback()
					return nil, err
				}
			}
			if splitAllInstant {
				// Fail fast on stock BEFORE taking the money.
				for _, l := range lines {
					if l.trackStock {
						var stock int64
						if err := tx.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, l.productID).Scan(&stock); err != nil {
							tx.Rollback()
							return nil, err
						}
						if stock < l.qtyMilli && !replay {
							tx.Rollback()
							return nil, fmt.Errorf("%w: %s (have %d, need %d milli)", ErrInsufficientStock, l.name, stock, l.qtyMilli)
						}
					}
				}
				for li, l := range lines {
					if l.trackStock {
						gres, err := tx.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = stock_qty_milli - ?, stock_qty = (stock_qty_milli - ?) / 1000 WHERE id = ? AND stock_qty_milli >= ?`), l.qtyMilli, l.qtyMilli, l.productID, l.qtyMilli)
						if err != nil {
							tx.Rollback()
							return nil, err
						}
						if n, _ := gres.RowsAffected(); n != 1 {
							if !replay {
								tx.Rollback()
								return nil, fmt.Errorf("%w: %s", ErrInsufficientStock, l.name)
							}
							if err := s.deductBelowZeroTx(tx, l.productID, l.qtyMilli); err != nil {
								tx.Rollback()
								return nil, err
							}
							stockNotes = append(stockNotes, l.name+" went below zero stock")
						}
						if err := recordStockMoveTx(s, tx, l.productID, -l.qtyMilli, models.MoveSale, number, "", p.ID, p.Username); err != nil {
							tx.Rollback()
							return nil, err
						}
						if l.trackBatches {
							if err := allocateSaleBatchesTx(s, tx, itemIDs[li], l.productID, l.qtyMilli); err != nil {
								if !replay {
									tx.Rollback()
									return nil, err
								}
								stockNotes = append(stockNotes, l.name+": batches short")
							}
						}
					}
				}
				if _, err := tx.Exec(`UPDATE orders SET status = 'PAID' WHERE id = ? AND status = 'PENDING'`, id); err != nil {
					tx.Rollback()
					return nil, err
				}
				// Loyalty earns here too — a settled tab is a paid order.
				if err := s.earnLoyaltyTx(tx, id); err != nil {
					tx.Rollback()
					return nil, err
				}
				// Gift-card products mint one redeemable code per unit.
				if err := issueGiftCardsTx(tx, s.db.Rebind, id); err != nil {
					tx.Rollback()
					return nil, err
				}
			}
		} else if immediateCash || immediateCredit || immediateLayby {
			if immediateLayby {
				// The held goods go back on the shelf and this sale
				// takes them off again, as an ordinary sale.
				rel, note, err := s.closeLaybyForSaleTx(tx, p, req.LaybyID, id, payable, now)
				if err != nil {
					tx.Rollback()
					return nil, err
				}
				laybyReleased, laybyNote = rel, note
				if note != "" {
					if _, err := tx.Exec(s.db.Rebind(`UPDATE orders SET discrepancy = 1 WHERE id = ?`), id); err != nil {
						tx.Rollback()
						return nil, err
					}
				}
			}
			// Fail fast on stock BEFORE taking money.
			for _, l := range lines {
				if l.trackStock {
					var stock int64
					if err := tx.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, l.productID).Scan(&stock); err != nil {
						tx.Rollback()
						return nil, err
					}
					if stock < l.qtyMilli && !replay {
						tx.Rollback()
						return nil, fmt.Errorf("%w: %s (have %d, need %d milli)", ErrInsufficientStock, l.name, stock, l.qtyMilli)
					}
				}
			}
			payMethod := "cash"
			if immediateCredit {
				payMethod = "credit"
			}
			if immediateLayby {
				payMethod = models.MethodLayby
			}
			var tendered int64
			if payMethod == "cash" && req.CashTenderedCents >= payable {
				tendered = req.CashTenderedCents
			}
			if _, err := tx.Exec(s.db.Rebind(`INSERT INTO payments (order_id, method, mode, amount_cents, status, created_at, completed_at, tendered_cents)
                                VALUES (?, ?, '', ?, 'COMPLETED', ?, ?, ?)`), id, payMethod, payable, now, now, tendered); err != nil {
				tx.Rollback()
				return nil, err
			}
			if immediateCredit {
				// Prepaid store credit: deduct the payable from
				// the customer's credit balance inside the same
				// tx (guarded re-read — balance can move).
				var credit int64
				if err := tx.QueryRow(`SELECT store_credit_cents FROM customers WHERE id = ?`+s.db.ForUpdate(), tabCustomer.ID).Scan(&credit); err != nil {
					tx.Rollback()
					return nil, err
				}
				if credit < payable {
					tx.Rollback()
					return nil, fmt.Errorf("%w: %s has %d, order needs %d", ErrNoStoreCredit, tabCustomer.Name, credit, payable)
				}
				if err := recordLedgerTx(tx, s.db.Rebind, tabCustomer.ID, id, models.LedgerCreditRedeem,
					-payable, 0, "store credit "+number, p.ID); err != nil {
					tx.Rollback()
					return nil, err
				}
			}
			// Loyalty redemption deducts points for every immediate method.
			if redeemSpent > 0 {
				var pts int64
				if err := tx.QueryRow(`SELECT loyalty_points FROM customers WHERE id = ?`+s.db.ForUpdate(), tabCustomer.ID).Scan(&pts); err != nil {
					tx.Rollback()
					return nil, err
				}
				if pts < redeemSpent {
					tx.Rollback()
					return nil, fmt.Errorf("%w: %s has %d, wants %d", ErrLoyaltyPoints, tabCustomer.Name, pts, redeemSpent)
				}
				if err := recordLedgerTx(tx, s.db.Rebind, tabCustomer.ID, id, models.LedgerLoyalty,
					0, -redeemSpent, "points redeemed "+number, p.ID); err != nil {
					tx.Rollback()
					return nil, err
				}
			}
			// Guarded stock deduction (WHERE guard = no double-deduct ever).
			for li, l := range lines {
				if l.trackStock {
					gres, err := tx.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = stock_qty_milli - ?, stock_qty = (stock_qty_milli - ?) / 1000 WHERE id = ? AND stock_qty_milli >= ?`), l.qtyMilli, l.qtyMilli, l.productID, l.qtyMilli)
					if err != nil {
						tx.Rollback()
						return nil, err
					}
					if n, _ := gres.RowsAffected(); n != 1 {
						if !replay {
							tx.Rollback()
							return nil, fmt.Errorf("%w: %s", ErrInsufficientStock, l.name)
						}
						if err := s.deductBelowZeroTx(tx, l.productID, l.qtyMilli); err != nil {
							tx.Rollback()
							return nil, err
						}
						stockNotes = append(stockNotes, l.name+" went below zero stock")
					}
					if err := recordStockMoveTx(s, tx, l.productID, -l.qtyMilli, models.MoveSale, number, "", p.ID, p.Username); err != nil {
						tx.Rollback()
						return nil, err
					}
					if l.trackBatches {
						if err := allocateSaleBatchesTx(s, tx, itemIDs[li], l.productID, l.qtyMilli); err != nil {
							if !replay {
								tx.Rollback()
								return nil, err
							}
							stockNotes = append(stockNotes, l.name+": batches short")
						}
					}
				}
			}
			if _, err := tx.Exec(`UPDATE orders SET status = 'PAID' WHERE id = ? AND status = 'PENDING'`, id); err != nil {
				tx.Rollback()
				return nil, err
			}
			// Loyalty earns on immediate cash/credit too — same rule as
			// every other paid order (once, inside this guarded tx).
			if err := s.earnLoyaltyTx(tx, id); err != nil {
				tx.Rollback()
				return nil, err
			}
			// Gift-card products mint one redeemable code per unit.
			if err := issueGiftCardsTx(tx, s.db.Rebind, id); err != nil {
				tx.Rollback()
				return nil, err
			}
		} else if method == models.MethodAccount {
			// Tab: like M-Pesa, the order stays PENDING and stock
			// deducts once at settle via completePayment — never
			// here, or settling would double-deduct. Any active
			// customer can be charged (v1.5.0 policy — no credit-limit
			// gate, no cash-only state; the limit field is advisory).
			// The balance still moves ATOMICALLY inside this immediate
			// transaction: two concurrent checkouts can never lose an
			// increment, whatever the interleaving.
			gres, err := tx.Exec(s.db.Rebind(`UPDATE customers SET balance_cents = balance_cents + ?, updated_at = ?
                                WHERE id = ?`),
				payable, now, tabCustomer.ID)
			if err != nil {
				tx.Rollback()
				return nil, err
			}
			if n, _ := gres.RowsAffected(); n != 1 {
				tx.Rollback()
				return nil, fmt.Errorf("%w: %s", ErrNotFound, tabCustomer.Name)
			}
			// Fail fast on stock BEFORE creating the tab (read
			// check only — the guarded deduction happens once,
			// at settle time, like every other PENDING order).
			for _, l := range lines {
				if l.trackStock {
					var stock int64
					if err := tx.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, l.productID).Scan(&stock); err != nil {
						tx.Rollback()
						return nil, err
					}
					if stock < l.qtyMilli && !replay {
						tx.Rollback()
						return nil, fmt.Errorf("%w: %s (have %d, need %d milli)", ErrInsufficientStock, l.name, stock, l.qtyMilli)
					}
				}
			}
			if _, err := tx.Exec(s.db.Rebind(`INSERT INTO payments (order_id, method, mode, amount_cents, status, created_at)
                                VALUES (?, 'account', '', ?, 'PENDING', ?)`), id, payable, now); err != nil {
				tx.Rollback()
				return nil, err
			}
			if err := recordLedgerTxNoBalance(tx, s.db.Rebind, tabCustomer.ID, id, models.LedgerCharge,
				payable, 0, "tab charge "+number, p.ID); err != nil {
				tx.Rollback()
				return nil, err
			}
			// Points redeemed on a tab deduct now; a void refunds them.
			if redeemSpent > 0 {
				var pts int64
				if err := tx.QueryRow(`SELECT loyalty_points FROM customers WHERE id = ?`+s.db.ForUpdate(), tabCustomer.ID).Scan(&pts); err != nil {
					tx.Rollback()
					return nil, err
				}
				if pts < redeemSpent {
					tx.Rollback()
					return nil, fmt.Errorf("%w: %s has %d, wants %d", ErrLoyaltyPoints, tabCustomer.Name, pts, redeemSpent)
				}
				if err := recordLedgerTx(tx, s.db.Rebind, tabCustomer.ID, id, models.LedgerLoyalty,
					0, -redeemSpent, "points redeemed "+number, p.ID); err != nil {
					tx.Rollback()
					return nil, err
				}
			}
		} else {
			// M-Pesa: payment PENDING for the payable (points +
			// discount already knocked off). STK requests whole
			// shillings; manual entries use the exact payable.
			amount := payable
			phone := ""
			if !isManual {
				amount = roundToShilling(payable)
				ph, err := mpesa.NormalizePhone(req.CustomerPhone)
				if err != nil {
					tx.Rollback()
					return nil, fmt.Errorf("customer phone: %w", err)
				}
				phone = ph
			}
			if _, err := tx.Exec(s.db.Rebind(`INSERT INTO payments (order_id, method, mode, amount_cents, status, phone, created_at)
                                VALUES (?, 'mpesa', ?, ?, 'PENDING', ?, ?)`), id, mode, amount, phone, now); err != nil {
				tx.Rollback()
				return nil, err
			}
			if err := recordRoundingTx(s, tx, p, number, payable, amount); err != nil {
				tx.Rollback()
				return nil, err
			}
			// Points redeemed on an M-Pesa order deduct now; a void
			// refunds them (the discount part just evaporates).
			if redeemSpent > 0 {
				var pts int64
				if err := tx.QueryRow(`SELECT loyalty_points FROM customers WHERE id = ?`+s.db.ForUpdate(), tabCustomer.ID).Scan(&pts); err != nil {
					tx.Rollback()
					return nil, err
				}
				if pts < redeemSpent {
					tx.Rollback()
					return nil, fmt.Errorf("%w: %s has %d, wants %d", ErrLoyaltyPoints, tabCustomer.Name, pts, redeemSpent)
				}
				if err := recordLedgerTx(tx, s.db.Rebind, tabCustomer.ID, id, models.LedgerLoyalty,
					0, -redeemSpent, "points redeemed "+number, p.ID); err != nil {
					tx.Rollback()
					return nil, err
				}
			}
		}

		if replay && len(replayNotes)+len(stockNotes) > 0 {
			if _, err := tx.Exec(s.db.Rebind(`UPDATE orders SET discrepancy = 1 WHERE id = ?`), id); err != nil {
				tx.Rollback()
				return nil, err
			}
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		s.noteIssuedNumber("ORD", number) // after commit: a rolled-back mint stays reusable
		orderID, orderNumber = id, number
		replayNotes = append(replayNotes, stockNotes...)
		break
	}
	if orderID == 0 {
		return nil, fmt.Errorf("could not allocate a free order number after 6 attempts (last candidate %s; the day sequence may be behind the orders table)", lastNumber)
	}

	if replay {
		s.AddOrderEvent(orderID, "offline", rc.describe(), p)
		for _, n := range replayNotes {
			s.AddOrderEvent(orderID, "needs_review", n, p)
		}
	}

	// Team sync: broadcast the order + its stock movements (best-effort).
	// This MUST run before the STK attempt below: an InitiateSTK failure
	// returns early, and an order+its deltas that never reach the cloud
	// would make every other till keep stock it doesn't have (the origin
	// deducts at completion). Deltas are keyed by SKU and applied exactly
	// once, so emitting them here — regardless of when the money lands —
	// is the canonical move; a later void restores them (see applyVoid).
	s.EmitOrder(orderID)
	for _, r := range laybyReleased {
		if r.sku != "" {
			s.EmitStockDelta(r.sku, r.milli) // the lay-by's hold, given back
		}
	}
	for _, l := range lines {
		if l.trackStock {
			s.emitStockDelta(l.sku, -l.qtyMilli, req.ClientUUID)
		}
	}
	if laybyNote != "" {
		s.AddOrderEvent(orderID, "needs_review", laybyNote, p)
	}
	// Money movements recorded at checkout (tab charge, credit/loyalty
	// redemptions) follow the team as ledger events — without this, a
	// customer's tab/credit balance existed only on the till that made
	// the sale (emit-once guarded by customer_ledger.synced_at).
	s.emitLedgerForOrder(orderID)

	// Post-commit side effects (network + broadcasts never inside the tx).
	if method == models.MethodAccount {
		// Tab charged, not paid: no paid broadcast (that happens on
		// settle when money lands).
		s.Audit(p.ID, p.Username, "TAB_CHARGED", "order", orderNumber, fmt.Sprintf("total %d", payable))
		// v1.17: the customer leaves with goods, so they get a receipt
		// that says what they owe, with a line to sign.
		if order, err := s.GetOrder(orderID); err == nil {
			s.printSale(order)
		}
	} else if isSplit && splitAsyncMethod != "" {
		// Mixed tender with one async leg: instant legs are already
		// banked; the async leg drives completion (stock + print +
		// broadcast happen via completePayment, exactly once).
		if !isManual {
			if _, err := s.InitiateSTK(ctx, orderID, p); err != nil {
				return s.GetOrder(orderID)
			}
		} else {
			s.Audit(p.ID, p.Username, "CHECKOUT_SPLIT", "order", orderNumber,
				fmt.Sprintf("total %d, awaiting M-Pesa receipt", payable))
		}
	} else if isSplit {
		s.Audit(p.ID, p.Username, "CHECKOUT_SPLIT", "order", orderNumber, fmt.Sprintf("total %d, mixed tender", payable))
		if order, err := s.GetOrder(orderID); err == nil {
			s.printSale(order)            // receipt, and the drawer for cash (v1.17)
			s.QueueWhatsappReceipt(order) // auto-send path (no-op unless configured)
			s.broadcast(EventOrderPaid, orderBroadcastPayload(order))
		}
	} else if immediateCredit {
		s.Audit(p.ID, p.Username, "CHECKOUT_CREDIT", "order", orderNumber, fmt.Sprintf("total %d, store credit", payable))
		if order, err := s.GetOrder(orderID); err == nil {
			s.printSale(order)            // receipt, and the drawer for cash (v1.17)
			s.QueueWhatsappReceipt(order) // auto-send path (no-op unless configured)
			s.broadcast(EventOrderPaid, orderBroadcastPayload(order))
		}
	} else if immediateLayby {
		s.Audit(p.ID, p.Username, "CHECKOUT_LAYBY", "order", orderNumber, fmt.Sprintf("total %d, paid by lay-by instalments", payable))
		if order, err := s.GetOrder(orderID); err == nil {
			s.printSale(order) // receipt, and the drawer for cash (v1.17)
			s.QueueWhatsappReceipt(order)
			s.broadcast(EventOrderPaid, orderBroadcastPayload(order))
		}
	} else if immediateCash {
		s.Audit(p.ID, p.Username, "CHECKOUT_CASH", "order", orderNumber, fmt.Sprintf("total %d", payable))
		if order, err := s.GetOrder(orderID); err == nil {
			s.printSale(order)            // receipt, and the drawer for cash (v1.17)
			s.QueueWhatsappReceipt(order) // auto-send path (no-op unless configured)
			s.broadcast(EventOrderPaid, orderBroadcastPayload(order))
		}
	} else if !isManual {
		if _, err := s.InitiateSTK(ctx, orderID, p); err != nil {
			// Order stays PENDING — cashier sees failure, can retry or void.
			// (Order + stock deltas already synced above.)
			return s.GetOrder(orderID)
		}
	} else {
		s.Audit(p.ID, p.Username, "CHECKOUT_MPESA_MANUAL", "order", orderNumber, fmt.Sprintf("awaiting receipt code, total %d", payable))
	}
	return s.GetOrder(orderID)
}

// isUniqueViolation matches sqlite/pg unique constraint errors.
func isUniqueViolation(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique constraint") || strings.Contains(msg, "duplicate key")
}

// nextOrderNumber allocates ORD{YYYYMMDD}{####} inside the caller's tx.
// skip = how many numbers this caller already minted and lost to rollbacks
// (the counter bump rolls back with the order tx), so retries jump ahead.
func (s *Service) nextOrderNumber(tx *sql.Tx, skip int) (string, error) {
	return s.nextDocNumber(tx, "ORD", skip)
}

// nextDocNumber allocates PREFIX{YYYYMMDD}{####} inside the caller's tx.
// Uses a mutex to serialize number generation, avoiding race conditions
// under concurrent load. The day sequence is shared across prefixes.
//
// Collision-proofing (the "could not allocate order number" bug): the day
// counter lives in order_sequences, but the uniqueness that matters is on
// orders.number — and the counter can LAG reality, because cross-device
// sync ingests other tills' numbers verbatim (they are only suffixed when
// they collide at ingest time), a restored snapshot can resurrect old
// rows, and rolled-back txs discard counter bumps. So every mint:
//   - atomically bumps the counter (RETURNING — race-free even when two
//     processes share one Postgres),
//   - heals forward past the highest number that already exists for this
//     prefix+day,
//   - and adds the caller's skip so a retried tx never mints the same
//     number twice. Retries can no longer deadlock on a collision.
func (s *Service) nextDocNumber(tx *sql.Tx, prefix string, skip int) (string, error) {
	day := time.Now().Format("20060102")

	// Initialize sequence table if not exists (idempotent)
	if _, err := tx.Exec(`
                CREATE TABLE IF NOT EXISTS order_sequences (
                        day TEXT PRIMARY KEY,
                        seq INTEGER NOT NULL DEFAULT 0
                )
        `); err != nil {
		return "", err
	}

	// Serialize number generation across goroutines of this process.
	s.orderSeqMu.Lock()
	defer s.orderSeqMu.Unlock()

	daySeq, err := bumpDaySeq(tx, s.db.Rebind, day)
	if err != nil {
		return "", err
	}

	// Heal: never mint at or below the highest number that already
	// exists for this prefix+day. LENGTH() first so suffixed ingest
	// numbers ("...0005-XF") and 5-digit seqs sort ahead of 4-digit.
	var maxNum string
	// Half-open range on the UNIQUE index instead of LIKE: day is zero-
	// padded YYYYMMDD, so [prefix+day, prefix+nextDay) bounds exactly
	// the day's numbers. This probe runs inside EVERY checkout's write
	// tx — LIKE degraded toward a full orders scan as the till aged
	// (~73k rows/year at 200 sales/day); the range stays O(day) forever.
	nextDay := incrementDay(day)
	if err := tx.QueryRow(s.db.Rebind(`
                SELECT number FROM orders WHERE number >= ? AND number < ?
                ORDER BY LENGTH(number) DESC, number DESC LIMIT 1
        `), prefix+day, prefix+nextDay).Scan(&maxNum); err == nil && strings.HasPrefix(maxNum, prefix+day) {
		tail := maxNum[len(prefix)+len(day):]
		if i := strings.IndexByte(tail, '-'); i >= 0 { // ingest suffix
			tail = tail[:i]
		}
		if v, perr := strconv.Atoi(tail); perr == nil && v > daySeq-1 {
			daySeq = v + 1
		}
	}

	// Restore-proof: a database copied back from a backup carries an old
	// counter and none of the later orders, so also continue past the
	// high-water mark kept beside the database file (numhwm.go).
	if hwm := s.numHWMFloor(day); hwm >= daySeq {
		daySeq = hwm + 1
	}
	return fmt.Sprintf(prefix+"%s%04d", day, daySeq+skip), nil
}

// incrementDay returns the day AFTER a YYYYMMDD stamp (same layout), the
// exclusive upper bound for the order-number heal probe's index range.
func incrementDay(day string) string {
	t, err := time.Parse("20060102", day)
	if err != nil {
		return day // unparsable: keep the original bound, the unique index still guards duplicates
	}
	return t.AddDate(0, 0, 1).Format("20060102")
}

// bumpDaySeq advances the order_sequences row for day by one and returns
// the new value. Modern SQLite (3.35+) and Postgres both support
// INSERT .. ON CONFLICT .. DO UPDATE .. RETURNING, which makes the bump
// atomic across processes sharing one database; engines without RETURNING
// fall back to the classic read-modify-write (still safe inside the
// caller's tx + the process mutex).
func bumpDaySeq(tx *sql.Tx, rebind func(string) string, day string) (int, error) {
	var seq int
	err := tx.QueryRow(rebind(`
                INSERT INTO order_sequences (day, seq) VALUES (?, 1)
                ON CONFLICT(day) DO UPDATE SET seq = order_sequences.seq + 1
                RETURNING seq
        `), day).Scan(&seq)
	if err == nil {
		return seq, nil
	}
	var cur int
	err = tx.QueryRow(rebind(`SELECT seq FROM order_sequences WHERE day = ?`), day).Scan(&cur)
	if err == sql.ErrNoRows {
		cur = 0
	} else if err != nil {
		return 0, err
	}
	cur++
	if _, err := tx.Exec(rebind(`
                INSERT INTO order_sequences (day, seq) VALUES (?, ?)
                ON CONFLICT(day) DO UPDATE SET seq = excluded.seq
        `), day, cur); err != nil {
		return 0, err
	}
	return cur, nil
}

// InitiateSTK sends (or re-sends) the push for a pending order's pending
// payment. Runs OUTSIDE any transaction; failures mark the payment FAILED.
func (s *Service) InitiateSTK(ctx context.Context, orderID int64, p *auth.Principal) (*models.Order, error) {
	order, err := s.GetOrder(orderID)
	if err != nil {
		return nil, err
	}
	if order.Status != models.OrderPending {
		return nil, fmt.Errorf("%w: cannot send an M-Pesa request for a %s sale", ErrInvalidState, strings.ToLower(order.Status))
	}
	var pay *models.Payment
	for i := range order.Payments {
		if order.Payments[i].Status == models.PaymentPending {
			pay = &order.Payments[i]
		}
	}
	if pay == nil {
		return nil, fmt.Errorf("%w: order has no pending payment", ErrInvalidState)
	}
	if pay.Phone == "" {
		return nil, errors.New("add the customer's phone number, then try again")
	}
	// REAL MONEY ROUTE: Buni (KCB M-Pesa Express) is the MAIN rail — and
	// since v1.4.4 the ONLY rail — when the shop's cloud link enables it:
	// the prompt rides buni-stkpush and completes only from verified
	// callback events.
	if s.MpesaRoute() == "buni" {
		return s.buniMpesaSTK(ctx, order, pay, p)
	}
	provider, err := s.GetProvider()
	if err != nil {
		s.db.Exec(s.db.Rebind(`UPDATE payments SET status = 'FAILED', result_desc = ? WHERE id = ? AND status = 'PENDING'`),
			truncStr(err.Error(), 200), pay.ID)
		s.Audit(p.ID, p.Username, "STK_FAILED", "order", order.Number, err.Error())
		return nil, err
	}
	if provider == nil {
		return nil, errors.New("M-Pesa requests are not set up on this till. Ask the customer to pay your till or paybill number and type the M-Pesa code, or cancel the sale")
	}
	resp, err := provider.InitiateSTK(ctx, mpesa.STKRequest{
		OrderID:          order.ID,
		PaymentID:        pay.ID,
		Phone:            pay.Phone,
		AmountCents:      pay.AmountCents,
		AccountReference: order.Number,
		Description:      "Payment " + order.Number,
		ClientUUID:       order.ClientUUID,
	})
	if err != nil {
		s.db.Exec(s.db.Rebind(`UPDATE payments SET status = 'FAILED', result_desc = ? WHERE id = ? AND status = 'PENDING'`),
			truncStr(err.Error(), 200), pay.ID)
		s.Audit(p.ID, p.Username, "STK_FAILED", "order", order.Number, err.Error())
		return s.GetOrder(orderID)
	}
	// Bind the checkout id ONLY while the leg is still pending — a void or
	// re-push racing the network call must not leave a live checkout bound
	// to a dead leg (the completion path would then trust it).
	res, err := s.db.Exec(s.db.Rebind(`UPDATE payments SET status = 'PENDING', checkout_request_id = ?, merchant_request_id = ?, result_desc = ? WHERE id = ? AND status = 'PENDING'`),
		resp.CheckoutRequestID, resp.MerchantRequestID, resp.CustomerMessage, pay.ID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		s.Audit(p.ID, p.Username, "STK_ORPHAN", "order", order.Number,
			"checkout "+resp.CheckoutRequestID+" arrived on a leg that is no longer pending")
	}
	s.Audit(p.ID, p.Username, "STK_INITIATED", "order", order.Number, resp.CheckoutRequestID)
	// Reload AFTER STK state changes so the response reflects reality
	// (the original build returned a stale snapshot here).
	return s.GetOrder(orderID)
}

// stkRepushWindow is how long a freshly sent prompt is left alone before
// a Resend may supersede it.
var stkRepushWindow = 20 * time.Second

// recentLivePrompt reports whether the order has a pending M-Pesa leg for
// phone whose prompt reached the provider within the window.
func recentLivePrompt(order *models.Order, phone string, window time.Duration) bool {
	cutoff := time.Now().UTC().Add(-window)
	for _, pm := range order.Payments {
		if pm.Status != models.PaymentPending || pm.Method != models.MethodMpesa || !pm.PromptSent {
			continue
		}
		pp := pm.Phone
		if n, err := mpesa.NormalizePhone(pp); err == nil {
			pp = n
		}
		if pp != phone {
			continue
		}
		if t, err := time.Parse(nowStampLayout, pm.CreatedAt); err == nil && t.After(cutoff) {
			return true
		}
	}
	return false
}

// RetrySTKWithPhone lets the cashier fix a bad number / re-push after a
// failure: pending payment is marked FAILED, a fresh one is created.
func (s *Service) RetrySTKWithPhone(ctx context.Context, orderID int64, phone string, p *auth.Principal) (*models.Order, error) {
	norm, err := mpesa.NormalizePhone(phone)
	if err != nil {
		return nil, fmt.Errorf("customer phone: %w", err)
	}
	order, err := s.GetOrder(orderID)
	if err != nil {
		return nil, err
	}
	if order.Status != models.OrderPending {
		return nil, fmt.Errorf("%w: cannot send an M-Pesa request for a %s sale", ErrInvalidState, strings.ToLower(order.Status))
	}
	// v1.16: a prompt for this number that went out moments ago is still
	// on the customer's phone. Re-pushing straight away (the till used to
	// call this right after checkout had already pushed) only superseded
	// the live prompt and sent a second one. Hand back the live leg.
	if live := recentLivePrompt(order, norm, stkRepushWindow); live {
		s.Audit(p.ID, p.Username, "STK_RETRY_SKIPPED", "order", order.Number, "prompt sent moments ago is still live")
		return order, nil
	}
	// Supersede existing pending payments and mint the fresh leg in ONE
	// transaction — a void interleaving between the two statements used to
	// be able to strand a new pending leg on a dead order.
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	// v1.17.1: the cashier fixed the number, so the receipt goes to the
	// fixed one too (the one typed at checkout was the wrong number).
	if order.ReceiptPhone != "" && order.ReceiptPhone != norm {
		if _, err := tx.Exec(s.db.Rebind(`UPDATE orders SET receipt_phone = ? WHERE id = ?`), norm, orderID); err != nil {
			tx.Rollback()
			return nil, err
		}
	}
	for _, pm := range order.Payments {
		if pm.Status == models.PaymentPending {
			if _, err := tx.Exec(s.db.Rebind(`UPDATE payments SET status = 'FAILED', result_desc = 'superseded by retry' WHERE id = ?`), pm.ID); err != nil {
				tx.Rollback()
				return nil, err
			}
		}
	}
	// Ask only for what is still owed. On a split sale (cash or another
	// leg already completed) the retry used to push the WHOLE bill, so the
	// customer could be charged twice for the part they had already paid.
	// Read the completed legs inside the tx so a leg that completes while
	// the cashier retries is counted.
	var collected int64
	if err := tx.QueryRow(s.db.Rebind(`SELECT COALESCE(SUM(amount_cents), 0) FROM payments WHERE order_id = ? AND status = 'COMPLETED'`), orderID).Scan(&collected); err != nil {
		tx.Rollback()
		return nil, err
	}
	remaining := order.TotalCents - collected
	if remaining <= 0 {
		tx.Rollback()
		return nil, fmt.Errorf("%w: order has nothing left to collect", ErrInvalidState)
	}
	ask := roundToShilling(remaining)
	if ask <= 0 {
		ask = 100 // STK takes whole shillings; never push KES 0
	}
	if _, err := tx.Exec(s.db.Rebind(`INSERT INTO payments (order_id, method, mode, amount_cents, status, phone, created_at)
                VALUES (?, 'mpesa', 'stk', ?, 'PENDING', ?, ?)`),
		orderID, ask, norm, nowStamp()); err != nil {
		tx.Rollback()
		return nil, err
	}
	if err := recordRoundingTx(s, tx, p, order.Number, remaining, ask); err != nil {
		tx.Rollback()
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.InitiateSTK(ctx, orderID, p)
}

// completePayment is the single guarded transition PENDING → PAID.
// Sources: STK query result, STK callback, manual receipt entry. Idempotent;
// amount mismatches are flagged, never silently accepted.
func (s *Service) completePayment(paymentID int64, receipt string, amountCents int64, resultDesc string) (*models.Order, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var orderID int64
	var payStatus, payMethod string
	var payAmount int64
	err = tx.QueryRow(`SELECT order_id, status, method, amount_cents FROM payments WHERE id = ?`, paymentID).
		Scan(&orderID, &payStatus, &payMethod, &payAmount)
	if err != nil {
		return nil, fmt.Errorf("payment %d: %w", paymentID, err)
	}
	if payStatus == models.PaymentCompleted {
		// CRITICAL: release the tx's connection BEFORE any new query —
		// with a single pooled connection, querying while this tx is open
		// self-deadlocks (the bug class this codebase is hardened against).
		tx.Rollback()
		return s.GetOrder(orderID) // idempotent: already completed
	}
	// Money after void: a voided sale can never be completed — the stock
	// was restored and the till shows it gone. Mark the payment FAILED so
	// staff see a refund requirement instead of a phantom completed sale.
	var orderStatus string
	if err := tx.QueryRow(`SELECT status FROM orders WHERE id = ?`, orderID).Scan(&orderStatus); err != nil {
		return nil, err
	}
	if orderStatus == models.OrderVoided {
		if _, err := tx.Exec(s.db.Rebind(`UPDATE payments SET status = 'FAILED', result_desc = 'paid after void, refund required' WHERE id = ?`), paymentID); err != nil {
			return nil, err
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		s.Audit(0, "system", "PAYMENT_AFTER_VOID", "order", fmt.Sprint(orderID),
			"money arrived for a voided order, refund from the provider dashboard")
		return nil, fmt.Errorf("%w: order was voided, refund this payment, do not re-open the sale", ErrInvalidState)
	}

	// Receipt uniqueness (dedupe manual re-entry / double callbacks).
	if receipt != "" {
		var other int64
		err := tx.QueryRow(s.db.Rebind(`SELECT id FROM payments WHERE mpesa_receipt = ? AND id != ?`), receipt, paymentID).Scan(&other)
		if err == nil {
			return nil, fmt.Errorf("%w: %s", ErrDuplicateReceipt, receipt)
		}
		if err != sql.ErrNoRows {
			return nil, err
		}
	}

	// Amount discrepancy semantics (TRUSTED callers only — a provider's
	// verified webhook can legitimately differ by cents in fees/
	// rounding; recheck/sweeper results can map across superseded legs).
	// Those complete and flag for staff. The UNTRUSTED public M-Pesa
	// callback path is gated separately in HandleCallback — see there.
	discrepancy := 0
	if amountCents <= 0 || amountCents != payAmount {
		discrepancy = 1
	}

	// Guarded order transition — exactly one winner.
	res, err := tx.Exec(`UPDATE orders SET status = 'PAID', paid_at = ? WHERE id = ? AND status = 'PENDING'`,
		nowStamp(), orderID)
	if err != nil {
		return nil, err
	}
	won, _ := res.RowsAffected()
	if won != 1 {
		// Lost the race or the state moved. A PAID order that receives a
		// second completing payment is a double-payment (flag it); a
		// VOIDED order here means money landed after a void (refund path).
		var nowStatus string
		if err := tx.QueryRow(`SELECT status FROM orders WHERE id = ?`, orderID).Scan(&nowStatus); err != nil {
			return nil, err
		}
		if nowStatus != models.OrderPending {
			discrepancy = 1
			if _, err := tx.Exec(`UPDATE orders SET discrepancy = 1 WHERE id = ?`, orderID); err != nil {
				return nil, err
			}
		}
	}
	// C3: only the till that rang the sale up deducts here. Every other
	// till already moved this order's stock at checkout through its
	// per-line stock-delta events; deducting again would double-move it
	// there, and the origin (which deducts async orders at completion)
	// picks the completion up in remoteComplete instead.
	var orderDevice string
	tx.QueryRow(`SELECT COALESCE(device_id,'') FROM orders WHERE id = ?`, orderID).Scan(&orderDevice)
	// Rollout (F3): an older till does the opposite on its side, so the
	// rule only switches on once every till in the team runs v34.
	// M7: an own order re-imported by restore recovery already had its
	// checkout deltas applied here, like a receiver's.
	localOrigin := (s.isLocalOrigin(orderDevice) && !s.isRecoveredOrderTx(tx, orderID)) || !s.teamOnV34()
	if won == 1 {
		// Deduct stock exactly once (guarded).
		items, err := s.loadItemsTx(tx, orderID)
		if err != nil {
			return nil, err
		}
		if !localOrigin {
			items = nil
		}
		var orderNumber string
		tx.QueryRow(`SELECT COALESCE(number,'') FROM orders WHERE id = ?`, orderID).Scan(&orderNumber)
		// Attribution: completePayment runs from the M-Pesa callback (no
		// principal), so the ledger row is stamped with the sale's cashier.
		var saleUserID int64
		var saleUsername string
		tx.QueryRow(`SELECT o.cashier_id, COALESCE(u.username,'') FROM orders o
                        LEFT JOIN users u ON u.id = o.cashier_id WHERE o.id = ?`, orderID).Scan(&saleUserID, &saleUsername)
		for _, it := range items {
			var track, batches int
			if err := tx.QueryRow(`SELECT COALESCE(track_stock,1), COALESCE(track_batches,0) FROM products WHERE id = ?`, it.ProductID).Scan(&track, &batches); err != nil {
				return nil, err
			}
			if track != 1 {
				continue
			}
			gres, err := tx.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = stock_qty_milli - ?, stock_qty = (stock_qty_milli - ?) / 1000 WHERE id = ? AND stock_qty_milli >= ?`),
				it.QtyMilli, it.QtyMilli, it.ProductID, it.QtyMilli)
			if err != nil {
				return nil, err
			}
			if n, _ := gres.RowsAffected(); n != 1 {
				// Money received; stock can't cover. Flag for staff, keep paid.
				discrepancy = 1
				if _, err := tx.Exec(`UPDATE orders SET discrepancy = 1 WHERE id = ?`, orderID); err != nil {
					return nil, err
				}
				continue
			}
			if err := recordStockMoveTx(s, tx, it.ProductID, -it.QtyMilli, models.MoveSale, orderNumber, "", saleUserID, saleUsername); err != nil {
				return nil, err
			}
			if batches == 1 {
				if err := allocateSaleBatchesTx(s, tx, it.ID, it.ProductID, it.QtyMilli); err != nil {
					// Batch short — same discrepancy semantics:
					// the money landed, flag for staff, keep paid.
					discrepancy = 1
					if _, err := tx.Exec(`UPDATE orders SET discrepancy = 1 WHERE id = ?`, orderID); err != nil {
						return nil, err
					}
					continue
				}
			}
		}
		// Loyalty earns on EVERY paid order tied to a customer —
		// cash, M-Pesa, credit, and tab settles alike (once, guarded
		// by the same transition that deducts stock).
		if err := s.earnLoyaltyTx(tx, orderID); err != nil {
			return nil, err
		}
	}

	if receipt != "" {
		_, err = tx.Exec(s.db.Rebind(`UPDATE payments SET status = 'COMPLETED', mpesa_receipt = ?, completed_at = ?, result_desc = ?, discrepancy = ? WHERE id = ? AND status != 'COMPLETED'`),
			receipt, nowStamp(), truncStr(resultDesc, 200), discrepancy, paymentID)
	} else {
		_, err = tx.Exec(s.db.Rebind(`UPDATE payments SET status = 'COMPLETED', completed_at = ?, result_desc = ?, discrepancy = ? WHERE id = ? AND status != 'COMPLETED'`),
			nowStamp(), truncStr(resultDesc, 200), discrepancy, paymentID)
	}
	if err != nil {
		return nil, err
	}
	if discrepancy == 1 {
		if _, err := tx.Exec(`UPDATE orders SET discrepancy = 1 WHERE id = ?`, orderID); err != nil {
			return nil, err
		}
	}
	// Gift-card products mint one redeemable code per unit (async pay
	// paths: tab settle, M-Pesa, split with an async leg) —
	// WINNER ONLY: a completing leg that lost the PENDING→PAID race (the
	// order was already completed by another leg) must not mint a second
	// set of spendable codes for the same basket.
	if won == 1 {
		if err := issueGiftCardsTx(tx, s.db.Rebind, orderID); err != nil {
			return nil, err
		}
	}
	// v1.15: an M-Pesa prompt sent from the customer screen to settle a tab
	// completes here. The tab's own leg is closed and the payment goes on
	// the customer's account in this same transaction, so the debt can
	// never be paid by M-Pesa and still show as owed.
	tabSettled := false
	if won == 1 && payMethod == models.MethodMpesa {
		var err error
		if tabSettled, err = s.settleTabLegTx(tx, orderID); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	if tabSettled {
		s.emitLedgerForOrder(orderID)
		s.Audit(0, "system", "TAB_SETTLED", "order", fmt.Sprint(orderID), "mpesa prompt")
	}

	order, err := s.GetOrder(orderID)
	if err != nil {
		return nil, err
	}
	// Receipt, and the cash drawer when the sale took cash, as one job on
	// the printer (v1.17: before, only a tab settled in cash opened the
	// drawer, and it opened a second connection to do it).
	s.printSale(order)
	s.QueueWhatsappReceipt(order) // auto-send path (no-op unless configured)
	s.broadcast(EventOrderPaid, orderBroadcastPayload(order))
	s.Audit(0, payMethod, "PAYMENT_COMPLETED", "order", order.Number, fmt.Sprintf("payment %d, receipt %s, amount %d", paymentID, receipt, payAmount))
	s.EmitOrder(orderID)
	s.emitLedgerForOrder(orderID) // the loyalty earn (and any other movement) follows the team
	return order, nil
}

func (s *Service) loadItemsTx(tx *sql.Tx, orderID int64) ([]models.OrderItem, error) {
	rows, err := tx.Query(`SELECT id, product_id, qty_milli FROM order_items WHERE order_id = ?`, orderID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []models.OrderItem
	for rows.Next() {
		var it models.OrderItem
		if err := rows.Scan(&it.ID, &it.ProductID, &it.QtyMilli); err != nil {
			return nil, err
		}
		out = append(out, it)
	}
	return out, rows.Err()
}

// ManualConfirm completes an order from a cashier-typed 10-character
// receipt code (customer paid at the till/paybill manually).
func (s *Service) ManualConfirm(orderID int64, rawCode string, p *auth.Principal) (*models.Order, error) {
	// A tab (account) sale paid by M-Pesa is a tab settle: the code must
	// also clear the customer's balance, not only mark the sale paid
	// (v1.14: typing the code on a tab left the debt, so the customer was
	// billed twice). SettleTab validates the code through manualConfirm.
	if s.hasPendingTabLeg(orderID) {
		return s.SettleTab(orderID, models.MethodMpesa, rawCode, p)
	}
	return s.manualConfirm(orderID, rawCode, p, true)
}

// hasPendingTabLeg reports whether the order still waits on a tab
// (account) payment.
func (s *Service) hasPendingTabLeg(orderID int64) bool {
	var n int
	_ = s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM payments WHERE order_id = ? AND method = ? AND status = ?`),
		orderID, models.MethodAccount, models.PaymentPending).Scan(&n)
	return n > 0
}

// manualConfirm: verify=false lets offline replay fix the payment time
// first and verify afterwards (v40 statement check).
func (s *Service) manualConfirm(orderID int64, rawCode string, p *auth.Principal, verify bool) (*models.Order, error) {
	code := mpesa.CanonicalReceipt(rawCode)
	if err := mpesa.ValidateReceiptCode(code); err != nil {
		return nil, err
	}
	order, err := s.GetOrder(orderID)
	if err != nil {
		return nil, err
	}
	if order.Status != models.OrderPending {
		if order.Status == models.OrderPaid {
			return nil, ErrOrderAlreadyPaid
		}
		return nil, fmt.Errorf("%w: cannot confirm payment on %s order", ErrInvalidState, order.Status)
	}
	// Prefer the order's pending payment (keeps the audit trail on one row);
	// otherwise create a manual payment row.
	var pay *models.Payment
	for i := range order.Payments {
		if order.Payments[i].Status == models.PaymentPending {
			pay = &order.Payments[i]
		}
	}
	if pay == nil {
		// No pending leg: collect the REMAINING balance, not the order
		// total — a partially-paid split (cash done, async leg failed)
		// would otherwise insert a full-total manual leg and the tender
		// sums would overshoot the sale (KES 700 collected for KES 500).
		amount := order.TotalCents
		for i := range order.Payments {
			if order.Payments[i].Status == models.PaymentCompleted {
				amount -= order.Payments[i].AmountCents
			}
		}
		if amount <= 0 {
			return nil, fmt.Errorf("%w: order has nothing left to collect", ErrInvalidState)
		}
		res, err := s.db.Exec(s.db.Rebind(`INSERT INTO payments (order_id, method, mode, amount_cents, status, created_at)
                        VALUES (?, 'mpesa', 'manual', ?, 'PENDING', ?)`), orderID, amount, nowStamp())
		if err != nil {
			return nil, err
		}
		id, _ := res.LastInsertId()
		pay = &models.Payment{ID: id, AmountCents: amount}
	}
	result, err := s.completePayment(pay.ID, code, pay.AmountCents, typedCodeDesc)
	if err != nil {
		return nil, err
	}
	s.Audit(p.ID, p.Username, "PAYMENT_MANUAL", "order", order.Number, "receipt "+code)
	if verify {
		s.verifyTypedCode(pay.ID, p)
		if o, gerr := s.GetOrder(orderID); gerr == nil {
			result = o
		}
	}
	return result, nil
}

// Void cancels an order; PAID orders restore stock, payments become VOIDED.
func (s *Service) Void(orderID int64, reason string, p *auth.Principal) (*models.Order, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var status string
	if err := tx.QueryRow(`SELECT status FROM orders WHERE id = ?`, orderID).Scan(&status); err != nil {
		return nil, ErrNotFound
	}
	// v19: staff may only void their OWN sales — cancelling someone
	// else's order (stock restore + money reversal) is Admin oversight.
	if !canViewAllOrders(p) {
		var owner int64
		if err := tx.QueryRow(`SELECT cashier_id FROM orders WHERE id = ?`, orderID).Scan(&owner); err != nil || owner != p.ID {
			return nil, ErrNotFound
		}
	}
	if status == models.OrderVoided {
		return nil, fmt.Errorf("%w: order already voided", ErrInvalidState)
	}
	// A void puts back the WHOLE sale (stock, payments, store credit,
	// points). Once any item has been returned, that part was already
	// refunded and restocked, so voiding would pay it out a second time.
	// Return the remaining items instead.
	var returns int64
	if err := tx.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM returns WHERE order_id = ?`), orderID).Scan(&returns); err != nil {
		return nil, err
	}
	if returns > 0 {
		return nil, fmt.Errorf("%w: this sale already has a return; return the remaining items instead of voiding", ErrInvalidState)
	}
	res, err := tx.Exec(`UPDATE orders SET status = 'VOIDED', voided_at = ?, void_reason = ? WHERE id = ? AND status != 'VOIDED'`,
		nowStamp(), reason, orderID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil, ErrInvalidState
	}
	items, err := s.loadItemsTx(tx, orderID)
	if err != nil {
		return nil, err
	}
	var voidNumber, orderDevice string
	tx.QueryRow(`SELECT COALESCE(number,''), COALESCE(device_id,'') FROM orders WHERE id = ?`, orderID).Scan(&voidNumber, &orderDevice)
	// Ledger rows written below are void reversals: every till recomputes
	// them from the void event, so they are stamped never-emit (C2).
	var ledgerMark int64
	tx.QueryRow(`SELECT COALESCE(MAX(id),0) FROM customer_ledger`).Scan(&ledgerMark)
	if !s.isLocalOrigin(orderDevice) && status == models.OrderPending && s.teamOnV34() {
		// C3: a remote PENDING order's stock left this till through the
		// checkout's stock deltas — give it back (the PAID branch below
		// covers the paid case; batches were never allocated here).
		for _, it := range items {
			if _, err := tx.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = stock_qty_milli + ?, stock_qty = (stock_qty_milli + ?) / 1000 WHERE id = ?`), it.QtyMilli, it.QtyMilli, it.ProductID); err != nil {
				return nil, err
			}
			if err := recordStockMoveTx(s, tx, it.ProductID, it.QtyMilli, models.MoveVoidRestore, voidNumber, truncStr(reason, 120), p.ID, p.Username); err != nil {
				return nil, err
			}
		}
	}
	if status == models.OrderPaid {
		for _, it := range items {
			if _, err := tx.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = stock_qty_milli + ?, stock_qty = (stock_qty_milli + ?) / 1000 WHERE id = ?`), it.QtyMilli, it.QtyMilli, it.ProductID); err != nil {
				return nil, err
			}
			if err := recordStockMoveTx(s, tx, it.ProductID, it.QtyMilli, models.MoveVoidRestore, voidNumber, truncStr(reason, 120), p.ID, p.Username); err != nil {
				return nil, err
			}
		}
		// Batch-tracked lines go back onto their original lots — the
		// allocation rows frozen at sale time say exactly which.
		if err := restockSaleBatchesTx(s, tx, orderID); err != nil {
			return nil, err
		}
	}
	// Collect the void-with-money signal BEFORE flipping the legs: a PAID
	// order whose online leg (M-Pesa — or a historical paystack row)
	// already COMPLETED means real money landed and is now being
	// reversed — settlement still arrives at
	// the provider, so staff must see the refund obligation in reports
	// (discrepancy flag), not dig through audit_log.
	collectedOnline := 0
	if status == models.OrderPaid {
		tx.QueryRow(`SELECT COUNT(*) FROM payments WHERE order_id = ? AND status = 'COMPLETED'
                        AND method IN ('paystack','mpesa','layby') AND amount_cents > 0`, orderID).Scan(&collectedOnline)
	}
	if _, err := tx.Exec(`UPDATE payments SET status = 'VOIDED', result_desc = ? WHERE order_id = ? AND status IN ('PENDING','COMPLETED')`,
		"voided: "+truncStr(reason, 180), orderID); err != nil {
		return nil, err
	}
	if collectedOnline > 0 {
		if _, err := tx.Exec(`UPDATE orders SET discrepancy = 1 WHERE id = ?`, orderID); err != nil {
			return nil, err
		}
		if _, err := tx.Exec(s.db.Rebind(`UPDATE payments SET result_desc = result_desc || ', refund owed via provider' WHERE order_id = ? AND status = 'VOIDED' AND method IN ('paystack','mpesa')`), orderID); err != nil {
			return nil, err
		}
		// v1.15: a collected lay-by's money was paid in instalments; the
		// customer is owed it back by hand.
		if _, err := tx.Exec(s.db.Rebind(`UPDATE payments SET result_desc = result_desc || ', lay-by money to refund' WHERE order_id = ? AND status = 'VOIDED' AND method = 'layby'`), orderID); err != nil {
			return nil, err
		}
	}
	// Gift cards minted by this sale stop being shop liability the moment
	// the sale is voided — an ACTIVE code redeemable after its sale
	// vanished would mint store credit out of thin air.
	var voidedCodes []string
	if status == models.OrderPaid {
		rowsGC, err := tx.Query(`SELECT code FROM gift_cards WHERE order_id = ? AND status = 'ACTIVE'`, orderID)
		if err != nil {
			return nil, err
		}
		for rowsGC.Next() {
			var code string
			if rowsGC.Scan(&code) == nil {
				voidedCodes = append(voidedCodes, code)
			}
		}
		rowsGC.Close()
		if len(voidedCodes) > 0 {
			if _, err := tx.Exec(`UPDATE gift_cards SET status = 'VOID', remaining_cents = 0, redeemed_at = ? WHERE order_id = ? AND status = 'ACTIVE'`,
				nowStamp(), orderID); err != nil {
				return nil, err
			}
		}
	}
	// Tab void: reverse the ledger charge so a cancelled sale leaves no
	// debt on the customer's balance. (Stock needs no restore: PENDING
	// tabs never deduct; settled tabs restore via the PAID path above.)
	var tabCustomer, tabTotal int64
	var tabCount int
	if err := tx.QueryRow(`SELECT customer_id, total_cents FROM orders WHERE id = ?`, orderID).
		Scan(&tabCustomer, &tabTotal); err != nil {
		return nil, err
	}
	if tabCustomer != 0 {
		// Refund the store credit this sale spent. The flip above set
		// every PENDING/COMPLETED leg to VOIDED but left amount_cents
		// intact — so sum the VOIDED credit legs. (Summing with a
		// PENDING/COMPLETED filter here would always read 0 and the
		// customer's prepaid credit would silently vanish.)
		var creditUsed int64
		if err := tx.QueryRow(`SELECT COALESCE(SUM(amount_cents),0) FROM payments
                        WHERE order_id = ? AND method = 'credit' AND status = 'VOIDED'`, orderID).
			Scan(&creditUsed); err != nil {
			return nil, err
		}
		if creditUsed > 0 {
			if err := recordLedgerTx(tx, s.db.Rebind, tabCustomer, orderID, models.LedgerCreditTopup,
				creditUsed, 0, "store credit refund (void)", p.ID); err != nil {
				return nil, err
			}
		}
		if err := tx.QueryRow(`SELECT COUNT(*) FROM payments WHERE order_id = ? AND method = 'account'`,
			orderID).Scan(&tabCount); err != nil {
			return nil, err
		}
		if tabCount > 0 {
			if err := recordLedgerTx(tx, s.db.Rebind, tabCustomer, orderID, models.LedgerAdjust,
				-tabTotal, 0, "void reversal", p.ID); err != nil {
				return nil, err
			}
		}
		// Reverse loyalty points EARNED on this order — otherwise a
		// buy→void cycle mints points out of thin air. Only positive
		// earn entries are reversed (redemptions are handled above).
		if status == models.OrderPaid {
			var ptsEarned int64
			if err := tx.QueryRow(`SELECT COALESCE(SUM(points_delta),0) FROM customer_ledger
                                WHERE order_id = ? AND kind = ? AND points_delta > 0`, orderID, models.LedgerLoyalty).
				Scan(&ptsEarned); err != nil {
				return nil, err
			}
			if ptsEarned > 0 {
				if err := recordLedgerTx(tx, s.db.Rebind, tabCustomer, orderID, models.LedgerLoyalty,
					0, -ptsEarned, "loyalty reversal (void)", p.ID); err != nil {
					return nil, err
				}
			}
		}
		// Refund loyalty points redeemed at checkout — a cancelled
		// sale gives the points back.
		var ptsRedeemed int64
		if err := tx.QueryRow(`SELECT COALESCE(points_redeemed,0) FROM orders WHERE id = ?`, orderID).
			Scan(&ptsRedeemed); err != nil {
			return nil, err
		}
		if ptsRedeemed > 0 {
			if err := recordLedgerTx(tx, s.db.Rebind, tabCustomer, orderID, models.LedgerLoyalty,
				0, ptsRedeemed, "points refund (void)", p.ID); err != nil {
				return nil, err
			}
		}
		// (Store-credit refund is handled above, right after the
		// payment flip — summing PENDING/COMPLETED legs there read 0
		// and silently confiscated the customer's prepaid credit.)
	}
	if _, err := tx.Exec(s.db.Rebind(`UPDATE customer_ledger SET synced_at = 'void' WHERE order_id = ? AND id > ? AND COALESCE(synced_at,'') = ''`),
		orderID, ledgerMark); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.Audit(p.ID, p.Username, "ORDER_VOIDED", "order", fmt.Sprint(orderID), reason)
	if len(voidedCodes) > 0 {
		// After the commit: inside it, this waits 5 s for its own lock.
		s.Audit(p.ID, p.Username, "GIFT_CARDS_VOIDED", "order", fmt.Sprint(orderID),
			fmt.Sprintf("%d code(s): %s", len(voidedCodes), truncStr(strings.Join(voidedCodes, ","), 160)))
	}
	s.EmitVoid(orderID, reason)
	order, err := s.GetOrder(orderID)
	if err != nil {
		return nil, err
	}
	s.broadcast(EventOrderVoided, orderBroadcastPayload(order))
	return order, nil
}

// HandleCallback processes a provider callback: the M-Pesa envelope
// (Daraja-shaped; Buni posts the same shape) relayed from the token-checked
// cloud function by SweepBuni. (The public webhook was removed — H1.) Buni legs store a "BUNI-"
// prefixed checkout id, so both forms resolve here.
func (s *Service) HandleCallback(cb mpesa.CallbackResult) (*models.Order, error) {
	var paymentID, storedCents, callbackOrderID int64
	err := s.db.QueryRow(s.db.Rebind(`SELECT id, amount_cents, order_id FROM payments WHERE checkout_request_id IN (?, ?)`),
		cb.CheckoutRequestID, mpesa.BuniCheckoutPrefixFor(cb.CheckoutRequestID)).Scan(&paymentID, &storedCents, &callbackOrderID)
	if err != nil {
		return nil, fmt.Errorf("callback for unknown checkout %s: %w", cb.CheckoutRequestID, err)
	}
	if cb.ResultCode != 0 {
		// Customer cancelled / failed — payment FAILED, order stays PENDING
		// so the cashier can retry STK, take a manual code, or void.
		if _, err := s.db.Exec(s.db.Rebind(`UPDATE payments SET status = 'FAILED', result_desc = ? WHERE id = ? AND status = 'PENDING'`),
			truncStr(cb.ResultDesc, 200), paymentID); err != nil {
			return nil, fmt.Errorf("mark payment %d failed: %w", paymentID, err)
		}
		return s.GetOrderByPayment(paymentID)
	}
	// PUBLIC-path hard gate (REVIEW-3 critical #4): this endpoint is
	// internet-reachable and unauthenticated, and the payload's amount is
	// attacker-controlled. A success result that does not carry the exact
	// stored amount (set server-side at push time) must NEVER complete the
	// sale — previously it was only flagged while the order still flipped
	// to PAID, so a forged KES 1 callback settled a KES 50,000 order.
	// Real providers charge exactly the requested amount, so this only
	// ever blocks tampered/malformed results. Fail closed: payment FAILED,
	// order discrepancy flag raised (staff tell-tale), audit entry, order
	// stays PENDING for retry STK / manual code / void / staff recheck
	// (recheck re-queries the provider directly and can still heal a
	// genuine payment whose callback was spoofed or lost).
	if cb.AmountCents <= 0 || cb.AmountCents != storedCents {
		if _, err := s.db.Exec(s.db.Rebind(`UPDATE payments SET status = 'FAILED', result_desc = ? WHERE id = ? AND status = 'PENDING'`),
			truncStr(fmt.Sprintf("amount mismatch on callback: result %d != stored %d — unverified, not completed", cb.AmountCents, storedCents), 200), paymentID); err != nil {
			log.Printf("[mpesa] amount-mismatch FAILED mark not written for payment %d: %v", paymentID, err)
		}
		if _, err := s.db.Exec(`UPDATE orders SET discrepancy = 1 WHERE id = ?`, callbackOrderID); err != nil {
			log.Printf("[mpesa] discrepancy flag not written for order %d: %v", callbackOrderID, err)
		}
		s.Audit(0, "system", "PAYMENT_AMOUNT_MISMATCH", "order", fmt.Sprint(callbackOrderID),
			fmt.Sprintf("public callback amount %d does not match stored amount %d — order left PENDING for staff review", cb.AmountCents, storedCents))
		return nil, fmt.Errorf("%w: public callback amount %d does not match stored amount %d", ErrInvalidState, cb.AmountCents, storedCents)
	}
	return s.completePayment(paymentID, cb.MpesaReceipt, cb.AmountCents, cb.ResultDesc)
}

func truncStr(str string, n int) string {
	if len(str) > n {
		return str[:n]
	}
	return str
}

// max64 returns the larger of two int64 values.
func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

// earnLoyaltyTx records the loyalty earn for a paid order inside the
// caller's transaction. Every caller guards the PENDING→PAID transition
// first, so the earn happens exactly once per order.
func (s *Service) earnLoyaltyTx(tx *sql.Tx, orderID int64) error {
	var custID, orderTotal int64
	if err := tx.QueryRow(`SELECT COALESCE(customer_id,0), total_cents FROM orders WHERE id = ?`, orderID).
		Scan(&custID, &orderTotal); err != nil {
		return err
	}
	if custID == 0 || !s.settings.GetBool("loyalty_enabled", true) {
		return nil
	}
	per := s.settings.GetInt("loyalty_earn_per_cents", 10000)
	if per <= 0 {
		return nil
	}
	earn := orderTotal / int64(per)
	if earn <= 0 {
		return nil
	}
	return recordLedgerTx(tx, s.db.Rebind, custID, orderID, models.LedgerLoyalty,
		0, earn, "loyalty earned "+fmt.Sprint(orderID), 0)
}
