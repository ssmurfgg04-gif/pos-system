package database

import "testing"

// The v1.16.0 schema head. Bump this together with a new migration, so a
// migration added or lost by mistake shows up here.
func TestHeadVersionV115(t *testing.T) {
	if HeadVersion() != 52 {
		t.Fatalf("schema head = %d", HeadVersion())
	}
}
