package database

import "testing"

func TestRebindPG(t *testing.T) {
	cases := []struct{ in, want string }{
		{`SELECT 1`, `SELECT 1`},
		{`SELECT * FROM t WHERE a = ? AND b = ?`, `SELECT * FROM t WHERE a = $1 AND b = $2`},
		{`SELECT * FROM t WHERE a = $1 AND b = $2`, `SELECT * FROM t WHERE a = $1 AND b = $2`},
		{`SELECT 'what?' , "c?" FROM t WHERE a = ?`, `SELECT 'what?' , "c?" FROM t WHERE a = $1`},
		{`SELECT 'it''s?' WHERE a = ?`, `SELECT 'it''s?' WHERE a = $1`},
		{"SELECT a -- why?\nFROM t WHERE a = ?", "SELECT a -- why?\nFROM t WHERE a = $1"},
	}
	for _, c := range cases {
		got := rebindPG(c.in)
		if got != c.want {
			t.Errorf("rebindPG(%q) = %q, want %q", c.in, got, c.want)
		}
		if again := rebindPG(got); again != got {
			t.Errorf("rebindPG not idempotent on %q: %q", got, again)
		}
	}
}
