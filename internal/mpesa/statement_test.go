package mpesa

import (
	"archive/zip"
	"bytes"
	"errors"
	"testing"
	"time"
)

// Org-portal (M-Pesa for Business) export: preamble rows, then the table.
const orgPortalCSV = "\ufeffOrganisation Name:,DEMO SHOP LTD\r\n" +
	"Organisation Short Code:,123456\r\n" +
	"Time Period:,From 01-12-2026 00:00:00 To 07-12-2026 23:59:59\r\n" +
	"\r\n" +
	"Receipt No.,Completion Time,Initiation Time,Details,Transaction Status,Paid In,Withdrawn,Balance,Balance Confirmed,Reason Type,Other Party Info,Linked Transaction ID,A/C No.\r\n" +
	"TLA1B2C3D4,2026-12-01 10:15:22,2026-12-01 10:15:20,Pay Bill from 254712***678 - JOHN DOE Acc. 1001,Completed,\"1,500.00\",,\"25,000.00\",true,Pay Bill Online,254712***678 - JOHN DOE,,1001\r\n" +
	"TLA1B2C3D5,2026-12-01 11:00:00,2026-12-01 11:00:00,Merchant Payment,Completed,250.00,,\"25,250.00\",true,Buy Goods,2547***,,\r\n" +
	"TLA1B2C3D6,2026-12-01 12:00:00,2026-12-01 12:00:00,Business Payment to X,Completed,,\"-1,000.00\",\"24,250.00\",true,Business Payment,X,,\r\n" +
	"TLA1B2C3D7,2026-12-01 13:00:00,2026-12-01 13:00:00,Pay Bill from Y,Failed,999.00,,,,,,,\r\n" +
	",,,Totals,,\"1,750.00\",\"1,000.00\",,,,,,\r\n"

func TestParseOrgPortalCSV(t *testing.T) {
	lines, err := ParseStatement("ORG_123456_Statement.csv", []byte(orgPortalCSV))
	if err != nil {
		t.Fatal(err)
	}
	if len(lines) != 3 {
		t.Fatalf("want 3 completed lines, got %d: %+v", len(lines), lines)
	}
	l := lines[0]
	if l.Receipt != "TLA1B2C3D4" || l.PaidInCents != 150000 || l.WithdrawnCents != 0 {
		t.Fatalf("line 0: %+v", l)
	}
	want := time.Date(2026, 12, 1, 7, 15, 22, 0, time.UTC) // EAT -> UTC
	if !l.CompletedAt.Equal(want) {
		t.Fatalf("time: got %v want %v", l.CompletedAt, want)
	}
	if lines[2].PaidInCents != 0 || lines[2].WithdrawnCents != 100000 {
		t.Fatalf("withdrawal: %+v", lines[2])
	}
}

func TestParsePersonalStyleCSV(t *testing.T) {
	// Personal/older layout: day-first dates, no initiation time, semicolons.
	csv := "Receipt No;Completion Time;Details;Transaction Status;Paid in;Withdrawn;Balance\n" +
		"qk12ab34cd;05/12/2026 18:42:10;Funds received from 0712xxx678 JANE;COMPLETED;2000.00;;3000.00\n"
	lines, err := ParseStatement("statement.csv", []byte(csv))
	if err != nil {
		t.Fatal(err)
	}
	if len(lines) != 1 || lines[0].Receipt != "QK12AB34CD" || lines[0].PaidInCents != 200000 {
		t.Fatalf("got %+v", lines)
	}
	if lines[0].CompletedAt.Day() != 5 || lines[0].CompletedAt.Month() != 12 {
		t.Fatalf("day-first date misread: %v", lines[0].CompletedAt)
	}
}

func TestParseSingleAmountColumn(t *testing.T) {
	csv := "Transaction ID,Transaction Date,Description,Amount\n" +
		"TLB1B2C3D4,2026-12-02 09:00:00,Customer payment,700\n" +
		"TLB1B2C3D5,2026-12-02 09:30:00,Reversal,-700\n"
	lines, err := ParseStatement("x.csv", []byte(csv))
	if err != nil {
		t.Fatal(err)
	}
	if lines[0].PaidInCents != 70000 || lines[1].PaidInCents != 0 || lines[1].WithdrawnCents != 70000 {
		t.Fatalf("got %+v", lines)
	}
}

func TestParseRejects(t *testing.T) {
	if _, err := ParseStatement("s.pdf", []byte("%PDF-1.7 encrypted")); !errors.Is(err, ErrStatementPDF) {
		t.Fatalf("pdf: %v", err)
	}
	if _, err := ParseStatement("p.csv", []byte("sku,name,price\n1,a,2\n")); !errors.Is(err, ErrStatementFormat) {
		t.Fatalf("wrong csv: %v", err)
	}
	if _, err := ParseStatement("e.csv", []byte("Receipt No.,Completion Time,Paid In\n")); !errors.Is(err, ErrStatementNoLines) {
		t.Fatalf("empty: %v", err)
	}
	// Duplicate receipt inside one file is kept once.
	csv := "Receipt No.,Completion Time,Paid In\nTLC1B2C3D4,2026-12-02 09:00:00,10\nTLC1B2C3D4,2026-12-02 09:00:00,10\n"
	lines, err := ParseStatement("d.csv", []byte(csv))
	if err != nil || len(lines) != 1 {
		t.Fatalf("dupe: %v %d", err, len(lines))
	}
}

func buildXLSX(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name, body string) {
		w, _ := zw.Create(name)
		w.Write([]byte(body))
	}
	add("[Content_Types].xml", `<?xml version="1.0"?><Types/>`)
	add("xl/sharedStrings.xml", `<?xml version="1.0"?><sst><si><t>Receipt No.</t></si><si><t>Completion Time</t></si><si><t>Paid In</t></si><si><t>TLD1B2C3D4</t></si><si><r><t>Transaction </t></r><r><t>Status</t></r></si><si><t>Completed</t></si></sst>`)
	add("xl/worksheets/sheet1.xml", `<?xml version="1.0"?><worksheet><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>Statement</t></is></c></row>
<row r="3"><c r="A3" t="s"><v>0</v></c><c r="B3" t="s"><v>1</v></c><c r="C3" t="s"><v>4</v></c><c r="E3" t="s"><v>2</v></c></row>
<row r="4"><c r="A4" t="s"><v>3</v></c><c r="B4"><v>46357.5</v></c><c r="C4" t="s"><v>5</v></c><c r="E4"><v>1234.5</v></c></row>
</sheetData></worksheet>`)
	zw.Close()
	return buf.Bytes()
}

func TestParseXLSX(t *testing.T) {
	lines, err := ParseStatement("statement.xlsx", buildXLSX(t))
	if err != nil {
		t.Fatal(err)
	}
	if len(lines) != 1 || lines[0].Receipt != "TLD1B2C3D4" || lines[0].PaidInCents != 123450 {
		t.Fatalf("got %+v", lines)
	}
	// 46357.5 = 2026-12-01 12:00 EAT = 09:00 UTC
	if want := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC); !lines[0].CompletedAt.Equal(want) {
		t.Fatalf("serial date: %v want %v", lines[0].CompletedAt, want)
	}
}
