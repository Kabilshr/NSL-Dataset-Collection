package store_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"nslcollector/internal/store"
)

// Direct SampleUpdate mutations must validate correctedLabel against the
// session vocabulary snapshot before committing, so an arbitrary internal ID
// can never be stored, emitted in a filename or diverge from the manifest.
func TestUpdateSampleValidatesCorrectedLabelAtStoreBoundary(t *testing.T) {
	st, sess, _ := clipNameFixtureWithVocab(t, []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "Ka"},
		{Ordinal: 2, SignID: "S2", LabelNe: "ख", LabelEn: "Kha"},
	})
	ctx := context.Background()
	sampleID := insertClipNameSample(t, st, sess.ID, 1, 1, "")

	bad := "NOT_A_SIGN"
	if _, err := st.UpdateSample(ctx, sampleID, store.SampleUpdate{
		ExpectedVersion: 1, CorrectedLabel: &bad,
	}); !errors.Is(err, store.ErrInvalidLabel) {
		t.Fatalf("invalid correctedLabel err = %v, want ErrInvalidLabel", err)
	}
	after, err := st.GetSample(ctx, sampleID)
	if err != nil {
		t.Fatal(err)
	}
	if after.CorrectedLabel != "" || after.Version != 1 {
		t.Fatalf("rejected correction mutated sample: %+v", after)
	}
	alloc, err := st.AllocateClipName(ctx, sampleID)
	if err != nil {
		t.Fatal(err)
	}
	if alloc.Token != "NSL01_Ka" || strings.Contains(alloc.Token, bad) {
		t.Fatalf("unvalidated label emitted in filename: %+v", alloc)
	}

	// Whitespace-only corrections are rejected, not silently treated as clear.
	blank := "   "
	if _, err := st.UpdateSample(ctx, sampleID, store.SampleUpdate{
		ExpectedVersion: 1, CorrectedLabel: &blank,
	}); !errors.Is(err, store.ErrInvalidLabel) {
		t.Fatalf("blank correctedLabel err = %v, want ErrInvalidLabel", err)
	}

	valid := "S2"
	corrected, err := st.UpdateSample(ctx, sampleID, store.SampleUpdate{
		ExpectedVersion: 1, CorrectedLabel: &valid,
	})
	if err != nil {
		t.Fatalf("valid correction rejected: %v", err)
	}
	if corrected.CorrectedLabel != "S2" || corrected.EffectiveSignID != "S2" ||
		corrected.EffectiveLabelNe != "ख" || corrected.EffectiveLabelEn != "Kha" ||
		corrected.Version != 2 || corrected.State != "proposed" {
		t.Fatalf("corrected sample = %+v", corrected)
	}
	alloc, err = st.AllocateClipName(ctx, sampleID)
	if err != nil {
		t.Fatal(err)
	}
	if alloc.Token != "NSL01_Kha" || alloc.VocabularyID != "S2" {
		t.Fatalf("corrected allocation = %+v", alloc)
	}

	// Clearing the correction restores the expected label.
	empty := ""
	restored, err := st.UpdateSample(ctx, sampleID, store.SampleUpdate{
		ExpectedVersion: corrected.Version, CorrectedLabel: &empty,
	})
	if err != nil {
		t.Fatalf("clear correction rejected: %v", err)
	}
	if restored.CorrectedLabel != "" || restored.EffectiveSignID != "S1" {
		t.Fatalf("restored sample = %+v", restored)
	}
	alloc, err = st.AllocateClipName(ctx, sampleID)
	if err != nil {
		t.Fatal(err)
	}
	if alloc.Token != "NSL01_Ka" || alloc.VocabularyID != "S1" {
		t.Fatalf("restored allocation = %+v", alloc)
	}

	// Negatives have no expected sign and cannot carry a corrected sign.
	negID := insertClipNameSample(t, st, sess.ID, 0, 1, "")
	negLabel := "S1"
	if _, err := st.UpdateSample(ctx, negID, store.SampleUpdate{
		ExpectedVersion: 1, CorrectedLabel: &negLabel,
	}); !errors.Is(err, store.ErrInvalidLabel) {
		t.Fatalf("negative correctedLabel err = %v, want ErrInvalidLabel", err)
	}
}

// A corrected label present only in the session snapshot (legacy import rows
// may be absent) resolves and validates through the canonical snapshot path.
func TestCorrectedLabelResolvesFromSessionSnapshot(t *testing.T) {
	st, sess, _ := clipNameFixtureWithVocab(t, []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "Ka"},
		{Ordinal: 2, SignID: "S2", LabelNe: "ख", LabelEn: "Kha"},
	})
	ctx := context.Background()
	// Rename the snapshot label for S2 so a manifest resolution from the
	// import alone would disagree with the snapshot-driven filename.
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE session_labels SET label_en='SnapshotKha' WHERE session_id=? AND sign_id='S2'`, sess.ID); err != nil {
		t.Fatal(err)
	}
	sampleID := insertClipNameSample(t, st, sess.ID, 1, 1, "")
	label := "S2"
	d, err := st.UpdateSample(ctx, sampleID, store.SampleUpdate{
		ExpectedVersion: 1, CorrectedLabel: &label,
	})
	if err != nil {
		t.Fatal(err)
	}
	if d.EffectiveLabelEn != "SnapshotKha" {
		t.Fatalf("effective label came from import instead of snapshot: %+v", d)
	}
	alloc, err := st.AllocateClipName(ctx, sampleID)
	if err != nil {
		t.Fatal(err)
	}
	if alloc.Token != "NSL01_SnapshotKha" || alloc.LabelEn != "SnapshotKha" {
		t.Fatalf("allocation did not use canonical snapshot label: %+v", alloc)
	}
}
