package mpesa

// M-Pesa statement import (v40). Safaricom business statements come from
// the M-Pesa org portal as CSV or Excel (.xlsx) and as PDF. CSV/XLSX are
// parsed here with column detection; PDF is NOT supported (usually
// password-protected and compressed — no reliable pure-Go text extraction),
// the owner is told to download CSV/Excel instead.

import (
	"archive/zip"
	"bytes"
	"encoding/csv"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"path"
	"strconv"
	"strings"
	"time"
)

// StatementLine is one completed transaction from a statement.
type StatementLine struct {
	Receipt        string
	CompletedAt    time.Time // UTC
	Details        string
	OtherParty     string
	PaidInCents    int64
	WithdrawnCents int64
}

var (
	ErrStatementPDF     = errors.New("PDF statements are not supported: download the statement as CSV or Excel from the M-Pesa portal")
	ErrStatementFormat  = errors.New("this does not look like an M-Pesa statement (no Receipt No. / Completion Time / Paid In columns found)")
	ErrStatementTooBig  = errors.New("statement file is too large (max 10 MB)")
	ErrStatementNoLines = errors.New("no completed transactions found in the statement")
)

// MaxStatementBytes caps an upload.
const MaxStatementBytes = 10 << 20

// eat is Kenya time; statements print local times without a zone.
var eat = time.FixedZone("EAT", 3*3600)

// ParseStatement detects the format (by content, then name) and returns the
// completed lines. Rows with a non-completed status or no receipt are skipped.
func ParseStatement(name string, data []byte) ([]StatementLine, error) {
	if len(data) > MaxStatementBytes {
		return nil, ErrStatementTooBig
	}
	switch {
	case bytes.HasPrefix(data, []byte("%PDF")) || strings.HasSuffix(strings.ToLower(name), ".pdf"):
		return nil, ErrStatementPDF
	case bytes.HasPrefix(data, []byte("PK\x03\x04")):
		rows, err := readXLSX(data)
		if err != nil {
			return nil, err
		}
		return parseRows(rows)
	default:
		rows, err := readStatementCSV(data)
		if err != nil {
			return nil, err
		}
		return parseRows(rows)
	}
}

func readStatementCSV(data []byte) ([][]string, error) {
	data = bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))
	sep := ','
	first := string(data[:min(len(data), 4096)])
	if strings.Count(first, ";") > strings.Count(first, ",") {
		sep = ';'
	} else if strings.Count(first, "\t") > strings.Count(first, ",") {
		sep = '\t'
	}
	r := csv.NewReader(bytes.NewReader(data))
	r.Comma = sep
	r.FieldsPerRecord = -1
	r.LazyQuotes = true
	var out [][]string
	for {
		rec, err := r.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("could not read CSV: %w", err)
		}
		out = append(out, rec)
		if len(out) > 200000 {
			return nil, ErrStatementTooBig
		}
	}
	return out, nil
}

// column aliases (lower-cased, punctuation stripped).
var colAliases = map[string][]string{
	"receipt": {"receipt no", "receipt number", "receipt", "transaction id", "trans id", "mpesa receipt", "transaction code"},
	"time":    {"completion time", "completed time", "transaction date", "date", "trans time", "completion date"},
	"details": {"details", "description", "transaction details"},
	"status":  {"transaction status", "status"},
	"paidin":  {"paid in", "paidin", "credit", "money in", "amount in"},
	"out":     {"withdrawn", "withdrawal", "paid out", "debit", "money out"},
	"amount":  {"amount", "transaction amount"},
	"party":   {"other party info", "other party", "opposite party", "customer", "sender"},
}

func normHeader(s string) string {
	s = strings.ToLower(strings.TrimSpace(strings.TrimPrefix(s, "\ufeff")))
	s = strings.NewReplacer(".", "", "_", " ", ":", "", "(ksh)", "", "(kes)", "").Replace(s)
	return strings.Join(strings.Fields(s), " ")
}

func detectColumns(row []string) map[string]int {
	col := map[string]int{}
	for i, h := range row {
		n := normHeader(h)
		for key, aliases := range colAliases {
			if _, done := col[key]; done {
				continue
			}
			for _, a := range aliases {
				if n == a {
					col[key] = i
					break
				}
			}
		}
	}
	return col
}

func parseRows(rows [][]string) ([]StatementLine, error) {
	hdr := -1
	var col map[string]int
	for i, r := range rows {
		if i > 60 {
			break
		}
		c := detectColumns(r)
		_, hasR := c["receipt"]
		_, hasT := c["time"]
		_, hasIn := c["paidin"]
		_, hasAmt := c["amount"]
		if hasR && hasT && (hasIn || hasAmt) {
			hdr, col = i, c
			break
		}
	}
	if hdr < 0 {
		return nil, ErrStatementFormat
	}
	var out []StatementLine
	seen := map[string]bool{}
	for _, r := range rows[hdr+1:] {
		get := func(k string) string {
			if i, ok := col[k]; ok && i < len(r) {
				return strings.TrimSpace(r[i])
			}
			return ""
		}
		code := CanonicalReceipt(get("receipt"))
		if ValidateReceiptCode(code) != nil {
			continue // totals, blank and footer rows
		}
		if st := strings.ToLower(get("status")); st != "" && st != "completed" && st != "success" && st != "successful" {
			continue
		}
		t, ok := parseStatementTime(get("time"))
		if !ok {
			continue
		}
		in, _ := parseAmountCents(get("paidin"))
		outC, _ := parseAmountCents(get("out"))
		if _, has := col["paidin"]; !has {
			if a, err := parseAmountCents(get("amount")); err == nil {
				if a >= 0 {
					in = a
				} else {
					outC = -a
				}
			}
		}
		if in < 0 { // some exports sign the paid-in column
			outC, in = -in, 0
		}
		if outC < 0 {
			outC = -outC
		}
		if seen[code] {
			continue
		}
		seen[code] = true
		out = append(out, StatementLine{
			Receipt: code, CompletedAt: t, Details: trunc(get("details"), 200),
			OtherParty: trunc(get("party"), 120), PaidInCents: in, WithdrawnCents: outC,
		})
	}
	if len(out) == 0 {
		return nil, ErrStatementNoLines
	}
	return out, nil
}

