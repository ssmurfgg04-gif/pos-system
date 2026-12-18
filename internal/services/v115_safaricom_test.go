package services

import (
	"context"
	"sync"
	"testing"
	"time"

	"posapp/internal/models"
	"posapp/internal/mpesa"
)

// fakeChecker stands in for the cloud function and Safaricom.
type fakeChecker struct {
	mu      sync.Mutex
	ids     map[string]int64
	answers map[int64]mpesa.CodeCheckAnswer
	askErr  error
	asked   []string
}

func (f *fakeChecker) Ask(_ context.Context, receipt string) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.askErr != nil {
		return 0, f.askErr
	}
	f.asked = append(f.asked, receipt)
	if id, ok := f.ids[receipt]; ok {
		return id, nil
	}
	id := int64(len(f.ids) + 1)
	f.ids[receipt] = id
	return id, nil
}

func (f *fakeChecker) Answers(_ context.Context, ids []int64) ([]mpesa.CodeCheckAnswer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []mpesa.CodeCheckAnswer
	for _, id := range ids {
		if a, ok := f.answers[id]; ok {
			a.ID = id
			out = append(out, a)
		} else {
			out = append(out, mpesa.CodeCheckAnswer{ID: id, State: "pending"})
		}
	}
	return out, nil
}

func codeStatus(t *testing.T, s *Service, orderID int64) (string, string) {
	t.Helper()
	var st, note string
	s.db.QueryRow(`SELECT c.status, c.note FROM mpesa_code_checks c JOIN payments p ON p.id = c.payment_id
		WHERE p.order_id = ? AND p.mpesa_receipt != ''`, orderID).Scan(&st, &note)
	return st, note
}

func TestSafaricomChecksTypedCodes(t *testing.T) {
	f := newMoneyTill(t)
	fake := &fakeChecker{ids: map[string]int64{}, answers: map[int64]mpesa.CodeCheckAnswer{}}
	codeCheckers.Store(f.s, fake)
	defer codeCheckers.Delete(f.s)

	sale := func(uuid, code string) *models.Order {
		t.Helper()
		o, err := f.checkout(models.MethodAccount, f.cust.ID, uuid)
		if err != nil {
			t.Fatalf("checkout: %v", err)
		}
		if _, err := f.s.ManualConfirm(o.ID, code, f.principal()); err != nil {
			t.Fatalf("manual confirm %s: %v", code, err)
		}
		return o
	}

	// Off by default: nothing is queued.
	off := sale("sf-off", "QOF1F2F3F4")
	var n int
	f.s.db.QueryRow(`SELECT COUNT(*) FROM mpesa_safaricom_checks`).Scan(&n)
	if n != 0 {
		t.Fatalf("queued %d checks with the setting off", n)
	}

	_ = f.s.settings.Set(safaricomSetting, "true")
	good := sale("sf-good", "QAB1C2D3E4")
	fake2 := sale("sf-fake", "QZZ9Y8X7W6")
	short := sale("sf-short", "QCC1C2C3C4")
	reversed := sale("sf-rev", "QRR1R2R3R4")

	ctx := context.Background()
	f.s.SweepSafaricomChecks(ctx)
	if len(fake.asked) != 4 {
		t.Fatalf("asked Safaricom about %v, want the 4 codes typed after the check was on", fake.asked)
	}
	if st, _ := codeStatus(t, f.s, good.ID); st != CodePending {
		t.Fatalf("before an answer the code is %q, want pending", st)
	}

	now := time.Now().UTC().Format(time.RFC3339)
	fake.answers[fake.ids["QAB1C2D3E4"]] = mpesa.CodeCheckAnswer{State: "done", Receipt: "QAB1C2D3E4", AmountCents: 60000, TxnStatus: "Completed", FinalisedAt: now, DebitParty: "2547*****344 - JANE", CreditParty: "600000 - SHOP"}
	fake.answers[fake.ids["QZZ9Y8X7W6"]] = mpesa.CodeCheckAnswer{State: "not_found", ResultDesc: "The transaction receipt number does not exist"}
	fake.answers[fake.ids["QCC1C2C3C4"]] = mpesa.CodeCheckAnswer{State: "done", Receipt: "QCC1C2C3C4", AmountCents: 30000, TxnStatus: "Completed", FinalisedAt: now}
	fake.answers[fake.ids["QRR1R2R3R4"]] = mpesa.CodeCheckAnswer{State: "done", Receipt: "QRR1R2R3R4", AmountCents: 60000, TxnStatus: "Reversed", FinalisedAt: now}
	f.s.SweepSafaricomChecks(ctx)

	if st, note := codeStatus(t, f.s, good.ID); st != CodeMatched {
		t.Fatalf("a paid code is %q (%s), want matched", st, note)
	}
	if st, note := codeStatus(t, f.s, fake2.ID); st != CodeNotFound || note != safaricomNotFoundMsg {
		t.Fatalf("an unknown code is %q (%s), want not_found", st, note)
	}
	if st, _ := codeStatus(t, f.s, short.ID); st != CodeAmountMismatch {
		t.Fatalf("a short payment is %q, want amount_mismatch", st)
	}
	if st, _ := codeStatus(t, f.s, reversed.ID); st != CodeAmountMismatch {
		t.Fatalf("a reversed payment is %q, want amount_mismatch", st)
	}
	var disc int
	f.s.db.QueryRow(`SELECT discrepancy FROM orders WHERE id = ?`, fake2.ID).Scan(&disc)
	if disc != 1 {
		t.Fatal("the sale with an unknown code was not flagged for review")
	}

	// A later statement run keeps Safaricom's word, and the paid line
	// cannot verify a second sale.
	if _, err := f.s.ReconcileMpesaCodes(nil); err != nil {
		t.Fatal(err)
	}
	if st, _ := codeStatus(t, f.s, fake2.ID); st != CodeNotFound {
		t.Fatalf("re-run turned Safaricom's not_found into %q", st)
	}
	if st, _ := codeStatus(t, f.s, off.ID); st != CodePending {
		t.Fatalf("an unchecked code is %q, want pending", st)
	}

	// Keys removed in the cloud: the till stops asking.
	again := sale("sf-again", "QAG1G2G3G4")
	_ = again
	fake.askErr = mpesa.ErrCodeCheckOff
	f.s.SweepSafaricomChecks(ctx)
	if f.s.settings.GetBool(safaricomSetting, true) {
		t.Fatal("the check stayed on after the cloud said it is off")
	}
	var state string
	f.s.db.QueryRow(`SELECT state FROM mpesa_safaricom_checks WHERE receipt = 'QAG1G2G3G4'`).Scan(&state)
	if state != "off" {
		t.Fatalf("queued check state = %q, want off", state)
	}
}

