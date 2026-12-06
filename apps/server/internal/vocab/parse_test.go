package vocab

import (
	"testing"

	"github.com/xuri/excelize/v2"
)

func TestParseCSVUnicodeAndOrder(t *testing.T) {
	data := []byte("sign_id,label_ne,label_en,kind,repetitions\n1,नमस्ते,Hello,static,2\n2,धन्यवाद,Thank you,dynamic,\n")
	p, err := Parse("vocab.csv", data)
	if err != nil {
		t.Fatal(err)
	}
	if !p.Valid || len(p.Rows) != 2 {
		t.Fatalf("unexpected preview: %+v", p)
	}
	if p.Rows[0].LabelNe != "नमस्ते" || p.Rows[1].Ordinal != 2 {
		t.Fatalf("unicode/order not preserved: %+v", p.Rows)
	}
	if p.Rows[0].Repetitions != 2 || p.Rows[0].Kind != "static" {
		t.Fatalf("metadata lost: %+v", p.Rows[0])
	}
}

func TestParseRejectsDuplicateAndMissing(t *testing.T) {
	data := []byte("sign_id,label_ne\n1,क\n1,ख\n2,\n")
	p, err := Parse("v.csv", data)
	if err != nil {
		t.Fatal(err)
	}
	if p.Valid {
		t.Fatal("expected invalid vocabulary")
	}
	errCount := 0
	for _, is := range p.Issues {
		if is.Severity == "error" {
			errCount++
		}
	}
	if errCount < 2 {
		t.Fatalf("expected duplicate and missing-label errors, got %+v", p.Issues)
	}
}

func TestParseXLSX(t *testing.T) {
	f := excelize.NewFile()
	defer f.Close()
	rows := [][]any{
		{"Sign ID", "Nepali", "English", "Type", "Reps"},
		{"A1", "विद्यालय", "School", "static", 3},
		{"A2", "जानु", "To go", "dynamic", 2},
	}
	for i, row := range rows {
		for j, v := range row {
			cell, _ := excelize.CoordinatesToCellName(j+1, i+1)
			f.SetCellValue("Sheet1", cell, v)
		}
	}
	buf, err := f.WriteToBuffer()
	if err != nil {
		t.Fatal(err)
	}
	p, err := Parse("vocab.xlsx", buf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if !p.Valid || len(p.Rows) != 2 || p.Rows[1].LabelNe != "जानु" {
		t.Fatalf("xlsx parse failed: %+v", p)
	}
}

func TestUnsupportedFormat(t *testing.T) {
	if _, err := Parse("vocab.pdf", []byte("x")); err == nil {
		t.Fatal("expected error for unsupported format")
	}
}
