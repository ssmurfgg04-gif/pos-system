package handlers

// team_owner.go — the Owner-approval dialog endpoint (v1.3.2).
//
// Cloud owner RPCs (store create/assign, device approve/remove, invites,
// portal credentials, PIN-reset approval) verify a HUMAN via a short-lived
// capability minted from the owner's portal credential. The Settings → Team
// panel collects the username+password ONCE, this endpoint mints + caches
// the capability, and every subsequent owner action reuses it silently.

import (
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"posapp/internal/auth"
	"posapp/internal/services"
)

type ownerApprovalBody struct {
	Username string `json:"username" binding:"required"`
	Password string `json:"password" binding:"required"`
}

// TeamOwnerApproval (settings.manage) proves the owner's portal credential
// to the cloud and caches the capability for this till's session.
func (h *H) TeamOwnerApproval(c *gin.Context) {
	p := h.principal(c)
	var body ownerApprovalBody
	if err := c.ShouldBindJSON(&body); err != nil {
		h.fail(c, 400, "owner username and password are required")
		return
	}
	owner, expiresIn, err := h.svc(c).MintOwnerCapability(body.Username, body.Password)
	if err != nil {
		if services.OwnerApprovalRequired(err) || services.IsOwnerAuthError(err) {
			// 422, never 401: a wrong portal password is THIS dialog's
			// problem, not a dead session. 401 makes the frontend's
			// session-expiry interceptor wipe the token and dump the
			// owner on the login page mid-task (the kick-out bug).
			h.fail(c, 422, err.Error())
			return
		}
		h.fail(c, 502, err.Error())
		return
	}
	h.svc(c).Audit(p.ID, p.Username, "OWNER_APPROVAL", "settings", "",
		"cloud owner capability minted for "+owner)
	h.ok(c, gin.H{
		"owner":      owner,
		"expiresAt":  time.Now().Add(expiresIn).UTC().Format(time.RFC3339),
		"expiresInS": int(expiresIn.Seconds()),
	})
}

// OwnerApprovalStatus tells the frontend whether an approval is already
// cached (so the Team panel can show a quiet "approved as <owner>" chip).
func (h *H) TeamOwnerApprovalStatus(c *gin.Context) {
	h.ok(c, gin.H{"state": services.MarshalOwnerCapabilityState()})
}

var _ = http.StatusOK

// OwnerApprovalCode marks an answer the frontend turns into the "Owner
// password" dialog (v1.17.2): the cloud refused an owner-only action
// because no valid owner pass rode along.
const OwnerApprovalCode = "owner_approval_required"

const (
	ownerApprovalPlain = "Only the shop owner can do this. Enter the owner's username and password."
	ownerSetupPlain    = "Only the shop owner can do this. Turn on owner checks first: Settings → Team → Owner checks."
)

// ownerApprovalFailure answers 403 + code when err is the cloud's owner
// gate, and reports whether it did. ownerSetupNeeded says the shop has no
// owner cloud login yet (no password can help; the owner must set one).
func ownerApprovalFailure(c *gin.Context, err error) bool {
	if !services.OwnerApprovalRequired(err) {
		return false
	}
	setup := strings.Contains(strings.ToLower(err.Error()), "set the owner cloud password first")
	msg := ownerApprovalPlain
	if setup {
		msg = ownerSetupPlain
	}
	c.JSON(http.StatusForbidden, gin.H{"error": msg, "code": OwnerApprovalCode, "ownerSetupNeeded": setup})
	return true
}

// failOwnerAware is h.fail for cloud owner actions: the owner gate becomes
// a recognisable 403, anything else keeps its status and message.
func (h *H) failOwnerAware(c *gin.Context, status int, err error) {
	if ownerApprovalFailure(c, err) {
		return
	}
	h.fail(c, status, err.Error())
}

// OwnerChecksGet (settings.manage) — Settings → Team "Owner checks" row:
// whether this shop has an owner cloud login, and whether the signed-in
// user may set it (owner-level: settings.manage + users.manage).
func (h *H) OwnerChecksGet(c *gin.Context) {
	p := h.principal(c)
	_, canSet := userIsOwnerLevel(h.db(c), p.ID)
	st, err := h.svc(c).OwnerChecksStatus()
	if err != nil {
		h.failWith(c, 502, gin.H{"error": err.Error(), "linked": st.Linked, "canSet": canSet})
		return
	}
	h.ok(c, gin.H{"linked": st.Linked, "on": st.On, "username": st.Username, "setAt": st.SetAt, "canSet": canSet})
}

type ownerChecksBody struct {
	Password string `json:"password"`
}

// OwnerChecksSet (settings.manage + owner-level) — turns owner checks on:
// the signed-in owner proves their LOCAL password, then this till saves
// that login online (waiting for the answer, so a refusal shows). Changing
// an existing owner login needs the owner pass: the cloud's gate comes back
// as the usual 403 owner code and the dialog takes over.
func (h *H) OwnerChecksSet(c *gin.Context) {
	p := h.principal(c)
	username, isOwner := userIsOwnerLevel(h.db(c), p.ID)
	if !isOwner {
		h.fail(c, 403, "Only the shop owner can turn on owner checks.")
		return
	}
	var body ownerChecksBody
	if err := c.ShouldBindJSON(&body); err != nil || body.Password == "" {
		h.fail(c, 400, "Enter your password.")
		return
	}
	if h.LoginRL != nil && !h.LoginRL.Allow("owner-checks:"+strings.ToLower(username)) {
		h.fail(c, 429, "Too many tries. Wait a minute and try again.")
		return
	}
	db := h.db(c)
	var pwHash string
	if err := db.QueryRow(db.Rebind(`SELECT COALESCE(password_hash,'') FROM users WHERE id = ? AND is_active = 1`), p.ID).Scan(&pwHash); err != nil || !auth.VerifyPassword(pwHash, body.Password) {
		h.svc(c).Audit(p.ID, p.Username, "OWNER_CHECKS_DENIED", "settings", "", "wrong password")
		// 422, never 401: a wrong password here must not sign the owner out.
		h.fail(c, 422, "That password is not right. Use the password you sign in with.")
		return
	}
	if h.LoginRL != nil {
		h.LoginRL.Forget("owner-checks:" + strings.ToLower(username))
	}
	if err := h.svc(c).PortalPublishCredentialsSync(username, body.Password); err != nil {
		h.failOwnerAware(c, 502, err)
		return
	}
	h.svc(c).Audit(p.ID, p.Username, "OWNER_CHECKS_ON", "settings", "", "owner login saved online for "+username)
	st, err := h.svc(c).OwnerChecksStatus()
	if err != nil || !st.On {
		st = services.OwnerChecks{Linked: true, On: true, Username: username}
	}
	h.ok(c, gin.H{"linked": true, "on": st.On, "username": st.Username, "setAt": st.SetAt, "canSet": true})
}
