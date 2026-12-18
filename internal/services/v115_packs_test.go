package services

import (
	"context"
	"strings"
	"testing"

	"posapp/internal/models"
)

// v1.15 packs and pieces.

func packFixture(t *testing.T) (*moneyFixture, *ProductUnit) {
	t.Helper()
	f := newMoneyTill(t)
	u, err := f.s.CreateProductUnit(f.prodID, ProductUnitInput{Name: "Pack of 6", FactorMilli: 6000, Barcode: "6001", PriceCents: 330000}, f.principal())
	if err != nil {
		t.Fatalf("create pack: %v", err)
	}
	return f, u
}

func TestPackSaleMovesBaseStockAndChargesPackPrice(t *testing.T) {
	f, u := packFixture(t)
	o, err := f.s.Checkout(context.Background(), f.principal(), models.CheckoutRequest{
		Items: []models.CheckoutItem{
			{ProductID: f.prodID, UnitID: u.ID, QtyMilli: 1000},
			{ProductID: f.prodID, QtyMilli: 3000},
			{ProductID: f.prodID, UnitID: u.ID, QtyMilli: 1000}, // merges into 2 packs
		},
		PaymentMethod: models.MethodCash, ClientUUID: "pack-1",
	})
	if err != nil {
		t.Fatalf("checkout: %v", err)
	}
	if o.SubtotalCents != 2*330000+3*60000 {
		t.Fatalf("subtotal %d", o.SubtotalCents)
	}
	full, _ := f.s.GetOrder(o.ID)
	if len(full.Items) != 2 {
		t.Fatalf("want a pack line and a piece line, got %d", len(full.Items))
	}
	var pack models.OrderItem
	for _, it := range full.Items {
		if it.UnitName != "" {
			pack = it
		}
	}
	if pack.QtyMilli != 12000 || pack.UnitQtyMilli != 2000 || pack.UnitFactorMilli != 6000 || pack.LineTotalCents != 660000 || pack.UnitName != "Pack of 6" {
		t.Fatalf("pack line %+v", pack)
	}
	if pack.UnitPriceCents != 55000 {
		t.Fatalf("per-piece price on the pack line %d", pack.UnitPriceCents)
	}
	var stock int64
	f.s.db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID).Scan(&stock)
	if stock != 50000-12000-3000 {
		t.Fatalf("stock %d", stock)
	}

	// Returning 6 pieces of the pack line gives back half of what was paid
	// for it and puts 6 pieces on the shelf.
	ret, err := f.s.CreateReturn(models.CreateReturnRequest{OrderID: o.ID, Method: models.RefundCash, Reason: "one pack spoilt",
		Lines: []models.CreateReturnLine{{OrderItemID: pack.ID, QtyMilli: 6000}}}, f.principal())
	if err != nil {
		t.Fatalf("return: %v", err)
	}
	if ret.TotalCents != pack.PaidCents/2 {
		t.Fatalf("refund %d, paid %d", ret.TotalCents, pack.PaidCents)
	}
	f.s.db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID).Scan(&stock)
	if stock != 50000-12000-3000+6000 {
		t.Fatalf("stock after return %d", stock)
	}
}

func TestPackLineRules(t *testing.T) {
	f, u := packFixture(t)
	try := func(it models.CheckoutItem) error {
		_, err := f.s.Checkout(context.Background(), f.principal(), models.CheckoutRequest{
			Items: []models.CheckoutItem{it}, PaymentMethod: models.MethodCash,
		})
		return err
	}
	if err := try(models.CheckoutItem{ProductID: f.prodID, UnitID: u.ID, QtyMilli: 500}); err == nil || !strings.Contains(err.Error(), "whole packs") {
		t.Fatalf("half a pack: %v", err)
	}
	if err := try(models.CheckoutItem{ProductID: f.prodID, UnitID: u.ID, QtyMilli: 1000, UnitPriceCents: 1}); err == nil {
		t.Fatal("a pack price was changed at the till")
	}
	var other int64
	f.s.db.Exec(`INSERT INTO products (sku, name, category_id, price_cents, stock_qty_milli) SELECT 'SKU-M2', 'M2', id, 100, 9000 FROM categories LIMIT 1`)
	f.s.db.QueryRow(`SELECT id FROM products WHERE sku='SKU-M2'`).Scan(&other)
	if err := try(models.CheckoutItem{ProductID: other, UnitID: u.ID, QtyMilli: 1000}); err == nil {
		t.Fatal("sold another product's pack")
	}
	off := false
	if _, err := f.s.UpdateProductUnit(u.ID, ProductUnitInput{Name: u.Name, FactorMilli: u.FactorMilli, PriceCents: u.PriceCents, Active: &off}, f.principal()); err != nil {
		t.Fatalf("switch off: %v", err)
	}
	if err := try(models.CheckoutItem{ProductID: f.prodID, UnitID: u.ID, QtyMilli: 1000}); err == nil {
		t.Fatal("sold a pack that was switched off")
	}
}

