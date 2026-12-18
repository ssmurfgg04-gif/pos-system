package services

// etims_purchases.go — v1.15.0 eTIMS supplier invoices, customs imports
// and KRA notices.
//
// KRA lists every eTIMS invoice a supplier issued to this shop's PIN, the
// customs import lines declared for it, and notices it sends the taxpayer.
// The till reads those lists through the cloud `etims` function (it never
// talks to KRA), keeps a copy, and remembers how far it has read (KRA's
// lastReqDt) in etims_cursors. The owner then accepts or rejects each
// supplier invoice (so its input VAT counts) and each import line. Every
// line has to be matched to one of the shop's products first, because KRA
// wants the shop's own item code on the purchase.
//
// Accepting a supplier invoice does NOT receive stock: goods still come in
// through a purchase order (or a stock adjustment), as before.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"

	"posapp/internal/auth"
)

// ---- cursors -------------------------------------------------------------

func (s *Service) etimsCursor(kind string) string {
	var v string
	_ = s.db.QueryRow(s.db.Rebind(`SELECT last_req_dt FROM etims_cursors WHERE kind = ?`), kind).Scan(&v)
	return v
}

func (s *Service) setEtimsCursor(kind, v string) {
	if len(v) != 14 {
		return
	}
	res, err := s.db.Exec(s.db.Rebind(`UPDATE etims_cursors SET last_req_dt = ? WHERE kind = ?`), v, kind)
	if err == nil {
		if n, _ := res.RowsAffected(); n > 0 {
			return
		}
	}
	_, _ = s.db.Exec(s.db.Rebind(`INSERT INTO etims_cursors (kind, last_req_dt) VALUES (?, ?)`), kind, v)
}

// etimsList reads one of KRA's lists from where this till last stopped.
func (s *Service) etimsList(action, cursor string) ([]map[string]any, func(), error) {
	if !s.EtimsEnabled() {
		return nil, nil, errors.New("connect eTIMS first (Settings → eTIMS)")
	}
	out, st, err := etimsCall(s, action, map[string]any{"lastReqDt": s.etimsCursor(cursor)})
	if err := errOf(out, st, err); err != nil {
		return nil, nil, err
	}
	raw, _ := out["list"].([]any)
	list := make([]map[string]any, 0, len(raw))
	for _, r := range raw {
		if m, ok := r.(map[string]any); ok {
			list = append(list, m)
		}
	}
	asOf, _ := out["asOf"].(string)
	more, _ := out["more"].(bool)
	advance := func() {
		if !more { // a cut-off list is read again from the same point next time
			s.setEtimsCursor(cursor, asOf)
		}
	}
	return list, advance, nil
}

func str(m map[string]any, k string) string {
	switch v := m[k].(type) {
	case string:
		return strings.TrimSpace(v)
	case float64:
		if v == math.Trunc(v) {
			return fmt.Sprintf("%.0f", v)
		}
		return fmt.Sprint(v)
	case nil:
		return ""
	default:
		return fmt.Sprint(v)
	}
}

func num(m map[string]any, k string) float64 {
	switch v := m[k].(type) {
	case float64:
		return v
	case string:
		var f float64
		_, _ = fmt.Sscan(strings.TrimSpace(v), &f)
		return f
	}
	return 0
}

func kesToCents(v float64) int64 { return int64(math.Round(v * 100)) }

// ---- supplier invoices -----------------------------------------------------

type SupplierInvoiceLine struct {
	Seq        int     `json:"seq"`
	ItemCode   string  `json:"itemCode"`
	Name       string  `json:"name"`
	Barcode    string  `json:"barcode"`
	Qty        float64 `json:"qty"`
	Unit       string  `json:"unit"`
	PriceCents int64   `json:"priceCents"`
	TotalCents int64   `json:"totalCents"`
	TaxCents   int64   `json:"taxCents"`
	TaxType    string  `json:"taxType"`
	ProductID  int64   `json:"productId"` // matched product, 0 = not matched yet
}

type SupplierInvoice struct {
	ID           int64                 `json:"id"`
	SupplierTin  string                `json:"supplierTin"`
	SupplierBhf  string                `json:"supplierBranch"`
	SupplierNo   int64                 `json:"supplierInvoiceNo"`
	SupplierName string                `json:"supplierName"`
	SalesDate    string                `json:"salesDate"`
	TotalCents   int64                 `json:"totalCents"`
	TaxCents     int64                 `json:"taxCents"`
	Status       string                `json:"status"` // new | accepted | rejected
	PurchaseNo   int64                 `json:"purchaseNo"`
	Error        string                `json:"error"`
	DecidedBy    string                `json:"decidedBy"`
	DecidedAt    string                `json:"decidedAt"`
	Lines        []SupplierInvoiceLine `json:"lines"`
}

