package services

// v1.15.0 eTIMS supplier invoices, customs imports and KRA notices on the
// till, against a fake cloud.

import (
	"strings"
	"testing"
)

func supplierList() map[string]any {
	return map[string]any{"ok": true, "asOf": "20261218120000", "list": []any{
		map[string]any{
			"spplrTin": "P051111111A", "spplrBhfId": "00", "spplrNm": "Mwangi Wholesalers", "spplrInvcNo": float64(311),
			"pmtTyCd": "01", "salesDt": "20261215", "totAmt": 1160.0, "totTaxAmt": 160.0,
			"itemList": []any{
				map[string]any{"itemSeq": float64(1), "itemCd": "KE2NTU0000001", "itemNm": "M1", "bcd": "6161100000017",
					"qty": 10.0, "qtyUnitCd": "U", "prc": 58.0, "splyAmt": 580.0, "taxTyCd": "B", "taxblAmt": 580.0, "taxAmt": 80.0, "totAmt": 580.0},
				map[string]any{"itemSeq": float64(2), "itemCd": "KE2NTU0000002", "itemNm": "Something we do not stock",
					"qty": 5.0, "qtyUnitCd": "U", "prc": 116.0, "splyAmt": 580.0, "taxTyCd": "B", "taxblAmt": 580.0, "taxAmt": 80.0, "totAmt": 580.0},
			},
		},
	}}
}

func TestSupplierInvoicesFetchedOnceAndMatched(t *testing.T) {
	f := newMoneyTill(t)
	etimsOn(f)
	f.s.db.Exec(`UPDATE products SET barcode = '6161100000017' WHERE id = ?`, f.prodID)
	fake := &fakeEtims{reply: func(b map[string]any) (map[string]any, int, error) { return supplierList(), 200, nil }}
	useFakeEtims(t, fake)

	res, err := f.s.EtimsRefreshSupplierInvoices()
	if err != nil || res.New != 1 || res.Total != 1 {
		t.Fatalf("first refresh = %+v, %v; want 1 new", res, err)
	}
	if got := fake.calls[0]["lastReqDt"]; got != "" {
		t.Fatalf("first read starts from the beginning, sent %v", got)
	}
	res, _ = f.s.EtimsRefreshSupplierInvoices()
	if res.New != 0 {
		t.Fatalf("the same invoice was stored twice")
	}
	if got := fake.calls[1]["lastReqDt"]; got != "20261218120000" {
		t.Fatalf("second read should start where the first stopped, sent %v", got)
	}
	list, err := f.s.ListSupplierInvoices("open")
	if err != nil || len(list) != 1 {
		t.Fatalf("open invoices = %d, %v", len(list), err)
	}
	inv := list[0]
	if inv.TotalCents != 116000 || inv.TaxCents != 16000 || len(inv.Lines) != 2 {
		t.Fatalf("invoice = %+v", inv)
	}
	if inv.Lines[0].ProductID != f.prodID || inv.Lines[1].ProductID != 0 {
		t.Fatalf("barcode match = %d/%d, want %d/0", inv.Lines[0].ProductID, inv.Lines[1].ProductID, f.prodID)
	}
}

func TestSupplierInvoiceAcceptNeedsEveryLineMatched(t *testing.T) {
	f := newMoneyTill(t)
	etimsOn(f)
	f.s.db.Exec(`UPDATE products SET barcode = '6161100000017' WHERE id = ?`, f.prodID)
	fake := &fakeEtims{reply: func(b map[string]any) (map[string]any, int, error) {
		if b["action"] == "purchase_save" {
			return map[string]any{"ok": true, "pchsNo": float64(7)}, 200, nil
		}
		return supplierList(), 200, nil
	}}
	useFakeEtims(t, fake)
	if _, err := f.s.EtimsRefreshSupplierInvoices(); err != nil {
		t.Fatal(err)
	}
	list, _ := f.s.ListSupplierInvoices("open")
	id := list[0].ID

	if _, err := f.s.DecideSupplierInvoice(id, "accept", nil, f.principal()); err == nil || !strings.Contains(err.Error(), "line 2") {
		t.Fatalf("accept with an unmatched line: err = %v", err)
	}
	inv, err := f.s.DecideSupplierInvoice(id, "accept", map[int]int64{2: f.prodID}, f.principal())
	if err != nil {
		t.Fatalf("accept: %v", err)
	}
	if inv.Status != "accepted" || inv.PurchaseNo != 7 || inv.DecidedBy != "cash1" {
		t.Fatalf("after accept: %+v", inv)
	}
	var save map[string]any
	for _, c := range fake.calls {
		if c["action"] == "purchase_save" {
			save = c
		}
	}
	if save["clientRef"] != "P:P051111111A:00:311" || save["decision"] != "accept" {
		t.Fatalf("purchase_save body = %v", save)
	}
	lines, _ := save["lines"].([]map[string]any)
	if len(lines) != 2 {
		t.Fatalf("lines sent = %d", len(lines))
	}
	prod, _ := lines[1]["product"].(map[string]any)
	if prod["itemKey"] != "sku:SKU-M1" {
		t.Fatalf("line 2 should carry our product, got %v", prod)
	}
	if _, err := f.s.DecideSupplierInvoice(id, "reject", nil, f.principal()); err == nil {
		t.Fatal("a decided supplier invoice was decided again")
	}
}

