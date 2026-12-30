package services

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"posapp/internal/models"
)

// v1.19 sizes and colours.

func variantFixture(t *testing.T) (*moneyFixture, []int64, int64) {
	t.Helper()
	f := newMoneyTill(t)
	var cat int64
	f.s.db.QueryRow(`SELECT id FROM categories LIMIT 1`).Scan(&cat)
	big := int64(130000)
	res, err := f.s.CreateVariantProduct(VariantBase{
		Name: "  Polo   shirt ", CategoryID: cat, PriceCents: 120000, CostCents: 70000, WholesalePriceCents: 100000,
		TrackStock: true, Unit: "pc", EtimsTaxType: "B", EtimsClsCd: "53101502",
	}, []VariantInput{
		{Size: "M", Colour: "Red", StockQtyMilli: 5000, Barcode: "700001"},
		{Size: "L", Colour: "Red", StockQtyMilli: 3000, Barcode: "700002"},
		{Size: "XXL", Colour: "Black", StockQtyMilli: 2000, PriceCents: &big},
	}, f.principal())
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if len(res.IDs) != 3 || res.Group == "" {
		t.Fatalf("result %+v", res)
	}
	return f, res.IDs, cat
}

func variantStock(f *moneyFixture, id int64) (n int64) {
	f.s.db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, id).Scan(&n)
	return
}

func variantFullName(f *moneyFixture, id int64) (n string) {
	f.s.db.QueryRow(`SELECT name FROM products WHERE id = ?`, id).Scan(&n)
	return
}

func TestVariantNames(t *testing.T) {
	for _, c := range []struct{ size, colour, want string }{
		{"L", "Red", "Shoe (Red, L)"}, {"42", "Black", "Shoe (Black, size 42)"}, {"42", "", "Shoe (size 42)"}, {"", "Blue", "Shoe (Blue)"}, {"", "", "Shoe"},
	} {
		if got := VariantFullName("Shoe", c.size, c.colour); got != c.want {
			t.Errorf("%q, want %q", got, c.want)
		}
	}
}

func TestVariantsAreSoldAndCountedOneByOne(t *testing.T) {
	f, ids, _ := variantFixture(t)
	o, err := f.s.Checkout(context.Background(), f.principal(), models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: ids[1], QtyMilli: 2000}, {ProductID: ids[2], QtyMilli: 1000}},
		PaymentMethod: models.MethodCash, ClientUUID: "variant-1",
	})
	if err != nil {
		t.Fatalf("checkout: %v", err)
	}
	full, _ := f.s.GetOrder(o.ID)
	if len(full.Items) != 2 || full.Items[0].Name != "Polo shirt (Red, L)" || full.Items[1].Name != "Polo shirt (Black, XXL)" {
		t.Fatalf("receipt lines %+v", full.Items)
	}
	if o.SubtotalCents != 2*120000+130000 {
		t.Fatalf("subtotal %d", o.SubtotalCents)
	}
	if a, b, c := variantStock(f, ids[0]), variantStock(f, ids[1]), variantStock(f, ids[2]); a != 5000 || b != 1000 || c != 1000 {
		t.Fatalf("stock %d %d %d: only the sold sizes may move", a, b, c)
	}
	if _, err := f.s.Checkout(context.Background(), f.principal(), models.CheckoutRequest{
		Items: []models.CheckoutItem{{ProductID: ids[1], QtyMilli: 2000}}, PaymentMethod: models.MethodCash,
	}); err == nil {
		t.Fatal("sold two of a size with one left while other sizes had stock")
	}

	// KRA: each size/colour is its own item, with the product's class.
	body, err := f.s.etimsSaleBody(o.ID)
	if err != nil {
		t.Fatal(err)
	}
	lines := body["lines"].([]map[string]any)
	if lines[0]["itemKey"] == lines[1]["itemKey"] {
		t.Fatalf("two sizes share one KRA item: %v", lines[0]["itemKey"])
	}
	for _, l := range lines {
		if l["clsCd"] != "53101502" || l["taxTy"] != "B" || !strings.HasPrefix(l["name"].(string), "Polo shirt (") {
			t.Fatalf("KRA line %+v", l)
		}
	}

	// The stock history of each one starts at the count typed for it.
	moves, _ := f.s.ListProductMovements(ids[1], 10)
	if len(moves) != 2 || moves[1].Kind != models.MoveOpening || moves[1].DeltaMilli != 3000 || moves[0].BalanceAfterMilli != 1000 {
		t.Fatalf("history %+v", moves)
	}
}