type EtimsRefreshResult struct {
	New   int `json:"new"`
	Total int `json:"total"`
}

// EtimsRefreshSupplierInvoices pulls new supplier invoices from KRA.
func (s *Service) EtimsRefreshSupplierInvoices() (EtimsRefreshResult, error) {
	list, advance, err := s.etimsList("purchases", "purchases")
	if err != nil {
		return EtimsRefreshResult{}, err
	}
	res := EtimsRefreshResult{Total: len(list)}
	now := nowStamp()
	for _, inv := range list {
		tin, bhf := str(inv, "spplrTin"), str(inv, "spplrBhfId")
		no := int64(num(inv, "spplrInvcNo"))
		if tin == "" || no <= 0 {
			continue
		}
		raw, _ := json.Marshal(inv)
		r, err := s.db.Exec(s.db.Rebind(`INSERT INTO etims_supplier_invoices
			(spplr_tin, spplr_bhf_id, spplr_invc_no, spplr_nm, sales_dt, tot_amt_cents, tot_tax_cents, raw, fetched_at)
			SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM etims_supplier_invoices
			WHERE spplr_tin = ? AND spplr_bhf_id = ? AND spplr_invc_no = ?)`),
			tin, bhf, no, str(inv, "spplrNm"), str(inv, "salesDt"), kesToCents(num(inv, "totAmt")),
			kesToCents(num(inv, "totTaxAmt")), string(raw), now, tin, bhf, no)
		if err != nil {
			return res, err
		}
		if n, _ := r.RowsAffected(); n > 0 {
			res.New++
		}
	}
	advance()
	return res, nil
}

func (s *Service) supplierLines(raw string, mapped map[string]int64) []SupplierInvoiceLine {
	var inv map[string]any
	_ = json.Unmarshal([]byte(raw), &inv)
	items, _ := inv["itemList"].([]any)
	out := make([]SupplierInvoiceLine, 0, len(items))
	for i, it := range items {
		m, ok := it.(map[string]any)
		if !ok {
			continue
		}
		seq := int(num(m, "itemSeq"))
		if seq <= 0 {
			seq = i + 1
		}
		l := SupplierInvoiceLine{
			Seq: seq, ItemCode: str(m, "itemCd"), Name: str(m, "itemNm"), Barcode: str(m, "bcd"),
			Qty: num(m, "qty"), Unit: str(m, "qtyUnitCd"), PriceCents: kesToCents(num(m, "prc")),
			TotalCents: kesToCents(num(m, "totAmt")), TaxCents: kesToCents(num(m, "taxAmt")), TaxType: str(m, "taxTyCd"),
		}
		if id, ok := mapped[fmt.Sprint(seq)]; ok {
			l.ProductID = id
		} else {
			l.ProductID = s.guessProduct(l.Barcode, l.Name)
		}
		out = append(out, l)
	}
	return out
}

// guessProduct matches a supplier line to a product by barcode, then by
// exact name. 0 when nothing fits (the owner picks).
func (s *Service) guessProduct(barcode, name string) int64 {
	var id int64
	if barcode = strings.TrimSpace(barcode); barcode != "" {
		if s.db.QueryRow(s.db.Rebind(`SELECT id FROM products WHERE barcode = ? AND is_active = 1 ORDER BY id LIMIT 1`), barcode).Scan(&id) == nil {
			return id
		}
	}
	if name = strings.TrimSpace(name); name != "" {
		if s.db.QueryRow(s.db.Rebind(`SELECT id FROM products WHERE LOWER(name) = LOWER(?) AND is_active = 1 ORDER BY id LIMIT 1`), name).Scan(&id) == nil {
			return id
		}
	}
	return 0
}

