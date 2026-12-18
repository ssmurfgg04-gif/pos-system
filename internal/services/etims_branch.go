package services

// etims_branch.go — v1.14.1: one team is one branch.
//
// KRA eTIMS registers each branch separately (same PIN, its own branch ID
// and device serial). LedgerPOS keeps one eTIMS connection per team, and
// every till of the team reports its sales through it. That is right when
// a team is one branch (it also shares one stock count), and wrong when
// an owner puts two branches in one team: the second branch's sales would
// be reported under the first branch's ID.
//
// A till can't see where the other tills stand, but it can notice the
// tell-tale sign: the store name or address someone typed on THIS till is
// replaced by a different one typed on another till of the team. Then the
// eTIMS screen warns until someone with settings access dismisses it.

import (
	"encoding/json"
	"fmt"
	"strings"
)

const (
	storeIdentityLocalKey = "store_identity_local"
	etimsBranchWarningKey = "etims_branch_warning"
)

var storeIdentityKeys = []string{"store_name", "store_address"}

// NoteLocalStoreIdentity records the store name and address as typed on
// this till (called by the settings API after a save).
func (s *Service) NoteLocalStoreIdentity(changed []string) {
	touched := false
	for _, k := range changed {
		for _, want := range storeIdentityKeys {
			if k == want {
				touched = true
			}
		}
	}
	if !touched {
		return
	}
	id := s.localStoreIdentity()
	for _, k := range storeIdentityKeys {
		if v := strings.TrimSpace(s.settings.Get(k)); v != "" {
			id[k] = v
		}
	}
	if b, err := json.Marshal(id); err == nil {
		_ = s.settings.Set(storeIdentityLocalKey, string(b))
	}
}

func (s *Service) localStoreIdentity() map[string]string {
	id := map[string]string{}
	_ = json.Unmarshal([]byte(s.settings.Get(storeIdentityLocalKey)), &id)
	return id
}

// checkBranchIdentity is called for each synced config value before it is
// applied. A different store name or address than the one typed here
// means another till of this team calls itself another shop.
func (s *Service) checkBranchIdentity(key, incoming, author string) {
	local := strings.TrimSpace(s.localStoreIdentity()[key])
	incoming = strings.TrimSpace(incoming)
	if local == "" || incoming == "" || strings.EqualFold(local, incoming) {
		return
	}
	label := map[string]string{"store_name": "store name", "store_address": "address"}[key]
	if author == "" {
		author = "another till"
	}
	msg := fmt.Sprintf("Another till in this team (%s) set the %s to %q, but this till had %q. If these tills are at different branches, give each branch its own team: every till in a team reports its sales to KRA under the same branch ID.",
		author, label, truncStr(incoming, 80), truncStr(local, 80))
	_ = s.settings.Set(etimsBranchWarningKey, msg)
	s.Audit(0, "sync", "BRANCH_MISMATCH", "settings", key, truncStr(msg, 300))
}

// DismissBranchWarning clears the warning and takes the team's current
// name and address as this till's own (the user confirmed they belong).
func (s *Service) DismissBranchWarning() {
	_ = s.settings.Set(etimsBranchWarningKey, "")
	id := map[string]string{}
	for _, k := range storeIdentityKeys {
		if v := strings.TrimSpace(s.settings.Get(k)); v != "" {
			id[k] = v
		}
	}
	if b, err := json.Marshal(id); err == nil {
		_ = s.settings.Set(storeIdentityLocalKey, string(b))
	}
}
