package mpesa

// Safaricom code checks (v1.15, item 2): the till asks the cloud function
// mpesa-code-check to look up a hand-typed M-Pesa code with the shop's own
// Daraja app (Transaction Status API). Safaricom answers later, so the till
// asks once and then reads the answer on later sweeps.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"posapp/internal/cloudmeta"
)

// ErrCodeCheckOff: the shop has no Safaricom keys saved in the cloud.
var ErrCodeCheckOff = errors.New("code_check_not_enabled")

// CodeCheckAnswer is Safaricom's answer for one code, as the cloud stored it.
type CodeCheckAnswer struct {
	ID          int64  `json:"id"`
	Receipt     string `json:"receipt"`
	State       string `json:"state"` // pending | done | not_found | failed
	ResultCode  int    `json:"result_code"`
	ResultDesc  string `json:"result_desc"`
	AmountCents int64  `json:"amount_cents"`
	TxnStatus   string `json:"txn_status"`
	FinalisedAt string `json:"finalised_at"` // UTC ISO
	DebitParty  string `json:"debit_party"`
	CreditParty string `json:"credit_party"`
}

// CodeChecker is what the till needs from the cloud (faked in tests).
type CodeChecker interface {
	Ask(ctx context.Context, receipt string) (int64, error)
	Answers(ctx context.Context, ids []int64) ([]CodeCheckAnswer, error)
}

// CloudCodeChecker calls mpesa-code-check with this till's identity.
type CloudCodeChecker struct {
	Base, Key, DeviceID, SecretHash string
	Client                          *http.Client
}

func NewCloudCodeChecker(base, key, deviceID, secretHash string) *CloudCodeChecker {
	return &CloudCodeChecker{
		Base: strings.TrimRight(base, "/"), Key: key, DeviceID: deviceID, SecretHash: secretHash,
		Client: &http.Client{Timeout: 30 * time.Second},
	}
}

func (c *CloudCodeChecker) call(ctx context.Context, payload map[string]any, out any) (int, error) {
	if c.Base == "" || c.Key == "" || c.DeviceID == "" || c.SecretHash == "" {
		return 0, fmt.Errorf("cloud link is not configured")
	}
	if err := cloudmeta.Guard(c.Base); err != nil {
		return 0, err
	}
	payload["p_device_id"] = c.DeviceID
	payload["p_secret_hash"] = c.SecretHash
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, "POST", c.Base+"/functions/v1/mpesa-code-check", bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("apikey", c.Key)
	req.Header.Set("Authorization", "Bearer "+c.Key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.Client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return resp.StatusCode, fmt.Errorf("code check: bad response (%d)", resp.StatusCode)
	}
	return resp.StatusCode, nil
}

// Ask starts a check and returns the cloud's id for it.
func (c *CloudCodeChecker) Ask(ctx context.Context, receipt string) (int64, error) {
	var out struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
		ID    int64  `json:"id"`
	}
	status, err := c.call(ctx, map[string]any{"action": "ask", "receipt": receipt}, &out)
	if err != nil {
		return 0, err
	}
	if out.Error == "not_enabled" {
		return 0, ErrCodeCheckOff
	}
	if status != 200 || !out.OK || out.ID == 0 {
		if out.Error == "" {
			out.Error = fmt.Sprintf("status %d", status)
		}
		return 0, fmt.Errorf("%s", out.Error)
	}
	return out.ID, nil
}

// Answers reads what Safaricom has said so far.
func (c *CloudCodeChecker) Answers(ctx context.Context, ids []int64) ([]CodeCheckAnswer, error) {
	var out struct {
		OK     bool              `json:"ok"`
		Error  string            `json:"error"`
		Checks []CodeCheckAnswer `json:"checks"`
	}
	status, err := c.call(ctx, map[string]any{"action": "results", "ids": ids}, &out)
	if err != nil {
		return nil, err
	}
	if status != 200 || !out.OK {
		return nil, fmt.Errorf("code check results: %s", out.Error)
	}
	return out.Checks, nil
}
