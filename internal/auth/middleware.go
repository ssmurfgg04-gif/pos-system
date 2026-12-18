package auth

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sort"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"posapp/internal/database"
	"posapp/internal/models"
)

// Principal is the authenticated caller, reloaded from the DB on every
// request so role/permission edits apply immediately (no stale JWT perms).
type Principal struct {
	ID       int64
	Username string
	FullName string
	RoleID   int64
	RoleName string
	ShopID   string
	// Shops proved by password this session and when (from the token,
	// set by the router; never serialized to the client).
	LinkedShops       []string
	LinkedAt          time.Time
	Active            bool
	MustRotate        bool
	PasswordChangedAt string
	Permissions       map[string]bool
}

func (p *Principal) Can(perm string) bool { return p.Permissions[perm] }

// LoadPrincipal fetches user + role permissions in two sequential queries
// (never nested — see the single-connection discipline).
func LoadPrincipal(db *database.DB, userID int64) (*Principal, error) {
	p := &Principal{Permissions: map[string]bool{}}
	var mustRotate int
	err := db.QueryRow(db.Rebind(`
                SELECT u.id, u.username, COALESCE(u.full_name,''), u.role_id, COALESCE(r.name,''), u.is_active,
                        COALESCE(u.must_rotate,0), COALESCE(u.password_changed_at,'')
                FROM users u JOIN roles r ON r.id = u.role_id
                WHERE u.id = ?`), userID).
		Scan(&p.ID, &p.Username, &p.FullName, &p.RoleID, &p.RoleName, &p.Active, &mustRotate, &p.PasswordChangedAt)
	if err != nil {
		return nil, err
	}
	p.MustRotate = mustRotate == 1
	if !p.Active {
		return nil, fmt.Errorf("user deactivated")
	}
	var permsJSON string
	if err := db.QueryRow(`SELECT permissions FROM roles WHERE id = ?`, p.RoleID).Scan(&permsJSON); err != nil {
		return nil, err
	}
	var perms []string
	if err := json.Unmarshal([]byte(permsJSON), &perms); err == nil {
		for _, k := range perms {
			p.Permissions[k] = true
		}
	}
	return p, nil
}

func (p *Principal) User() models.User {
	keys := make([]string, 0, len(p.Permissions))
	for k := range p.Permissions {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return models.User{
		ID: p.ID, Username: p.Username, FullName: p.FullName,
		RoleID: p.RoleID, RoleName: p.RoleName, Permissions: keys, Active: p.Active,
		MustRotate: p.MustRotate, ShopID: p.ShopID,
	}
}

// ---- PIN lockout (escalating: 5th failure locks 30s, doubling to 300s) ----

const (
	MaxFreePINFailures = 5
	MinLockSeconds     = 30
	MaxLockSeconds     = 300
)

// RegisterPINFailure increments the counter and (re)locks when threshold hit.
// Returns how many seconds the account is locked for (0 = not locked).
// Fails CLOSED (L3): when the counter cannot be read or the lock cannot be
// written, the caller is told the account is locked — a DB hiccup must
// never turn into unlimited PIN guesses.
func RegisterPINFailure(db *database.DB, userID int64) int {
	var fails int
	if err := db.QueryRow(`SELECT failed_pin_attempts FROM users WHERE id = ?`, userID).Scan(&fails); err != nil {
		log.Printf("[auth] PIN failure counter unreadable for user %d: %v", userID, err)
		return MinLockSeconds
	}
	fails++
	lock := 0
	if fails >= MaxFreePINFailures {
		lock = MinLockSeconds << (fails - MaxFreePINFailures)
		if lock > MaxLockSeconds {
			lock = MaxLockSeconds
		}
	}
	var until string
	if lock > 0 {
		until = time.Now().UTC().Add(time.Duration(lock) * time.Second).Format(time.RFC3339)
	}
	if _, err := db.Exec(db.Rebind(`UPDATE users SET failed_pin_attempts = ?, pin_locked_until = ? WHERE id = ?`), fails, until, userID); err != nil {
		log.Printf("[auth] PIN lockout not recorded for user %d: %v", userID, err)
		if lock < MinLockSeconds {
			lock = MinLockSeconds
		}
	}
	return lock
}

// ResetPINFailures clears the counter on success.
func ResetPINFailures(db *database.DB, userID int64) {
	if _, err := db.Exec(db.Rebind(`UPDATE users SET failed_pin_attempts = 0, pin_locked_until = '' WHERE id = ?`), userID); err != nil {
		log.Printf("[auth] PIN failure counter not reset for user %d: %v", userID, err)
	}
}

// PINLockRemaining returns seconds remaining in a lock (0 = unlocked).
// An unknown user is "unlocked" (the caller answers 401 as for any wrong
// PIN); an unreadable or corrupt lock state fails closed (L3).
func PINLockRemaining(db *database.DB, userID int64) int {
	var until string
	if err := db.QueryRow(`SELECT COALESCE(pin_locked_until,'') FROM users WHERE id = ?`, userID).Scan(&until); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return 0
		}
		log.Printf("[auth] PIN lock state unreadable for user %d: %v", userID, err)
		return MinLockSeconds
	}
	if until == "" {
		return 0
	}
	t, err := time.Parse(time.RFC3339, until)
	if err != nil {
		return MinLockSeconds
	}
	if d := int(time.Until(t).Seconds()); d > 0 {
		return d
	}
	return 0
}

// ---- Gin context helpers ----

const ctxPrincipal = "principal"
const ctxShopID = "shop"

// WithShopID stores the request's tenant; ShopID reads it ("" if unset).
func WithShopID(c *gin.Context, shopID string) { c.Set(ctxShopID, shopID) }
func ShopID(c *gin.Context) string {
	if v, ok := c.Get(ctxShopID); ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

func WithPrincipal(c *gin.Context, p *Principal) { c.Set(ctxPrincipal, p) }

func FromContext(c *gin.Context) *Principal {
	if v, ok := c.Get(ctxPrincipal); ok {
		if p, ok := v.(*Principal); ok {
			return p
		}
	}
	return nil
}

// RequirePermission is the server-side RBAC gate. The frontend hides UI;
// this enforces.
func RequirePermission(perm string) gin.HandlerFunc {
	return func(c *gin.Context) {
		p := FromContext(c)
		if p == nil {
			c.AbortWithStatusJSON(401, gin.H{"error": "Authentication required"})
			return
		}
		if !p.Can(perm) {
			c.AbortWithStatusJSON(403, gin.H{"error": "Missing permission: " + perm})
			return
		}
		c.Next()
	}
}

// RequirePermissionAny is the gate for endpoints any of several permissions
// may use. v1.6.2: contacting a customer on WhatsApp is orders.notify work,
// but live tills (the cyber-café machines especially) run roles created
// before that key existed — the cashier who made the sale (pos.sell) gets
// the same interface instead of an admin-only button.
func RequirePermissionAny(perms ...string) gin.HandlerFunc {
	return func(c *gin.Context) {
		p := FromContext(c)
		if p == nil {
			c.AbortWithStatusJSON(401, gin.H{"error": "Authentication required"})
			return
		}
		for _, perm := range perms {
			if p.Can(perm) {
				c.Next()
				return
			}
		}
		c.AbortWithStatusJSON(403, gin.H{"error": "Missing permission: " + strings.Join(perms, " or ")})
	}
}