func TestVariantChecks(t *testing.T) {
	f, ids, _ := variantFixture(t)
	p := f.principal()
	for name, in := range map[string][]VariantInput{
		"nothing":            {},
		"no size, no colour": {{}},
		"already there":      {{Size: "m", Colour: "RED"}},
		"twice":              {{Size: "S", Colour: "Red"}, {Size: "s", Colour: "red "}},
		"used barcode":       {{Size: "S", Colour: "Red", Barcode: "700001"}},
		"half a shirt":       {{Size: "S", Colour: "Red", StockQtyMilli: 500}},
		"negative stock":     {{Size: "S", Colour: "Red", StockQtyMilli: -1000}},
		"long size":          {{Size: strings.Repeat("x", 21)}},
	} {
		if _, err := f.s.AddVariants(ids[0], "", "", in, p); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	var n int
	f.s.db.QueryRow(`SELECT COUNT(*) FROM products WHERE variant_group <> ''`).Scan(&n)
	if n != 3 {
		t.Fatalf("a refused add left rows behind: %d", n)
	}
	// A size taken off sale is brought back, not made twice.
	f.s.db.Exec(`UPDATE products SET is_active = 0 WHERE id = ?`, ids[0])
	if _, err := f.s.AddVariants(ids[1], "", "", []VariantInput{{Size: "M", Colour: "Red"}}, p); err == nil || !strings.Contains(err.Error(), "restore") {
		t.Fatalf("archived size: %v", err)
	}
}

func TestOrdinaryProductBecomesFirstVariant(t *testing.T) {
	f := newMoneyTill(t)
	p := f.principal()
	var name, sku string
	f.s.db.QueryRow(`SELECT name, sku FROM products WHERE id = ?`, f.prodID).Scan(&name, &sku)
	before := variantStock(f, f.prodID)
	if _, err := f.s.AddVariants(f.prodID, "", "", []VariantInput{{Size: "42"}}, p); err == nil {
		t.Fatal("the stock already on the shelf has no size, yet it was accepted")
	}
	res, err := f.s.AddVariants(f.prodID, "41", "", []VariantInput{{Size: "42", StockQtyMilli: 4000}}, p)
	if err != nil {
		t.Fatal(err)
	}
	var name2, sku2, group string
	f.s.db.QueryRow(`SELECT name, sku, variant_group FROM products WHERE id = ?`, f.prodID).Scan(&name2, &sku2, &group)
	if name2 != name+" (size 41)" || sku2 != sku || group != res.Group || variantStock(f, f.prodID) != before {
		t.Fatalf("converted: %q %q %q stock %d", name2, sku2, group, variantStock(f, f.prodID))
	}
	if variantStock(f, res.IDs[0]) != 4000 || variantFullName(f, res.IDs[0]) != name+" (size 42)" {
		t.Fatal("new size wrong")
	}
}

func TestVariantEditRenamesAllAndCopiesPrice(t *testing.T) {
	f, ids, _ := variantFixture(t)
	str := func(s string) *string { return &s }
	if _, err := f.s.PrepareVariantEdit(ids[0], nil, str("L"), nil); err == nil {
		t.Fatal("two rows became Red, L")
	}
	// An edit that knows nothing of sizes keeps the name whole.
	e, err := f.s.PrepareVariantEdit(ids[0], nil, nil, nil)
	if err != nil || e.FullName != "Polo shirt (Red, M)" {
		t.Fatalf("plain edit %+v %v", e, err)
	}
	if e, err := f.s.PrepareVariantEdit(f.prodID, str("x"), nil, nil); e != nil || err != nil {
		t.Fatalf("an ordinary product was treated as a size: %+v %v", e, err)
	}
	e, err = f.s.PrepareVariantEdit(ids[0], str("Golf shirt"), str("S"), nil)
	if err != nil {
		t.Fatal(err)
	}
	f.s.db.Exec(`UPDATE products SET name = ?, price_cents = 150000 WHERE id = ?`, e.FullName, ids[0])
	if err := f.s.SaveVariantEdit(e, false); err != nil {
		t.Fatal(err)
	}
	if a, b := variantFullName(f, ids[0]), variantFullName(f, ids[2]); a != "Golf shirt (Red, S)" || b != "Golf shirt (Black, XXL)" {
		t.Fatalf("names %q %q", a, b)
	}
	var price int64
	f.s.db.QueryRow(`SELECT price_cents FROM products WHERE id = ?`, ids[1]).Scan(&price)
	if price != 120000 {
		t.Fatalf("price of another size changed without being asked: %d", price)
	}
	e, _ = f.s.PrepareVariantEdit(ids[0], nil, nil, nil)
	if err := f.s.SaveVariantEdit(e, true); err != nil {
		t.Fatal(err)
	}
	f.s.db.QueryRow(`SELECT price_cents FROM products WHERE id = ?`, ids[2]).Scan(&price)
	if price != 150000 || variantStock(f, ids[2]) != 2000 {
		t.Fatalf("apply to all: price %d stock %d", price, variantStock(f, ids[2]))
	}
}

// Every size and colour reaches the other till with its own stock, grouped
// the same way; a till on an older version still names it in full; and an
// edit coming back from that older till doesn't break the group.
func TestVariantsTravelBetweenTills(t *testing.T) {
	a, ids, _ := variantFixture(t)
	b := newMoneyTill(t)
	rows, err := a.s.db.Query(`SELECT payload FROM sync_outbox WHERE entity = 'product' ORDER BY seq`)
	if err != nil {
		t.Fatal(err)
	}
	var events []string
	for rows.Next() {
		var p string
		rows.Scan(&p)
		if strings.Contains(p, "Polo shirt (") {
			events = append(events, p)
		}
	}
	rows.Close()
	if len(events) != 3 {
		t.Fatalf("%d product events for 3 sizes", len(events))
	}
	for i := 0; i < 2; i++ { // delivered twice: still 3 rows
		for _, e := range events {
			if err := b.s.applyEvent("product", "upsert", json.RawMessage(e)); err != nil {
				t.Fatal(err)
			}
		}
	}
	var sku, groupA string
	a.s.db.QueryRow(`SELECT sku, variant_group FROM products WHERE id = ?`, ids[1]).Scan(&sku, &groupA)
	check := func(want string) {
		t.Helper()
		var n int
		var name, group, vname, size, colour string
		var stock int64
		b.s.db.QueryRow(`SELECT COUNT(*) FROM products WHERE variant_group = ?`, groupA).Scan(&n)
		b.s.db.QueryRow(`SELECT name, variant_group, variant_name, variant_size, variant_colour, stock_qty_milli FROM products WHERE sku = ?`, sku).
			Scan(&name, &group, &vname, &size, &colour, &stock)
		if n != 3 || name != "Polo shirt (Red, L)" || group != groupA || vname != "Polo shirt" || size != "L" || colour != "Red" || stock != 3000 {
			t.Fatalf("%s: rows %d, %q %q %q %q %q stock %d", want, n, name, group, vname, size, colour, stock)
		}
	}
	check("after sync")

	var old map[string]any
	json.Unmarshal([]byte(events[1]), &old)
	for _, k := range []string{"variantGroup", "variantName", "variantSize", "variantColour"} {
		if _, ok := old[k]; !ok {
			t.Fatalf("event lacks %s", k)
		}
		delete(old, k)
	}
	old["updatedAt"] = b.s.syncStamp()
	old["priceCents"] = 125000
	raw, _ := json.Marshal(old)
	if err := b.s.applyEvent("product", "upsert", raw); err != nil {
		t.Fatal(err)
	}
	check("after an older till's edit")
}