// ListSupplierInvoices: newest first; status "" means all, "open" means new.
func (s *Service) ListSupplierInvoices(status string) ([]SupplierInvoice, error) {
	q := `SELECT id, spplr_tin, spplr_bhf_id, spplr_invc_no, spplr_nm, sales_dt, tot_amt_cents, tot_tax_cents,
		raw, status, line_map, pchs_no, error, decided_by, decided_at FROM etims_supplier_invoices`
	args := []any{}
	switch status {
	case "open":
		q += ` WHERE status = 'new'`
	case "accepted", "rejected":
		q += ` WHERE status = ?`
		args = append(args, status)
	}
	q += ` ORDER BY sales_dt DESC, id DESC LIMIT 300`
	rows, err := s.db.Query(s.db.Rebind(q), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SupplierInvoice{}
	for rows.Next() {
		var v SupplierInvoice
		var raw, lineMap string
		if err := rows.Scan(&v.ID, &v.SupplierTin, &v.SupplierBhf, &v.SupplierNo, &v.SupplierName, &v.SalesDate,
			&v.TotalCents, &v.TaxCents, &raw, &v.Status, &lineMap, &v.PurchaseNo, &v.Error, &v.DecidedBy, &v.DecidedAt); err != nil {
			return nil, err
		}
		mapped := map[string]int64{}
		_ = json.Unmarshal([]byte(lineMap), &mapped)
		v.Lines = s.supplierLines(raw, mapped)
		out = append(out, v)
	}
	return out, rows.Err()
}

// productEtimsLine is the cloud's view of one of our products (for /saveItem).
func (s *Service) productEtimsLine(productID int64) (map[string]any, error) {
	var name, sku string
	var price int64
	err := s.db.QueryRow(s.db.Rebind(`SELECT name, COALESCE(sku,''), price_cents FROM products WHERE id = ?`), productID).
		Scan(&name, &sku, &price)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, fmt.Errorf("product %d not found", productID)
	}
	if err != nil {
		return nil, err
	}
	return s.etimsLine(productID, name, sku, "", 1000, price, price), nil
}

// DecideSupplierInvoice accepts or rejects one supplier invoice with KRA.
// lineProducts maps the supplier's line number to one of our products;
// lines left out keep their automatic match.
func (s *Service) DecideSupplierInvoice(id int64, decision string, lineProducts map[int]int64, p *auth.Principal) (*SupplierInvoice, error) {
	if decision != "accept" && decision != "reject" {
		return nil, errors.New("choose accept or reject")
	}
	var raw, lineMap, status, tin, bhf string
	var no int64
	err := s.db.QueryRow(s.db.Rebind(`SELECT raw, line_map, status, spplr_tin, spplr_bhf_id, spplr_invc_no
		FROM etims_supplier_invoices WHERE id = ?`), id).Scan(&raw, &lineMap, &status, &tin, &bhf, &no)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if status != "new" {
		return nil, fmt.Errorf("this supplier invoice was already %s", status)
	}
	mapped := map[string]int64{}
	_ = json.Unmarshal([]byte(lineMap), &mapped)
	for seq, pid := range lineProducts {
		if pid > 0 {
			mapped[fmt.Sprint(seq)] = pid
		}
	}
	var inv map[string]any
	if err := json.Unmarshal([]byte(raw), &inv); err != nil {
		return nil, errors.New("the saved supplier invoice is unreadable: refresh from KRA")
	}
	lines := s.supplierLines(raw, mapped)
	if len(lines) == 0 {
		return nil, errors.New("KRA sent this supplier invoice with no lines")
	}
	rawItems, _ := inv["itemList"].([]any)
	body := []map[string]any{}
	for i, l := range lines {
		if l.ProductID <= 0 {
			return nil, fmt.Errorf("match line %d (%s) to one of your products first", l.Seq, l.Name)
		}
		mapped[fmt.Sprint(l.Seq)] = l.ProductID
		prod, err := s.productEtimsLine(l.ProductID)
		if err != nil {
			return nil, err
		}
		var sup any
		if i < len(rawItems) {
			sup = rawItems[i]
		}
		body = append(body, map[string]any{"product": prod, "supplier": sup})
	}
	mapJSON, _ := json.Marshal(mapped)
	_, _ = s.db.Exec(s.db.Rebind(`UPDATE etims_supplier_invoices SET line_map = ? WHERE id = ?`), string(mapJSON), id)
	header := map[string]any{}
	for _, k := range []string{"spplrTin", "spplrBhfId", "spplrNm", "spplrInvcNo", "pmtTyCd", "salesDt"} {
		header[k] = inv[k]
	}
	user := "pos"
	if p != nil {
		user = p.Username
	}
	out, st, callErr := etimsCall(s, "purchase_save", map[string]any{
		"clientRef": fmt.Sprintf("P:%s:%s:%d", tin, bhf, no), "decision": decision,
		"purchase": header, "lines": body, "userId": user, "userName": user,
	})
	if err := errOf(out, st, callErr); err != nil {
		_, _ = s.db.Exec(s.db.Rebind(`UPDATE etims_supplier_invoices SET error = ? WHERE id = ?`), err.Error(), id)
		return nil, err
	}
	pchs := int64(num(out, "pchsNo"))
	newStatus := "accepted"
	if decision == "reject" {
		newStatus = "rejected"
	}
	if _, err := s.db.Exec(s.db.Rebind(`UPDATE etims_supplier_invoices SET status = ?, pchs_no = ?, error = '',
		decided_by = ?, decided_at = ? WHERE id = ? AND status = 'new'`), newStatus, pchs, user, nowStamp(), id); err != nil {
		return nil, err
	}
	uid := int64(0)
	if p != nil {
		uid = p.ID
	}
	s.Audit(uid, user, "ETIMS_PURCHASE_"+strings.ToUpper(decision), "etims_supplier_invoice", fmt.Sprint(id),
		fmt.Sprintf("%s invoice %d, KRA purchase %d", tin, no, pchs))
	all, err := s.ListSupplierInvoices("")
	if err != nil {
		return nil, err
	}
	for i := range all {
		if all[i].ID == id {
			return &all[i], nil
		}
	}
	return nil, ErrNotFound
}

