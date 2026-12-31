// Package hash provides bcrypt hashing with zero project dependencies
// (keeps database and auth decoupled — no import cycle).
package hash

import (
	"golang.org/x/crypto/bcrypt"
)

var cost = bcrypt.DefaultCost

// CheapForTests makes hashing fast and weak. Only internal/dbtest calls it.
func CheapForTests() { cost = bcrypt.MinCost }

// Password hashes a plaintext password or PIN.
func Password(plain string) (string, error) {
	h, err := bcrypt.GenerateFromPassword([]byte(plain), cost)
	return string(h), err
}

// Verify reports whether the plaintext matches the hash.
func Verify(hashValue, plain string) bool {
	return bcrypt.CompareHashAndPassword([]byte(hashValue), []byte(plain)) == nil
}
