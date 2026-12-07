package services

import (
	"testing"
	"time"
)

func TestMatchCode(t *testing.T) {
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	p := CodePayment{PaymentID: 7, Receipt: "TLA1B2C3D4", AmountCents: 150000, At: at}
	cases := []struct {
		name    string
		line    *CodeLine
		covered bool
		want    string
	}{
		{"match exact", &CodeLine{ID: 1, PaidInCents: 150000, At: at.Add(-5 * time.Minute)}, true, CodeMatched},
		{"customer paid more", &CodeLine{ID: 1, PaidInCents: 160000, At: at}, true, CodeMatched},
		{"short amount", &CodeLine{ID: 1, PaidInCents: 149900, At: at}, true, CodeAmountMismatch},
		{"withdrawal line", &CodeLine{ID: 1, PaidInCents: 0, At: at}, true, CodeAmountMismatch},
		{"unknown code, statement covers", nil, true, CodeNotFound},
		{"unknown code, no statement yet", nil, false, CodePending},
		{"reused code", &CodeLine{ID: 1, PaidInCents: 150000, At: at, UsedByPayment: 3}, true, CodeAlreadyUsed},
		{"same payment re-check", &CodeLine{ID: 1, PaidInCents: 150000, At: at, UsedByPayment: 7}, true, CodeMatched},
		{"inside window", &CodeLine{ID: 1, PaidInCents: 150000, At: at.Add(-47 * time.Hour)}, true, CodeMatched},
		{"old code (time window)", &CodeLine{ID: 1, PaidInCents: 150000, At: at.Add(-10 * 24 * time.Hour)}, true, CodeWrongTime},
		{"future code (time window)", &CodeLine{ID: 1, PaidInCents: 150000, At: at.Add(49 * time.Hour)}, true, CodeWrongTime},
	}
	for _, c := range cases {
		got, note := MatchCode(p, c.line, c.covered)
		if got != c.want {
			t.Errorf("%s: got %s (%s), want %s", c.name, got, note, c.want)
		}
		if CodeProblem(got) && note == "" {
			t.Errorf("%s: problem without a note", c.name)
		}
	}
}

func TestParseAnyStamp(t *testing.T) {
	for _, s := range []string{"2026-12-01T10:00:00.000Z", "2026-12-01 10:00:00", "2026-12-01 10:00:00.123456"} {
		if parseAnyStamp(s).IsZero() {
			t.Errorf("could not parse %q", s)
		}
	}
}
