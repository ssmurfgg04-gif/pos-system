package services

import "testing"

func TestScoreKraReadinessAllGood(t *testing.T) {
	r := scoreKraReadiness(readinessInputs{Enabled: true, Connected: true, KraPin: "P051234567X", ActiveProducts: 3})
	if r.Score != 100 {
		t.Fatalf("score = %d, checks %+v", r.Score, r.Checks)
	}
	for _, c := range r.Checks {
		if !c.OK {
			t.Fatalf("check %s not ok: %+v", c.Key, c)
		}
	}
}

func TestScoreKraReadinessGaps(t *testing.T) {
	r := scoreKraReadiness(readinessInputs{KraPin: "12345", ActiveProducts: 4, NoClass: 2, Failed: 1, BranchWarning: "two shops"})
	if r.Score != 10 { // only half the item points (2 of 4 classed)
		t.Fatalf("score = %d, checks %+v", r.Score, r.Checks)
	}
	// a default class covers products without their own
	r = scoreKraReadiness(readinessInputs{Enabled: true, Connected: true, KraPin: "P051234567X", ActiveProducts: 4, NoClass: 4, DefaultClsCd: "5020230100", StalePending: 2})
	if r.Score != 85 {
		t.Fatalf("score = %d, checks %+v", r.Score, r.Checks)
	}
	// a bad tax type costs item points even with classes set
	r = scoreKraReadiness(readinessInputs{Enabled: true, Connected: true, KraPin: "P051234567X", ActiveProducts: 4, BadTax: 1})
	if r.Score != 95 {
		t.Fatalf("score = %d, checks %+v", r.Score, r.Checks)
	}
}

func TestKraReadinessFromStatus(t *testing.T) {
	f := newMoneyTill(t)
	fake := &fakeEtims{reply: func(b map[string]any) (map[string]any, int, error) {
		return map[string]any{"ok": true, "device": map[string]any{"connected": true, "tin": "P051234567X", "defaultClsCd": ""}}, 200, nil
	}}
	useFakeEtims(t, fake)
	etimsOn(f)
	st := f.s.EtimsStatusNow()
	if st.Readiness == nil {
		t.Fatal("no readiness on status")
	}
	var items *ReadinessCheck
	for i := range st.Readiness.Checks {
		if st.Readiness.Checks[i].Key == "items" {
			items = &st.Readiness.Checks[i]
		}
	}
	// the fixture's product has no class and there is no default
	if items == nil || items.OK {
		t.Fatalf("items check: %+v", items)
	}
	if st.Readiness.Score <= 0 || st.Readiness.Score >= 100 {
		t.Fatalf("score = %d", st.Readiness.Score)
	}
}
