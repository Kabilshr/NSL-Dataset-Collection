package store_test

import (
	"context"
	"testing"

	"nslcollector/internal/store"
)

// Full Unicode case folding (not just strings.ToLower) must detect collisions
// between Greek sigma forms and other multi-character case-fold equivalents.
func TestClipNameAllocationResolvesFullUnicodeCaseFoldCollisions(t *testing.T) {
	st, sess, _ := clipNameFixtureWithVocab(t, []store.VocabularyRow{
		{Ordinal: 1, SignID: "G1", LabelNe: "σ", LabelEn: "σ"},
		{Ordinal: 2, SignID: "G2", LabelNe: "ς", LabelEn: "ς"},
		{Ordinal: 3, SignID: "G3", LabelNe: "Σ", LabelEn: "Σ"},
	})
	ctx := context.Background()

	a1, err := st.AllocateClipName(ctx, insertClipNameSample(t, st, sess.ID, 1, 1, ""))
	if err != nil {
		t.Fatal(err)
	}
	if a1.Token != "NSL01_σ" || a1.FilenameSequence != 0 {
		t.Fatalf("first sigma allocation = %+v", a1)
	}

	// Final sigma (ς) folds to σ, so it must not receive a colliding sequence 0.
	a2, err := st.AllocateClipName(ctx, insertClipNameSample(t, st, sess.ID, 2, 1, ""))
	if err != nil {
		t.Fatal(err)
	}
	if a2.Token != "NSL01_ς(1)" || a2.FilenameSequence != 1 {
		t.Fatalf("final sigma allocation = %+v, want sequence-advanced NSL01_ς(1)", a2)
	}

	// Uppercase sigma (Σ) folds to σ as well and must also advance past both
	// existing folded tokens (σ and σ(1)).
	a3, err := st.AllocateClipName(ctx, insertClipNameSample(t, st, sess.ID, 3, 1, ""))
	if err != nil {
		t.Fatal(err)
	}
	if a3.Token != "NSL01_Σ(2)" || a3.FilenameSequence != 2 {
		t.Fatalf("uppercase sigma allocation = %+v, want sequence-advanced NSL01_Σ(2)", a3)
	}
}