func TestSafaricomAnswerAboutAnotherCodeIsIgnored(t *testing.T) {
	f := newMoneyTill(t)
	fake := &fakeChecker{ids: map[string]int64{}, answers: map[int64]mpesa.CodeCheckAnswer{}}
	codeCheckers.Store(f.s, fake)
	defer codeCheckers.Delete(f.s)
	_ = f.s.settings.Set(safaricomSetting, "true")
	o, err := f.checkout(models.MethodAccount, f.cust.ID, "sf-other")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.ManualConfirm(o.ID, "QAB1C2D3E4", f.principal()); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	f.s.SweepSafaricomChecks(ctx)
	fake.answers[fake.ids["QAB1C2D3E4"]] = mpesa.CodeCheckAnswer{State: "done", Receipt: "QXX1X2X3X4", AmountCents: 60000, TxnStatus: "Completed"}
	f.s.SweepSafaricomChecks(ctx)
	if st, _ := codeStatus(t, f.s, o.ID); st != CodePending {
		t.Fatalf("an answer about another code changed the check to %q", st)
	}
	var n int
	f.s.db.QueryRow(`SELECT COUNT(*) FROM mpesa_statement_lines`).Scan(&n)
	if n != 0 {
		t.Fatal("an answer about another code was stored as a statement line")
	}
	got := f.s.SafaricomCheckGet()
	if got.LastProblem == "" || !got.Enabled {
		t.Fatalf("settings view = %+v, want the problem shown", got)
	}
}

func TestSafaricomSettingsNeedTheCloud(t *testing.T) {
	f := newMoneyTill(t)
	_, err := f.s.SafaricomCheckSet(SafaricomCheckUpdate{Enabled: true, Shortcode: "12", Initiator: "api"})
	if err == nil {
		t.Fatal("a 2-digit short code was accepted")
	}
	_, err = f.s.SafaricomCheckSet(SafaricomCheckUpdate{Enabled: true, Shortcode: "600000", Initiator: "", IdentifierType: 4})
	if err == nil {
		t.Fatal("a missing initiator was accepted")
	}
	_, err = f.s.SafaricomCheckSet(SafaricomCheckUpdate{Enabled: true, Shortcode: "600000", Initiator: "apiop", IdentifierType: 4})
	if err == nil {
		t.Fatal("keys were accepted on a till with no cloud link")
	}
}
