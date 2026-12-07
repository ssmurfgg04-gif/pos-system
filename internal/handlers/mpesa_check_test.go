package handlers_test

import (
	"bytes"
	"fmt"
	"mime/multipart"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func uploadStatement(t *testing.T, engine *gin.Engine, token, name, body string) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, _ := mw.CreateFormFile("file", name)
	fw.Write([]byte(body))
	mw.Close()
	req := httptest.NewRequest("POST", "/api/v1/mpesa-check/import", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)
	return w
}

func manualSale(t *testing.T, engine *gin.Engine, token string, product int, code string) int64 {
	t.Helper()
	w := do(t, engine, "POST", "/api/v1/orders/checkout", token, map[string]any{
		"items":         []map[string]any{{"productId": product, "qtyMilli": 1000}},
		"paymentMethod": "mpesa", "paymentMode": "manual",
	})
	if w.Code != 201 {
		t.Fatalf("checkout: %d %s", w.Code, w.Body.String())
	}
	o := dataMap(t, w)
	w = do(t, engine, "POST", fmt.Sprintf("/api/v1/orders/%d/manual", int64(o["id"].(float64))), token, map[string]any{"receiptCode": code})
	if w.Code != 200 {
		t.Fatalf("manual confirm: %d %s", w.Code, w.Body.String())
	}
	return int64(dataMap(t, w)["totalCents"].(float64))
}

func TestMpesaCheckImportAndReport(t *testing.T) {
	engine, admin, cashier, _ := newTestServer(t)

	// Cashier cannot open the screen or import.
	if w := do(t, engine, "GET", "/api/v1/mpesa-check", cashier, nil); w.Code != 403 {
		t.Fatalf("cashier mpesa-check should 403, got %d", w.Code)
	}
	if w := uploadStatement(t, engine, cashier, "s.csv", "x"); w.Code != 403 {
		t.Fatalf("cashier import should 403, got %d", w.Code)
	}

	good := manualSale(t, engine, cashier, 5, "TLA1B2C3D4")
	short := manualSale(t, engine, cashier, 6, "TLA1B2C3D5")
	manualSale(t, engine, cashier, 7, "TLA1B2C3D6") // made up

	// Before any statement: pending.
	w := do(t, engine, "GET", "/api/v1/mpesa-check", admin, nil)
	if w.Code != 200 {
		t.Fatalf("report: %d %s", w.Code, w.Body.String())
	}
	counts := dataMap(t, w)["counts"].(map[string]any)
	if counts["pending"] != float64(3) {
		t.Fatalf("want 3 pending, got %v", counts)
	}

	eat := time.FixedZone("EAT", 3*3600)
	now := time.Now().In(eat)
	ts := func(d time.Duration) string { return now.Add(d).Format("2006-01-02 15:04:05") }
	csv := "Organisation Name:,Demo Shop\nTime Period:,x\n\n" +
		"Receipt No.,Completion Time,Initiation Time,Details,Transaction Status,Paid In,Withdrawn,Balance,Balance Confirmed,Reason Type,Other Party Info,Linked Transaction ID,A/C No.\n" +
		fmt.Sprintf("TLA1B2C3D4,%s,%s,Pay Bill from 2547XXXXX,Completed,\"%.2f\",,\"10,000.00\",true,Pay Bill Online,2547******12 - JOHN,,\n", ts(-time.Hour), ts(-time.Hour), float64(good)/100) +
		fmt.Sprintf("TLA1B2C3D5,%s,%s,Pay Bill from 2547XXXXX,Completed,\"%.2f\",,\"10,000.00\",true,Pay Bill Online,2547******34 - MARY,,\n", ts(-time.Hour), ts(-time.Hour), float64(short-100)/100) +
		fmt.Sprintf("TLZZZZZZZ1,%s,%s,Earlier payment,Completed,100.00,,1.00,true,,,,\n", ts(-30*time.Hour), ts(-30*time.Hour)) +
		fmt.Sprintf("TLZZZZZZZ2,%s,%s,Later payment,Completed,100.00,,1.00,true,,,,\n", ts(2*time.Hour), ts(2*time.Hour))

	w = uploadStatement(t, engine, admin, "statement.csv", csv)
	if w.Code != 200 {
		t.Fatalf("import: %d %s", w.Code, w.Body.String())
	}
	res := dataMap(t, w)
	if res["newRows"] != float64(4) {
		t.Fatalf("newRows: %v", res)
	}
	w = do(t, engine, "GET", "/api/v1/mpesa-check", admin, nil)
	rep := dataMap(t, w)
	counts = rep["counts"].(map[string]any)
	if counts["matched"] != float64(1) || counts["amount_mismatch"] != float64(1) || counts["not_found"] != float64(1) {
		t.Fatalf("counts after import: %v", counts)
	}
	items := rep["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("want 2 problem items, got %d", len(items))
	}
	cs := rep["cashiers"].([]any)[0].(map[string]any)
	if cs["problems"] != float64(2) || cs["matched"] != float64(1) {
		t.Fatalf("cashier summary: %v", cs)
	}
	// Re-import is idempotent.
	w = uploadStatement(t, engine, admin, "statement.csv", csv)
	if w.Code != 200 || dataMap(t, w)["newRows"] != float64(0) {
		t.Fatalf("re-import: %d %s", w.Code, w.Body.String())
	}
	// Flagged sale shows in the audit log.
	w = do(t, engine, "GET", "/api/v1/audit", admin, nil)
	if !strings.Contains(w.Body.String(), "MPESA_CODE_NOT_FOUND") || !strings.Contains(w.Body.String(), "MPESA_CODE_AMOUNT_MISMATCH") {
		t.Fatalf("audit missing flags: %s", w.Body.String()[:min(400, len(w.Body.String()))])
	}
	// PDF rejected with a plain message.
	w = uploadStatement(t, engine, admin, "s.pdf", "%PDF-1.4 ...")
	if w.Code != 400 || !strings.Contains(w.Body.String(), "CSV or Excel") {
		t.Fatalf("pdf: %d %s", w.Code, w.Body.String())
	}
}