// ---- customs imports -------------------------------------------------------

type ImportItem struct {
	ID        int64   `json:"id"`
	TaskCode  string  `json:"taskCode"`
	DeclDate  string  `json:"declarationDate"`
	DeclNo    string  `json:"declarationNo"`
	ItemSeq   int64   `json:"itemSeq"`
	HsCode    string  `json:"hsCode"`
	Name      string  `json:"name"`
	Supplier  string  `json:"supplier"`
	Agent     string  `json:"agent"`
	Origin    string  `json:"origin"`
	Qty       float64 `json:"qty"`
	Unit      string  `json:"unit"`
	Amount    float64 `json:"amount"`
	Currency  string  `json:"currency"`
	Status    string  `json:"status"` // new | accepted | rejected
	ProductID int64   `json:"productId"`
	Error     string  `json:"error"`
	DecidedBy string  `json:"decidedBy"`
	DecidedAt string  `json:"decidedAt"`
	KraStatus string  `json:"kraStatus"`
}

func (s *Service) EtimsRefreshImports() (EtimsRefreshResult, error) {
	list, advance, err := s.etimsList("imports", "imports")
	if err != nil {
		return EtimsRefreshResult{}, err
	}
	res := EtimsRefreshResult{Total: len(list)}
	now := nowStamp()
	for _, it := range list {
		task, seq := str(it, "taskCd"), int64(num(it, "itemSeq"))
		if task == "" || seq <= 0 {
			continue
		}
		raw, _ := json.Marshal(it)
		r, err := s.db.Exec(s.db.Rebind(`INSERT INTO etims_import_items (task_cd, dcl_de, item_seq, hs_cd, item_nm, raw, fetched_at)
			SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM etims_import_items WHERE task_cd = ? AND item_seq = ?)`),
			task, str(it, "dclDe"), seq, str(it, "hsCd"), str(it, "itemNm"), string(raw), now, task, seq)
		if err != nil {
			return res, err
		}
		if n, _ := r.RowsAffected(); n > 0 {
			res.New++
		}
	}
	advance()
	return res, nil
}

