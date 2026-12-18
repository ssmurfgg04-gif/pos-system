package auth

import (
	"errors"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const TokenTTL = 12 * time.Hour

var ErrInvalidToken = errors.New("invalid token")

type claims struct {
	UserID int64  `json:"uid"`
	ShopID string `json:"shop,omitempty"`
	IatMs  int64  `json:"iat_ms,omitempty"`
	// Linked are the shops whose account the holder proved with a password
	// in this session (login checks every shop of the username), and
	// LinkedAtMs is when. Switch shop moves between them without asking
	// again, and the shop switcher lists only them (v1.14.1).
	Linked     []string `json:"lnk,omitempty"`
	LinkedAtMs int64    `json:"lnk_at,omitempty"`
	jwt.RegisteredClaims
}

// IssueToken signs a HS256 token for the user in a shop. The secret is
// per-box (shared across that box's shops, stored in the tenant registry)
// — never hardcoded. Empty shop means the legacy single-shop context.
func IssueToken(secret []byte, userID int64, username, shopID string) (string, error) {
	return IssueTokenLinked(secret, userID, username, shopID, nil, time.Time{})
}

// IssueTokenLinked is IssueToken plus the shops proved by password this
// session (see claims.Linked).
func IssueTokenLinked(secret []byte, userID int64, username, shopID string, linked []string, linkedAt time.Time) (string, error) {
	now := time.Now()
	c := claims{
		UserID: userID,
		ShopID: shopID,
		IatMs:  now.UnixMilli(),
		Linked: linked,
		RegisteredClaims: jwt.RegisteredClaims{
			Subject:   username,
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(TokenTTL)),
		},
	}
	if len(linked) > 0 && !linkedAt.IsZero() {
		c.LinkedAtMs = linkedAt.UnixMilli()
	} else {
		c.Linked = nil
	}
	t := jwt.NewWithClaims(jwt.SigningMethodHS256, c)
	return t.SignedString(secret)
}

// ParseChangedAt parses a password_changed_at stamp. Unparseable (or empty,
// pre-feature) values yield the zero time, which predates every token —
// sessions survive data quirks; only well-formed rotations invalidate.
func ParseChangedAt(s string) time.Time {
	t, err := time.Parse("2006-01-02T15:04:05.000Z", s)
	if err != nil {
		return time.Time{}
	}
	return t
}

// ParseToken validates and returns the user id, shop id, and issue time
// (for credential-change invalidation).
func ParseToken(secret []byte, tokenStr string) (int64, string, time.Time, error) {
	info, err := ParseTokenInfo(secret, tokenStr)
	if err != nil {
		return 0, "", time.Time{}, err
	}
	return info.UserID, info.ShopID, info.Issued, nil
}

// TokenInfo is everything a session token carries.
type TokenInfo struct {
	UserID   int64
	ShopID   string
	Issued   time.Time
	Linked   []string
	LinkedAt time.Time
}

// ParseTokenInfo validates a token and returns all of its claims.
func ParseTokenInfo(secret []byte, tokenStr string) (TokenInfo, error) {
	var c claims
	_, err := jwt.ParseWithClaims(tokenStr, &c, func(t *jwt.Token) (any, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
			return nil, ErrInvalidToken
		}
		return secret, nil
	})
	if err != nil || c.UserID == 0 {
		return TokenInfo{}, ErrInvalidToken
	}
	issued := time.Time{}
	if c.IatMs != 0 {
		issued = time.UnixMilli(c.IatMs)
	} else if c.IssuedAt != nil {
		issued = c.IssuedAt.Time
	}
	info := TokenInfo{UserID: c.UserID, ShopID: c.ShopID, Issued: issued}
	if len(c.Linked) > 0 && c.LinkedAtMs > 0 {
		info.Linked = c.Linked
		info.LinkedAt = time.UnixMilli(c.LinkedAtMs)
	}
	return info, nil
}
