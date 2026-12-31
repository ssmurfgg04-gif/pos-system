package hash

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/crypto/bcrypt"
)

// The app itself must never hash with the cheap setting that tests use.
func TestTheAppHashesAtFullStrength(t *testing.T) {
	h, err := Password("4826")
	if err != nil {
		t.Fatal(err)
	}
	if c, err := bcrypt.Cost([]byte(h)); err != nil || c < bcrypt.DefaultCost {
		t.Fatalf("cost %d, want at least %d (%v)", c, bcrypt.DefaultCost, err)
	}
	if !Verify(h, "4826") || Verify(h, "4827") {
		t.Fatal("Verify is wrong")
	}
	root := filepath.Join("..", "..")
	err = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			switch d.Name() {
			case "node_modules", ".git", "dist", "dbtest":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") || filepath.Base(p) == "hash.go" {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if s := string(b); strings.Contains(s, "CheapForTests") || strings.Contains(s, "internal/dbtest") {
			t.Errorf("%s uses the test-only cheap hashing", p)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