func (s *Service) ListImportItems(status string) ([]ImportItem, error) {
	q := `SELECT id, task_cd, dcl_de, item_seq, hs_cd, item_nm, raw, status, product_id, error, decided_by, decided_at
		FROM etims_import_items`
	if status == "open" {
		q += ` WHERE status = 'new'`
	}
	q += ` ORDER BY dcl_de DESC, id DESC LIMIT 300`
	rows, err := s.db.Query(s.db.Rebind(q))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ImportItem{}
	for rows.Next() {
		var v ImportItem
		var raw string
		if err := rows.Scan(&v.ID, &v.TaskCode, &v.DeclDate, &v.ItemSeq, &v.HsCode, &v.Name, &raw, &v.Status,
			&v.ProductID, &v.Error, &v.DecidedBy, &v.DecidedAt); err != nil {
			return nil, err
		}
		var m map[string]any
		_ = json.Unmarshal([]byte(raw), &m)
		v.DeclNo, v.Supplier, v.Agent = str(m, "dclNo"), str(m, "spplrNm"), str(m, "agntNm")
		v.Origin, v.Unit, v.Currency = str(m, "orgnNatCd"), str(m, "qtyUnitCd"), str(m, "invcFcurCd")
		v.Qty, v.Amount, v.KraStatus = num(m, "qty"), num(m, "invcFcurAmt"), str(m, "imptItemsttsCd")
		if v.ProductID == 0 && v.Status == "new" {
			v.ProductID = s.guessProduct("", v.Name)
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// DecideImportItem accepts (matched to productID) or rejects one import line.
func (s *Service) DecideImportItem(id int64, decision string, productID int64, p *auth.Principal) error {
	if decision != "accept" && decision != "reject" {
		return errors.New("choose accept or reject")
	}
	var raw, status string
	err := s.db.QueryRow(s.db.Rebind(`SELECT raw, status FROM etims_import_items WHERE id = ?`), id).Scan(&raw, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if status != "new" {
		return fmt.Errorf("this import line was already %s", status)
	}
	var it map[string]any
	_ = json.Unmarshal([]byte(raw), &it)
	body := map[string]any{"decision": decision, "item": map[string]any{
		"taskCd": str(it, "taskCd"), "dclDe": str(it, "dclDe"), "itemSeq": num(it, "itemSeq"), "hsCd": str(it, "hsCd"),
	}}
	if decision == "accept" {
		if productID <= 0 {
			return errors.New("match the import to one of your products first")
		}
		prod, err := s.productEtimsLine(productID)
		if err != nil {
			return err
		}
		body["product"] = prod
	}
	user := "pos"
	uid := int64(0)
	if p != nil {
		user, uid = p.Username, p.ID
	}
	body["userId"], body["userName"] = user, user
	out, st, callErr := etimsCall(s, "import_update", body)
	if err := errOf(out, st, callErr); err != nil {
		_, _ = s.db.Exec(s.db.Rebind(`UPDATE etims_import_items SET error = ? WHERE id = ?`), err.Error(), id)
		return err
	}
	newStatus := map[string]string{"accept": "accepted", "reject": "rejected"}[decision]
	if _, err := s.db.Exec(s.db.Rebind(`UPDATE etims_import_items SET status = ?, product_id = ?, error = '',
		decided_by = ?, decided_at = ? WHERE id = ? AND status = 'new'`), newStatus, productID, user, nowStamp(), id); err != nil {
		return err
	}
	s.Audit(uid, user, "ETIMS_IMPORT_"+strings.ToUpper(decision), "etims_import_item", fmt.Sprint(id), str(it, "taskCd"))
	return nil
}

// ---- KRA notices -----------------------------------------------------------

type EtimsNotice struct {
	ID     int64  `json:"id"`
	No     int64  `json:"noticeNo"`
	Title  string `json:"title"`
	Body   string `json:"body"`
	URL    string `json:"url"`
	RegDt  string `json:"date"`
	ReadAt string `json:"readAt"`
}

func (s *Service) EtimsRefreshNotices() (EtimsRefreshResult, error) {
	list, advance, err := s.etimsList("notices", "notices")
	if err != nil {
		return EtimsRefreshResult{}, err
	}
	res := EtimsRefreshResult{Total: len(list)}
	now := nowStamp()
	for _, n := range list {
		no := int64(num(n, "noticeNo"))
		if no <= 0 {
			continue
		}
		url := str(n, "dtlUrl")
		if !strings.HasPrefix(url, "https://") { // only links KRA serves over https are shown as links
			url = ""
		}
		r, err := s.db.Exec(s.db.Rebind(`INSERT INTO etims_notices (notice_no, title, body, url, reg_dt, fetched_at)
			SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM etims_notices WHERE notice_no = ?)`),
			no, str(n, "title"), str(n, "cont"), url, str(n, "regDt"), now, no)
		if err != nil {
			return res, err
		}
		if k, _ := r.RowsAffected(); k > 0 {
			res.New++
		}
	}
	advance()
	return res, nil
}

func (s *Service) ListEtimsNotices() ([]EtimsNotice, error) {
	rows, err := s.db.Query(`SELECT id, notice_no, title, body, url, reg_dt, read_at FROM etims_notices ORDER BY reg_dt DESC, id DESC LIMIT 200`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []EtimsNotice{}
	for rows.Next() {
		var n EtimsNotice
		if err := rows.Scan(&n.ID, &n.No, &n.Title, &n.Body, &n.URL, &n.RegDt, &n.ReadAt); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

func (s *Service) MarkEtimsNoticeRead(id int64) error {
	_, err := s.db.Exec(s.db.Rebind(`UPDATE etims_notices SET read_at = ? WHERE id = ? AND read_at = ''`), nowStamp(), id)
	return err
}

// UnreadEtimsNotices counts notices nobody has opened yet (for the readiness card).
func (s *Service) UnreadEtimsNotices() int {
	var n int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM etims_notices WHERE read_at = ''`).Scan(&n)
	return n
}
