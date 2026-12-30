package services

import "testing"

// TestEveryListedOrderKeepsItsLines — v1.19: with two or more purchase orders
// the list showed the newer ones with no lines.
func TestEveryListedOrderKeepsItsLines(t *testing.T) {
	f, _ := packFixture(t)
	p := f.principal()
	sup, err := f.s.CreateSupplier("Bottlers", "", "", "", "", p)
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 7; i++ {
		if _, err := f.s.CreatePO(sup.ID, []POItemInput{{ProductID: f.prodID, QtyMilli: int64(i) * 1000, CostCents: 100}}, "", p); err != nil {
			t.Fatal(err)
		}
	}
	list, err := f.s.ListPOs()
	if err != nil || len(list) != 7 {
		t.Fatalf("%d orders, %v", len(list), err)
	}
	for i, o := range list {
		if len(o.Items) != 1 || o.Items[0].QtyMilli != int64(7-i)*1000 {
			t.Errorf("order %d: %+v", o.ID, o.Items)
		}
	}
}