func trunc(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

var timeLayouts = []string{
	"2006-01-02 15:04:05", "2006-01-02 15:04", "2006-01-02T15:04:05",
	"02-01-2006 15:04:05", "02-01-2006 15:04", "02/01/2006 15:04:05", "02/01/2006 15:04",
	"2/1/2006 15:04:05", "2/1/2006 15:04", "02-Jan-2006 15:04:05", "02 Jan 2006 15:04:05",
	"2006/01/02 15:04:05", "2006-01-02",
}

func parseStatementTime(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, l := range timeLayouts {
		if t, err := time.ParseInLocation(l, s, eat); err == nil {
			return t.UTC(), true
		}
	}
	// Excel serial date (days since 1899-12-30, local time).
	if f, err := strconv.ParseFloat(s, 64); err == nil && f > 30000 && f < 80000 {
		base := time.Date(1899, 12, 30, 0, 0, 0, 0, eat)
		return base.Add(time.Duration(f * 24 * float64(time.Hour))).Round(time.Second).UTC(), true
	}
	return time.Time{}, false
}

// parseAmountCents reads "1,500.00", "KES 1500", "-200.50", "(200.00)".
func parseAmountCents(s string) (int64, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, nil
	}
	neg := false
	if strings.HasPrefix(s, "(") && strings.HasSuffix(s, ")") {
		neg, s = true, s[1:len(s)-1]
	}
	s = strings.NewReplacer(",", "", " ", "", "KES", "", "Ksh", "", "KSH", "", "Kshs", "").Replace(s)
	if strings.HasPrefix(s, "-") {
		neg, s = !neg, s[1:]
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0, err
	}
	c := int64(f*100 + 0.5)
	if neg {
		c = -c
	}
	return c, nil
}

// ---- minimal XLSX reader (first worksheet, shared + inline strings) ----

func readXLSX(data []byte) ([][]string, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, fmt.Errorf("could not open Excel file: %w", err)
	}
	files := map[string]*zip.File{}
	for _, f := range zr.File {
		files[f.Name] = f
	}
	readFile := func(name string) ([]byte, error) {
		f, ok := files[name]
		if !ok {
			return nil, nil
		}
		if f.UncompressedSize64 > 64<<20 {
			return nil, ErrStatementTooBig
		}
		rc, err := f.Open()
		if err != nil {
			return nil, err
		}
		defer rc.Close()
		return io.ReadAll(io.LimitReader(rc, 64<<20))
	}
	var shared []string
	if b, err := readFile("xl/sharedStrings.xml"); err != nil {
		return nil, err
	} else if b != nil {
		var sst struct {
			SI []struct {
				T string `xml:"t"`
				R []struct {
					T string `xml:"t"`
				} `xml:"r"`
			} `xml:"si"`
		}
		if err := xml.Unmarshal(b, &sst); err != nil {
			return nil, fmt.Errorf("bad Excel strings: %w", err)
		}
		for _, si := range sst.SI {
			s := si.T
			for _, r := range si.R {
				s += r.T
			}
			shared = append(shared, s)
		}
	}
	sheet := "xl/worksheets/sheet1.xml"
	if _, ok := files[sheet]; !ok {
		for n := range files {
			if strings.HasPrefix(n, "xl/worksheets/") && path.Ext(n) == ".xml" {
				sheet = n
				break
			}
		}
	}
	b, err := readFile(sheet)
	if err != nil || b == nil {
		return nil, ErrStatementFormat
	}
	var ws struct {
		Rows []struct {
			C []struct {
				R  string `xml:"r,attr"`
				T  string `xml:"t,attr"`
				V  string `xml:"v"`
				IS struct {
					T string `xml:"t"`
				} `xml:"is"`
			} `xml:"c"`
		} `xml:"sheetData>row"`
	}
	if err := xml.Unmarshal(b, &ws); err != nil {
		return nil, fmt.Errorf("bad Excel sheet: %w", err)
	}
	out := make([][]string, 0, len(ws.Rows))
	for _, row := range ws.Rows {
		var rec []string
		for i, c := range row.C {
			idx := colIndex(c.R)
			if idx < 0 {
				idx = i
			}
			for len(rec) <= idx {
				rec = append(rec, "")
			}
			v := c.V
			switch c.T {
			case "s":
				if n, err := strconv.Atoi(v); err == nil && n >= 0 && n < len(shared) {
					v = shared[n]
				}
			case "inlineStr":
				v = c.IS.T
			}
			rec[idx] = v
		}
		out = append(out, rec)
	}
	return out, nil
}

// colIndex turns "C12" into 2.
func colIndex(ref string) int {
	n := 0
	seen := false
	for _, ch := range ref {
		if ch >= 'A' && ch <= 'Z' {
			n = n*26 + int(ch-'A'+1)
			seen = true
		} else {
			break
		}
	}
	if !seen {
		return -1
	}
	return n - 1
}
