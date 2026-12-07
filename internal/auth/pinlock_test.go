package auth

import (
	"path/filepath"
	"testing"

	"posapp/internal/database"
)

// L3: when the lockout state cannot be read or written, PIN checks fail
// closed (report locked) instead of allowing unlimited guesses.
func TestPINLockoutFailsClosedOnDBError(t *testing.T) {
	db, err := database.Open("sqlite", filepath.Join(t.TempDir(), "a.db"), "")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Migrate(); err != nil {
		t.Fatal(err)
	}
	if got := PINLockRemaining(db, 999999); got != 0 {
		t.Fatalf("unknown user must read as unlocked (401 path), got %d", got)
	}
	db.Close()
	if got := RegisterPINFailure(db, 1); got < MinLockSeconds {
		t.Fatalf("RegisterPINFailure on a broken DB = %d, want >= %d", got, MinLockSeconds)
	}
	if got := PINLockRemaining(db, 1); got < MinLockSeconds {
		t.Fatalf("PINLockRemaining on a broken DB = %d, want >= %d", got, MinLockSeconds)
	}
}
