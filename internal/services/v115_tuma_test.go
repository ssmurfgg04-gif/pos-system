package services

// v115_tuma_test.go — item 12: M-Pesa prompts through a shop's own Tuma
// account. The cloud turns Tuma's flat callback into the Daraja envelope
// (supabase/functions/_shared/tuma.ts); the shared fixture file pins that
// shape on both sides, and here each fixture runs through the same claim
// sweep and stored-amount guard as a Buni result.

import (
	"encoding/json"
	"os"
	"testing"

	"posapp/internal/models"
)

type tumaFixture struct {
	Name   string          `json:"name"`
	Daraja json.RawMessage `json:"daraja"`
}

func loadTumaFixtures(t *testing.T) map[string]json.RawMessage {
	t.Helper()
	b, err := os.ReadFile("../../supabase/functions/_shared/tuma_fixtures.json")
	if err != nil {
		t.Fatalf("read fixtures: %v", err)
	}
	var list []tumaFixture
	if err := json.Unmarshal(b, &list); err != nil {
		t.Fatalf("parse fixtures: %v", err)
	}
	out := map[string]json.RawMessage{}
	for _, f := range list {
		out[f.Name] = f.Daraja
	}
	return out
}

func TestTumaResultsRunThroughTheSameGuard(t *testing.T) {
	fx := loadTumaFixtures(t)
	s := seedSTKLegService(t)
	oldURL := cloudBaseURL
	srv := buniCloudFake(t, func(in map[string]any) map[string]any {
		return map[string]any{"ok": false, "error": "unused"}
	}, &[][]byte{})
	cloudBaseURL = srv.URL
	t.Cleanup(func() { cloudBaseURL = oldURL })
	armBuni(s)
	run := func(checkout string, ev json.RawMessage) (int64, int64) {
		orderID, payID := seedBuniLeg(t, s, checkout, false)
		q := &[][]byte{[]byte(ev)}
		s.claimBuniEventsForTest = func(ids []string) []buniClaimedEvent { return claimForTest(q, ids) }
		s.SweepBuni()
		return orderID, payID
	}

	// Paid with the stored amount (KES 1,160): the sale completes and the
	// receipt code is kept in capitals.
	o1, p1 := run("ws_CO_TUMA_OK", fx["paid"])
	assertOrderStatus(t, s, o1, models.OrderPaid)
	assertPaymentStatus(t, s, p1, "COMPLETED")
	var receipt string
	s.db.QueryRow(`SELECT mpesa_receipt FROM payments WHERE id = ?`, p1).Scan(&receipt)
	if receipt != "TGH7XY89Z2" {
		t.Fatalf("receipt = %q", receipt)
	}

	// Cancelled on the phone: the prompt fails, the sale waits.
	o2, p2 := run("ws_CO_TUMA_NO", fx["cancelled"])
	assertOrderStatus(t, s, o2, models.OrderPending)
	assertPaymentStatus(t, s, p2, "FAILED")

	// Result code 0 without status "completed" is not a payment.
	o3, p3 := run("ws_CO_TUMA_ODD", fx["zero code but not completed"])
	assertOrderStatus(t, s, o3, models.OrderPending)
	assertPaymentStatus(t, s, p3, "FAILED")
}

func TestTumaPaymentProfileChecks(t *testing.T) {
	s := newSyncTestService(t)
	_ = s.settings.Set("sync_disabled", "1")
	if _, err := s.PaymentProfileSet(PaymentProfileUpdate{STKMode: "tuma", TumaEmail: "not-an-email"}); err == nil {
		t.Fatal("a Tuma route needs the account's email")
	}
	long := string(make([]byte, 201))
	if _, err := s.PaymentProfileSet(PaymentProfileUpdate{STKMode: "manual", TumaAPIKey: &long}); err == nil {
		t.Fatal("an over-long Tuma key must be refused")
	}
	_, err := s.PaymentProfileSet(PaymentProfileUpdate{STKMode: "tuma", TumaEmail: "Shop@Example.co.ke"})
	if err == nil {
		t.Fatal("Tuma prompts need the cloud link; offline must say so")
	}
	for _, ok := range []string{"shop@example.co.ke", "a.b@tuma.co.ke"} {
		if !tumaEmailOK(ok) {
			t.Fatalf("%s should pass", ok)
		}
	}
	for _, bad := range []string{"", "@x.co", "a@b", "a b@c.com", "a@b@c.com", "a@b.c"} {
		if tumaEmailOK(bad) {
			t.Fatalf("%q should fail", bad)
		}
	}
}
