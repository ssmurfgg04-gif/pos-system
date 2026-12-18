package services

// approvals.go — v1.15.0 supervisor sign-off. Some steps go past a limit
// the owner set (a cash-up that is short by more than the allowed amount,
// a discount bigger than this role may give). The cashier keeps working:
// a supervisor walks over and types their own PIN on the same till. The
// PIN is checked here with the same escalating lockout as PIN sign-in.

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"posapp/internal/auth"
	"posapp/internal/models"
)

// ErrApprovalRequired matches every ApprovalError (errors.Is).
var ErrApprovalRequired = errors.New("a supervisor needs to approve this")

// ApprovalError says which permission the approver must hold and why the
// step needs one, so the till can show the supervisor PIN box.
type ApprovalError struct {
	Perm   string
	Reason string
}

func (e *ApprovalError) Error() string {
	if e.Reason != "" {
		return e.Reason
	}
	return ErrApprovalRequired.Error()
}

func (e *ApprovalError) Is(target error) bool { return target == ErrApprovalRequired }

// Approval is what a request carries when a supervisor typed their PIN.
type Approval struct {
	ApproverID  int64  `json:"approverId"`
	ApproverPIN string `json:"approverPin"`
}

// VerifyApprover returns who approves the step: the caller themselves when
// their own role holds perm, otherwise the supervisor whose PIN came with
// the request. reason is shown when nobody valid approved.
func (s *Service) VerifyApprover(p *auth.Principal, perm string, a Approval, reason string) (*auth.Principal, error) {
	if p != nil && p.Can(perm) {
		return p, nil
	}
	if a.ApproverID == 0 || strings.TrimSpace(a.ApproverPIN) == "" {
		return nil, &ApprovalError{Perm: perm, Reason: reason}
	}
	if p != nil && a.ApproverID == p.ID {
		return nil, &ApprovalError{Perm: perm, Reason: "another person has to approve this"}
	}
	if wait := auth.PINLockRemaining(s.db, a.ApproverID); wait > 0 {
		return nil, fmt.Errorf("%w: that PIN is locked, try again in %ds", ErrInvalidInput, wait)
	}
	var pinHash string
	if err := s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(pin_hash,'') FROM users WHERE id = ? AND is_active = 1`), a.ApproverID).Scan(&pinHash); err != nil || pinHash == "" {
		return nil, &ApprovalError{Perm: perm, Reason: "that supervisor can't approve on this till"}
	}
	if !auth.VerifyPassword(pinHash, a.ApproverPIN) {
		if lock := auth.RegisterPINFailure(s.db, a.ApproverID); lock > 0 {
			return nil, fmt.Errorf("%w: wrong PIN, locked for %ds", ErrInvalidInput, lock)
		}
		return nil, &ApprovalError{Perm: perm, Reason: "wrong supervisor PIN"}
	}
	auth.ResetPINFailures(s.db, a.ApproverID)
	ap, err := auth.LoadPrincipal(s.db, a.ApproverID)
	if err != nil || !ap.Can(perm) {
		return nil, &ApprovalError{Perm: perm, Reason: "that person's role can't approve this"}
	}
	return ap, nil
}

// ListApprovers: active staff with a PIN whose role holds perm (name and
// role only, for the supervisor picker).
func (s *Service) ListApprovers(perm string) []models.PinUser {
	out := []models.PinUser{}
	rows, err := s.db.Query(`
                SELECT u.id, u.username, COALESCE(u.full_name, u.username), COALESCE(r.name,''), COALESCE(r.permissions,'')
                FROM users u JOIN roles r ON r.id = u.role_id
                WHERE u.is_active = 1 AND u.pin_hash != ''
                ORDER BY u.id`)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var u models.PinUser
		var permsJSON string
		if rows.Scan(&u.ID, &u.Username, &u.FullName, &u.RoleName, &permsJSON) != nil {
			break
		}
		var perms []string
		_ = json.Unmarshal([]byte(permsJSON), &perms)
		for _, k := range perms {
			if k == perm {
				out = append(out, u)
				break
			}
		}
	}
	return out
}

// kes renders cents for a sentence the cashier reads ("KES 1,250" or
// "KES 1,250.50").
func kes(cents int64) string {
	sign := ""
	if cents < 0 {
		sign, cents = "-", -cents
	}
	whole := fmt.Sprint(cents / 100)
	for i := len(whole) - 3; i > 0; i -= 3 {
		whole = whole[:i] + "," + whole[i:]
	}
	if c := cents % 100; c != 0 {
		return fmt.Sprintf("%sKES %s.%02d", sign, whole, c)
	}
	return sign + "KES " + whole
}