func TestPackSetupChecks(t *testing.T) {
	f, u := packFixture(t)
	p := f.principal()
	if _, err := f.s.CreateProductUnit(f.prodID, ProductUnitInput{Name: "Single", FactorMilli: 1000, PriceCents: 100}, p); err == nil {
		t.Fatal("a pack of one was accepted")
	}
	if _, err := f.s.CreateProductUnit(f.prodID, ProductUnitInput{Name: "Half dozen and a bit", FactorMilli: 6500, PriceCents: 100}, p); err == nil {
		t.Fatal("a pack of 6.5 whole-unit items was accepted")
	}
	if _, err := f.s.CreateProductUnit(f.prodID, ProductUnitInput{Name: "Crate", FactorMilli: 24000, Barcode: u.Barcode, PriceCents: 100}, p); err == nil {
		t.Fatal("a barcode was used twice")
	}
	crate, err := f.s.CreateProductUnit(f.prodID, ProductUnitInput{Name: "Crate", FactorMilli: 24000, Barcode: "24001"}, p)
	if err != nil {
		t.Fatalf("buy-only crate: %v", err)
	}
	_, err = f.s.Checkout(context.Background(), p, models.CheckoutRequest{
		Items: []models.CheckoutItem{{ProductID: f.prodID, UnitID: crate.ID, QtyMilli: 1000}}, PaymentMethod: models.MethodCash,
	})
	if err == nil {
		t.Fatal("sold a pack with no sale price")
	}
	all, _ := f.s.ListProductUnits(0)
	if len(all) != 2 {
		t.Fatalf("till list %d", len(all))
	}
	if err := f.s.DeleteProductUnit(crate.ID, p); err != nil {
		t.Fatalf("delete: %v", err)
	}
	mine, _ := f.s.ListProductUnits(f.prodID)
	if len(mine) != 1 || mine[0].ID != u.ID {
		t.Fatalf("after delete %+v", mine)
	}
}

func TestPackSizesFollowProductSync(t *testing.T) {
	f, u := packFixture(t)
	sent := f.s.unitsForSync(f.prodID)
	if len(sent) != 1 || sent[0].Name != u.Name || sent[0].FactorMilli != 6000 {
		t.Fatalf("sent %+v", sent)
	}
	f.s.applySyncedUnits(f.prodID, []syncedUnit{
		{Name: "Crate", FactorMilli: 24000, Barcode: "24001", PriceCents: 1200000, Active: true},
		{Name: "", FactorMilli: 24000},  // dropped: no name
		{Name: "Bad", FactorMilli: 500}, // dropped: less than one unit
	})
	got, _ := f.s.ListProductUnits(f.prodID)
	if len(got) != 1 || got[0].Name != "Crate" || got[0].PriceCents != 1200000 {
		t.Fatalf("after sync %+v", got)
	}
}

func TestBuyingByThePackReceivesBaseUnits(t *testing.T) {
	f, u := packFixture(t)
	p := f.principal()
	sup, err := f.s.CreateSupplier("Bottlers", "", "", "", "", p)
	if err != nil {
		t.Fatalf("supplier: %v", err)
	}
	// 3 packs of 6 at 2,000.00 a pack.
	po, err := f.s.CreatePO(sup.ID, []POItemInput{{ProductID: f.prodID, UnitID: u.ID, QtyMilli: 3000, CostCents: 200000}}, "", p)
	if err != nil {
		t.Fatalf("po: %v", err)
	}
	it := po.Items[0]
	if it.QtyMilli != 18000 || it.LineTotalCents != 600000 || it.UnitName != "Pack of 6" || it.UnitFactorMilli != 6000 {
		t.Fatalf("po line %+v", it)
	}
	if it.CostCents != 33333 {
		t.Fatalf("per-piece cost %d", it.CostCents)
	}
	if _, err := f.s.CreatePO(sup.ID, []POItemInput{{ProductID: f.prodID, UnitID: u.ID, QtyMilli: 1500, CostCents: 1}}, "", p); err == nil {
		t.Fatal("half a pack on a purchase order")
	}
	if _, err := f.s.ReceivePO(po.ID, p); err != nil {
		t.Fatalf("receive: %v", err)
	}
	var stock int64
	f.s.db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID).Scan(&stock)
	if stock != 50000+18000 {
		t.Fatalf("stock %d", stock)
	}
}