func TestSupplierInvoiceKraRefusalKeepsItOpen(t *testing.T) {
	f := newMoneyTill(t)
	etimsOn(f)
	fake := &fakeEtims{reply: func(b map[string]any) (map[string]any, int, error) {
		if b["action"] == "purchase_save" {
			return map[string]any{"ok": false, "error": "KRA: invalid purchase"}, 422, nil
		}
		return supplierList(), 200, nil
	}}
	useFakeEtims(t, fake)
	_, _ = f.s.EtimsRefreshSupplierInvoices()
	list, _ := f.s.ListSupplierInvoices("open")
	if _, err := f.s.DecideSupplierInvoice(list[0].ID, "reject", map[int]int64{1: f.prodID, 2: f.prodID}, f.principal()); err == nil {
		t.Fatal("KRA refused but the till said yes")
	}
	list, _ = f.s.ListSupplierInvoices("open")
	if len(list) != 1 || list[0].Status != "new" || !strings.Contains(list[0].Error, "invalid purchase") {
		t.Fatalf("after refusal: %+v", list)
	}
	// the matches the owner chose are kept for the next try
	if list[0].Lines[1].ProductID != f.prodID {
		t.Fatalf("line match lost after a refusal")
	}
}

func TestImportItemsAcceptAndReject(t *testing.T) {
	f := newMoneyTill(t)
	etimsOn(f)
	fake := &fakeEtims{reply: func(b map[string]any) (map[string]any, int, error) {
		if b["action"] == "import_update" {
			return map[string]any{"ok": true}, 200, nil
		}
		return map[string]any{"ok": true, "asOf": "20261218130000", "list": []any{
			map[string]any{"taskCd": "2231943", "dclDe": "20261210", "itemSeq": float64(1), "dclNo": "C3333-2026",
				"hsCd": "1231531231", "itemNm": "M1", "orgnNatCd": "CN", "qty": 100.0, "qtyUnitCd": "U", "spplrNm": "Shenzhen Co",
				"invcFcurAmt": 500.0, "invcFcurCd": "USD"},
			map[string]any{"taskCd": "2231943", "dclDe": "20261210", "itemSeq": float64(2), "hsCd": "999", "itemNm": "Bolts"},
		}}, 200, nil
	}}
	useFakeEtims(t, fake)
	res, err := f.s.EtimsRefreshImports()
	if err != nil || res.New != 2 {
		t.Fatalf("refresh = %+v, %v", res, err)
	}
	items, _ := f.s.ListImportItems("open")
	if len(items) != 2 {
		t.Fatalf("open imports = %d", len(items))
	}
	var m1, bolts ImportItem
	for _, it := range items {
		if it.ItemSeq == 1 {
			m1 = it
		} else {
			bolts = it
		}
	}
	if m1.ProductID != f.prodID || m1.Currency != "USD" || m1.Origin != "CN" {
		t.Fatalf("import line = %+v", m1)
	}
	if err := f.s.DecideImportItem(bolts.ID, "accept", 0, f.principal()); err == nil {
		t.Fatal("accepted an import with no product")
	}
	if err := f.s.DecideImportItem(bolts.ID, "reject", 0, f.principal()); err != nil {
		t.Fatalf("reject: %v", err)
	}
	if err := f.s.DecideImportItem(m1.ID, "accept", f.prodID, f.principal()); err != nil {
		t.Fatalf("accept: %v", err)
	}
	last := fake.calls[len(fake.calls)-1]
	item, _ := last["item"].(map[string]any)
	if last["decision"] != "accept" || item["taskCd"] != "2231943" || last["product"] == nil {
		t.Fatalf("import_update body = %v", last)
	}
	open, _ := f.s.ListImportItems("open")
	if len(open) != 0 {
		t.Fatalf("still open: %d", len(open))
	}
}

func TestEtimsNoticesStoredAndRead(t *testing.T) {
	f := newMoneyTill(t)
	etimsOn(f)
	fake := &fakeEtims{reply: func(b map[string]any) (map[string]any, int, error) {
		return map[string]any{"ok": true, "asOf": "20261218140000", "list": []any{
			map[string]any{"noticeNo": float64(17), "title": "System maintenance", "cont": "eTIMS is down on Sunday.",
				"dtlUrl": "https://etims.kra.go.ke/notice/17", "regDt": "20261217090000"},
			map[string]any{"noticeNo": float64(18), "title": "Other", "cont": "x", "dtlUrl": "http://example.com/x", "regDt": "20261217100000"},
		}}, 200, nil
	}}
	useFakeEtims(t, fake)
	if res, err := f.s.EtimsRefreshNotices(); err != nil || res.New != 2 {
		t.Fatalf("refresh = %+v, %v", res, err)
	}
	if res, _ := f.s.EtimsRefreshNotices(); res.New != 0 {
		t.Fatal("notices stored twice")
	}
	list, _ := f.s.ListEtimsNotices()
	if len(list) != 2 || f.s.UnreadEtimsNotices() != 2 {
		t.Fatalf("notices = %d, unread %d", len(list), f.s.UnreadEtimsNotices())
	}
	for _, n := range list {
		if n.No == 18 && n.URL != "" {
			t.Fatalf("a non-https link was kept: %q", n.URL)
		}
	}
	_ = f.s.MarkEtimsNoticeRead(list[0].ID)
	if f.s.UnreadEtimsNotices() != 1 {
		t.Fatalf("unread after one read = %d", f.s.UnreadEtimsNotices())
	}
}

func TestEtimsListsNeedEtimsOn(t *testing.T) {
	f := newMoneyTill(t)
	if _, err := f.s.EtimsRefreshSupplierInvoices(); err == nil {
		t.Fatal("read KRA lists with eTIMS off")
	}
}
