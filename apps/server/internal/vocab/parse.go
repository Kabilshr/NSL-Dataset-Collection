package vocab

import (
	"bytes"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"fmt"
	"io"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/xuri/excelize/v2"

	"nslcollector/internal/store"
)

var headerAliases = map[string]string{
	"sign_id": "signId", "signid": "signId", "sign id": "signId", "id": "signId",
	"label_ne": "labelNe", "label ne": "labelNe", "nepali": "labelNe", "label": "labelNe",
	"sign": "labelNe", "nepali_label": "labelNe", "label_np": "labelNe",
	"label_en": "labelEn", "label en": "labelEn", "english": "labelEn", "translation": "labelEn",
	"kind": "kind", "type": "kind", "sign_type": "kind", "static_dynamic": "kind",
	"repetitions": "repetitions", "reps": "repetitions", "repeat": "repetitions",
}

func normHeader(h string) string {
	h = strings.TrimSpace(strings.ToLower(h))
	h = strings.ReplaceAll(h, "-", "_")
	return h
}

// Parse validates an ordered CSV/XLSX vocabulary file.
func Parse(filename string, data []byte) (store.VocabularyPreview, error) {
	sum := sha256.Sum256(data)
	out := store.VocabularyPreview{SHA256: hex.EncodeToString(sum[:]), Issues: []store.VocabularyIssue{}, Rows: []store.VocabularyRow{}}
	ext := strings.ToLower(filepath.Ext(filename))
	var records [][]string
	switch ext {
	case ".xlsx", ".xlsm":
		out.Format = "xlsx"
		f, err := excelize.OpenReader(bytes.NewReader(data))
		if err != nil {
			return out, fmt.Errorf("unreadable xlsx: %w", err)
		}
		defer f.Close()
		sheets := f.GetSheetList()
		if len(sheets) == 0 {
			return out, fmt.Errorf("xlsx has no sheets")
		}
		records, err = f.GetRows(sheets[0])
		if err != nil {
			return out, err
		}
	case ".csv", ".txt", "":
		out.Format = "csv"
		r := csv.NewReader(bytes.NewReader(data))
		r.FieldsPerRecord = -1
		r.LazyQuotes = true
		for {
			rec, err := r.Read()
			if err == io.EOF {
				break
			}
			if err != nil {
				return out, fmt.Errorf("unreadable csv: %w", err)
			}
			records = append(records, rec)
		}
	default:
		return out, fmt.Errorf("unsupported vocabulary format %q (use .csv or .xlsx)", ext)
	}

	// Locate the header row within the first five rows.
	headerIdx := -1
	var cols map[string]int
	for i := 0; i < len(records) && i < 5; i++ {
		candidate := map[string]int{}
		for j, cell := range records[i] {
			if key, ok := headerAliases[normHeader(cell)]; ok {
				if _, dup := candidate[key]; !dup {
					candidate[key] = j
				}
			}
		}
		if _, ok := candidate["labelNe"]; ok {
			headerIdx, cols = i, candidate
			break
		}
	}
	if headerIdx < 0 {
		out.Issues = append(out.Issues, store.VocabularyIssue{Row: 1, Field: "header", Message: "no header with a Nepali label column found", Severity: "error"})
		return out, nil
	}

	seen := map[string]int{}
	ordinal := 0
	for i := headerIdx + 1; i < len(records); i++ {
		rec := records[i]
		cell := func(key string) string {
			j, ok := cols[key]
			if !ok || j >= len(rec) {
				return ""
			}
			return strings.TrimSpace(rec[j])
		}
		signID, labelNe := cell("signId"), cell("labelNe")
		labelEn, kind, repsRaw := cell("labelEn"), strings.ToLower(cell("kind")), cell("repetitions")
		if signID == "" && labelNe == "" && labelEn == "" {
			continue // blank row
		}
		ordinal++
		row := store.VocabularyRow{Ordinal: ordinal, SignID: signID, LabelNe: labelNe, LabelEn: labelEn, Kind: kind}
		rowNum := i + 1
		if signID == "" {
			out.Issues = append(out.Issues, store.VocabularyIssue{Row: rowNum, Field: "signId", Message: "sign ID is required", Severity: "error"})
		} else if prev, dup := seen[signID]; dup {
			out.Issues = append(out.Issues, store.VocabularyIssue{Row: rowNum, Field: "signId", Message: fmt.Sprintf("duplicate sign ID %q (first at row %d)", signID, prev), Severity: "error"})
		} else {
			seen[signID] = rowNum
		}
		if labelNe == "" {
			out.Issues = append(out.Issues, store.VocabularyIssue{Row: rowNum, Field: "labelNe", Message: "Nepali label is required", Severity: "error"})
		}
		if kind != "" && kind != "static" && kind != "dynamic" {
			out.Issues = append(out.Issues, store.VocabularyIssue{Row: rowNum, Field: "kind", Message: "kind must be static or dynamic", Severity: "warning"})
			row.Kind = ""
		}
		if repsRaw != "" {
			n, err := strconv.Atoi(repsRaw)
			if err != nil || n < 1 || n > 20 {
				out.Issues = append(out.Issues, store.VocabularyIssue{Row: rowNum, Field: "repetitions", Message: "repetitions must be an integer 1-20", Severity: "warning"})
			} else {
				row.Repetitions = n
			}
		}
		out.Rows = append(out.Rows, row)
	}
	if len(out.Rows) == 0 {
		out.Issues = append(out.Issues, store.VocabularyIssue{Row: headerIdx + 1, Field: "rows", Message: "no data rows found", Severity: "error"})
	}
	out.Valid = true
	for _, is := range out.Issues {
		if is.Severity == "error" {
			out.Valid = false
		}
	}
	return out, nil
}
