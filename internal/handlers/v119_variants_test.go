package handlers_test

import (
	"strings"
	"testing"
)

// v1.19 sizes and colours over HTTP: who may add them, that the till sees
// them grouped, editing, and the CSV round trip.
func TestVariantsOverHTTP(t *testing.T) {
	engine, admin, cashier, _ := newTestServer(t)
	body := map[string]any{
		"name": "School shoe", "categoryId": 1, "priceCents": 250000, "costCents": 150000, "trackStock": true,
		"variants": []map[string]any{
			{"size": "36", "colour": "Black", "stockQtyMilli": 4000, "barcode": "88036"},
			{"size": "37", "colour": "Black", "stockQtyMilli": 6000},
		},
	}
	if w := do(t, engine, "POST", "/api/v1/products/variants", cashier, body); w.Code != 403 {
		t.Fatalf("cashier added products: %d", w.Code)
	}
	w := do(t, engine, "POST", "/api/v1/products/variants", admin, body)
	if w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	find := func(size string) map[string]any {
		t.Helper()
		l := do(t, engine, "GET", "/api/v1/products?search=school+shoe", cashier, nil)
		for _, r := range decode(t, l)["data"].([]any) {
			if p := r.(map[string]any); p["variantSize"] == size {
				return p
			}
		}
		t.Fatalf("size %s not listed: %s", size, l.Body.String())
		return nil
	}
	p36 := find("36")
	if p36["name"] != "School shoe (Black, size 36)" || p36["variantName"] != "School shoe" || p36["variantGroup"] == "" || p36["stockQtyMilli"].(float64) != 4000 {
		t.Fatalf("listed as %+v", p36)
	}
	id := itoa64(p36["id"])
	w = do(t, engine, "POST", "/api/v1/products/"+id+"/variants", admin, map[string]any{"variants": []map[string]any{{"size": "38", "colour": "Black", "stockQtyMilli": 1000}}})
	if w.Code != 201 {
		t.Fatalf("add: %d %s", w.Code, w.Body.String())
	}
	if find("38")["variantGroup"] != p36["variantGroup"] {
		t.Fatal("the new size started its own product")
	}
	w = do(t, engine, "PUT", "/api/v1/products/"+id, admin, map[string]any{
		"name": "ignored", "variantName": "Leather shoe", "categoryId": 1, "priceCents": 260000, "costCents": 150000,
		"stockQtyMilli": 4000, "barcode": "88036", "applyToVariants": true,
	})
	if w.Code != 200 {
		t.Fatalf("edit: %d %s", w.Code, w.Body.String())
	}
	csv := do(t, engine, "GET", "/api/v1/products/export", admin, nil).Body.String()
	for _, want := range []string{
		`"Leather shoe (Black, size 36)",`, "2600.00,1500.00,6,true,true,Leather shoe,37,Black", "2600.00,1500.00,1,true,true,Leather shoe,38,Black",
	} {
		if !strings.Contains(csv, want) {
			t.Errorf("export lacks %q\n%s", want, csv)
		}
	}
	// The exported file goes back in unchanged.
	imp := func(text string) (int, string) {
		b, ctype := a5CSVFile(t, text)
		r := a5DoRaw(t, engine, "POST", "/api/v1/products/import", admin, ctype, b.Bytes())
		return r.Code, r.Body.String()
	}
	if code, msg := imp(csv); code != 200 {
		t.Fatalf("round trip: %d %s", code, msg)
	}
	if again := do(t, engine, "GET", "/api/v1/products/export", admin, nil).Body.String(); again != csv {
		t.Fatalf("the round trip changed the catalogue\n%s\n%s", csv, again)
	}
	// New sizes from a file join the product with that name.
	head := "sku,barcode,name,category,price,cost,stock,track_stock,active,product_group,size,colour\n"
	if code, msg := imp(head + "LS-39,,,T-Shirts,2600,1500,3,true,true,leather shoe,39,Black\n"); code != 200 {
		t.Fatalf("import a size: %d %s", code, msg)
	}
	l := do(t, engine, "GET", "/api/v1/products?search=LS-39", admin, nil)
	got := decode(t, l)["data"].([]any)[0].(map[string]any)
	if got["variantGroup"] != p36["variantGroup"] || !strings.HasSuffix(got["name"].(string), "(Black, size 39)") {
		t.Fatalf("imported size %+v", got)
	}
	if code, _ := imp(head + "LS-39B,,,T-Shirts,2600,1500,3,true,true,Leather shoe,39,black\n"); code != 400 {
		t.Fatalf("the same size twice from a file: %d", code)
	}
}
