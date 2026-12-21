package services

// tillfiles.go — v1.17.2: the till's own client for the cloud "till-files"
// function (product photos in file storage, off-till backups through the
// cloud). Built from the same cloud link the sync uses; only an approved
// till on the cloud link gets one.

import (
	"net/http"

	"posapp/internal/tillfiles"
)

// tillFilesHTTPForTest replaces the HTTP client (tests use TLS fakes).
var tillFilesHTTPForTest *http.Client

// TillFiles returns the client for this till, or ok=false when the till is
// not an approved member of the cloud link.
func (s *Service) TillFiles() (*tillfiles.Client, bool) {
	c, ok := s.syncConfig()
	if !ok || c.mode != "rpc" || !s.settings.GetBool("sync_approved", false) {
		return nil, false
	}
	tf := &tillfiles.Client{Base: c.base, Key: c.key, DeviceID: c.device, SecretHash: c.secretHash, HTTP: tillFilesHTTPForTest}
	if !tf.Ready() {
		return nil, false
	}
	return tf, true
}
