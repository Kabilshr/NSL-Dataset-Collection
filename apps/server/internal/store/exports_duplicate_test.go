package store_test

import (
	"context"
	"testing"

	"nslcollector/internal/store"
)

// Duplicate source asset registrations (for example a retried finalize that
// left two rows) must never duplicate logical samples in export candidates.
func TestExportCandidatesDeduplicatesDuplicateSourceAssetRows(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	sample := approvedSample(t, st, sess.ID)

	for i := 0; i < 2; i++ {
		if err := st.InsertAsset(ctx, store.MediaAsset{
			SessionID: sess.ID, Kind: "source",
			RelPath: "sessions/" + sess.ID + "/source/source.webm",
			Bytes:   10, SHA256: "source-sha-" + string(rune('a'+i)), DurationMs: ptrInt64(1000), Format: "webm",
		}); err != nil {
			t.Fatal(err)
		}
	}

	rows, excluded, err := st.ExportCandidates(ctx, store.ExportFilters{})
	if err != nil {
		t.Fatal(err)
	}
	if len(excluded) != 0 {
		t.Fatalf("unexpected exclusions: %+v", excluded)
	}
	if len(rows) != 1 || rows[0].ID != sample.ID {
		t.Fatalf("export candidates = %d rows, want exactly sample %s once: %+v", len(rows), sample.ID, rows)
	}
}
