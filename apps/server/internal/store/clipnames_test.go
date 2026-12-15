package store_test

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"

	"nslcollector/internal/store"
)

func clipNameFixtureWithVocab(t *testing.T, vocab []store.VocabularyRow) (*store.Store, store.SessionDetail, store.Participant) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	ctx := context.Background()
	if _, err := st.EnsureDefaultVolume(ctx, dir); err != nil {
		t.Fatal(err)
	}
	p, err := st.CreateParticipant(ctx, "NSL01", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	imp, err := st.SaveVocabularyImport(ctx, "v.csv", "s", "csv", vocab)
	if err != nil {
		t.Fatal(err)
	}
	d, _, err := st.CreateSession(ctx, store.SessionCreateInput{
		ParticipantID: p.ID, VocabularyImportID: imp.ID, TargetRepetitions: 6,
	})
	if err != nil {
		t.Fatal(err)
	}
	return st, d, p
}

var clipSampleCounter int

func insertClipNameSample(t *testing.T, st *store.Store, sessionID string, ordinal, repetition int, corrected string) string {
	t.Helper()
	clipSampleCounter++
	id := fmt.Sprintf("smp_clip_%d", clipSampleCounter)
	now := store.NowMs()
	_, err := st.DB().Exec(`
		INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, corrected_label, version, created_at_ms, updated_at_ms)
		VALUES(?,?,?,?,'proposed',?,1,?,?)`,
		id, sessionID, ordinal, repetition, corrected, now, now)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestClipNameAllocationPerDistinctSampleAndLabelContract(t *testing.T) {
	st, sess, _ := clipNameFixtureWithVocab(t, []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "Ka"},
		{Ordinal: 2, SignID: "S2", LabelNe: "ख", LabelEn: "Kha"},
		{Ordinal: 3, SignID: "S3", LabelNe: "ग"},
	})
	ctx := context.Background()
	first := insertClipNameSample(t, st, sess.ID, 1, 1, "")
	repeat := insertClipNameSample(t, st, sess.ID, 1, 2, "")
	nepaliOnly := insertClipNameSample(t, st, sess.ID, 3, 1, "")

	a1, err := st.AllocateClipName(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	if a1.ID == "" || a1.Token != "NSL01_Ka" || a1.FilenameSequence != 0 ||
		a1.VocabularyID != "S1" || a1.LabelNe != "क" || a1.LabelEn != "Ka" || a1.DisplayLabel != "Ka" {
		t.Fatalf("unexpected first allocation: %+v", a1)
	}
	if got := store.ClipAssetFileName(a1); got != "NSL01_Ka.mp4" {
		t.Fatalf("first filename = %q", got)
	}
	// Each distinct sample gets its own sequence under the same participant +
	// vocabulary identity. The ordinary filename never encodes repetition.
	a2, err := st.AllocateClipName(ctx, repeat)
	if err != nil {
		t.Fatal(err)
	}
	if a2.ID == a1.ID || a2.Token != "NSL01_Ka(1)" || a2.FilenameSequence != 1 ||
		a2.VocabularyKey != a1.VocabularyKey || a2.ParticipantID != a1.ParticipantID {
		t.Fatalf("second distinct sample allocation = %+v (first %+v)", a2, a1)
	}
	if got := store.ClipAssetFileName(a2); got != "NSL01_Ka(1).mp4" {
		t.Fatalf("second filename = %q", got)
	}
	for _, bad := range []string{"_r", "-v", "S1"} {
		if strings.Contains(store.ClipAssetFileName(a1), bad) || strings.Contains(store.ClipAssetFileName(a2), bad) {
			t.Fatalf("ordinary filename contains forbidden fragment %q: %q %q", bad, store.ClipAssetFileName(a1), store.ClipAssetFileName(a2))
		}
	}
	// Original repetition remains in the database independently.
	s1, err := st.GetSample(ctx, first)
	if err != nil || s1.RepetitionIndex != 1 {
		t.Fatalf("first repetition changed: %+v err=%v", s1.Sample, err)
	}
	s2, err := st.GetSample(ctx, repeat)
	if err != nil || s2.RepetitionIndex != 2 {
		t.Fatalf("second repetition changed: %+v err=%v", s2.Sample, err)
	}

	// English is canonical when available; Nepali is canonical otherwise. The
	// internal vocabulary id is never appended to the filename.
	a3, err := st.AllocateClipName(ctx, nepaliOnly)
	if err != nil {
		t.Fatal(err)
	}
	if a3.Token != "NSL01_ग" || a3.DisplayLabel != "ग" || strings.Contains(a3.Token, "S3") {
		t.Fatalf("Nepali canonical allocation = %+v", a3)
	}

	// Same sample position on annotation revisions keeps the same assignment.
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET version=2, start_ms=0, end_ms=900 WHERE id=?`, first); err != nil {
		t.Fatal(err)
	}
	a1v2, err := st.AllocateClipName(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	if a1v2.ID != a1.ID || a1v2.Token != a1.Token || a1v2.FilenameSequence != a1.FilenameSequence {
		t.Fatalf("annotation revision changed allocation: %+v vs %+v", a1, a1v2)
	}

	// Physical paths keep the same ordinary basename in per-version internal
	// directories so historic annotation versions coexist.
	relV1 := store.ClipAssetRelPath(sess.ID, first, 1, a1)
	relV2 := store.ClipAssetRelPath(sess.ID, first, 2, a1)
	if relV1 != filepath.ToSlash(filepath.Join("sessions", sess.ID, "clips", first, "v1", "NSL01_Ka.mp4")) {
		t.Fatalf("v1 inner path = %q", relV1)
	}
	if filepath.Base(filepath.FromSlash(relV1)) != "NSL01_Ka.mp4" || filepath.Base(filepath.FromSlash(relV2)) != "NSL01_Ka.mp4" {
		t.Fatalf("historic versions must keep the same basename: %q %q", relV1, relV2)
	}
	if relV1 == relV2 || !strings.Contains(relV1, "/v1/") || !strings.Contains(relV2, "/v2/") {
		t.Fatalf("version directories not distinct: %q %q", relV1, relV2)
	}

	// Corrected canonical label allocates a new sequence under the corrected
	// identity and retains the previous allocation.
	cur, err := st.GetSample(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	corrected, err := st.CorrectLabel(ctx, first, "S2", cur.Version)
	if err != nil {
		t.Fatal(err)
	}
	if corrected.CorrectedLabel != "S2" {
		t.Fatalf("correction not stored: %+v", corrected)
	}
	aCorr, err := st.AllocateClipName(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	if aCorr.ID == a1.ID || aCorr.Token != "NSL01_Kha" || aCorr.FilenameSequence != 0 ||
		aCorr.VocabularyID != "S2" || aCorr.LabelEn != "Kha" {
		t.Fatalf("corrected allocation = %+v, want new S2 token", aCorr)
	}
	var oldCount, total int
	if err := st.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM clip_filename_allocations WHERE id=?`, a1.ID).Scan(&oldCount); err != nil {
		t.Fatal(err)
	}
	if err := st.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM clip_filename_allocations`).Scan(&total); err != nil {
		t.Fatal(err)
	}
	if oldCount != 1 || total != 4 {
		t.Fatalf("old allocations must be retained: old=%d total=%d", oldCount, total)
	}

	// A new distinct sample under the corrected label advances that label's
	// sequence; a new sample under the previous label must not reclaim the
	// allocation retained by the corrected sample.
	anotherS1 := insertClipNameSample(t, st, sess.ID, 1, 3, "")
	aAnotherS1, err := st.AllocateClipName(ctx, anotherS1)
	if err != nil {
		t.Fatal(err)
	}
	if aAnotherS1.Token != "NSL01_Ka(2)" || aAnotherS1.FilenameSequence != 2 {
		t.Fatalf("new sample under retained label = %+v, want NSL01_Ka(2)", aAnotherS1)
	}

	// Restoring the expected label reuses the same sample's previous assignment
	// without overwriting any other sample.
	back, err := st.CorrectLabel(ctx, first, "S1", corrected.Version)
	if err != nil {
		t.Fatal(err)
	}
	if back.CorrectedLabel != "" {
		t.Fatalf("restoring expected label should clear correction: %+v", back)
	}
	aBack, err := st.AllocateClipName(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	if aBack.ID != a1.ID || aBack.Token != a1.Token || aBack.FilenameSequence != a1.FilenameSequence {
		t.Fatalf("restored label allocation = %+v, want original %+v", aBack, a1)
	}
	stillRepeat, err := st.AllocateClipName(ctx, repeat)
	if err != nil || stillRepeat.Token != "NSL01_Ka(1)" {
		t.Fatalf("other sample allocation overwritten: %+v err=%v", stillRepeat, err)
	}
	stillAnother, err := st.AllocateClipName(ctx, anotherS1)
	if err != nil || stillAnother.Token != "NSL01_Ka(2)" {
		t.Fatalf("later sample allocation overwritten: %+v err=%v", stillAnother, err)
	}
	if err := st.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM clip_filename_allocations`).Scan(&total); err != nil {
		t.Fatal(err)
	}
	if total != 5 {
		t.Fatalf("allocation rows = %d, want 5 (old rows retained)", total)
	}
}

func TestClipNameComponentSanitizationIsDeterministicAndCrossPlatform(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"path and windows reserved characters", `  A/B\C:D*E?F"G<H>I|J.  `, "A_B_C_D_E_F_G_H_I_J"},
		{"control and separators collapse", "hello\t\n\x00  world", "hello_world"},
		{"trailing dots and spaces removed", "name. . .", "name"},
		{"unicode letters stay readable", "नमस्ते", "नमस्ते"},
		{"canonical NFC", "e\u0301", "\u00e9"},
		{"windows reserved device name", "CON", "clip_CON"},
		{"windows reserved with extension-like dot", "NUL. ", "clip_NUL"},
		{"empty becomes fallback", " /\\:*?\"<>|. ", "clip"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := store.SanitizeClipNameComponent(tc.in)
			if got != tc.want {
				t.Fatalf("SanitizeClipNameComponent(%q) = %q, want %q", tc.in, got, tc.want)
			}
			if got != store.SanitizeClipNameComponent(tc.in) {
				t.Fatalf("sanitization is not deterministic for %q", tc.in)
			}
		})
	}
	long := strings.Repeat("अ", 100)
	got := store.SanitizeClipNameComponent(long)
	if len(got) > store.MaxClipNameComponentBytes || got == "" || !utf8.ValidString(got) {
		t.Fatalf("long component not safely bounded: bytes=%d valid=%v", len(got), utf8.ValidString(got))
	}
}

func TestClipNameAllocationResolvesSanitizedParticipantAndCaseCollisions(t *testing.T) {
	st, sess, _ := clipNameFixtureWithVocab(t, []store.VocabularyRow{
		{Ordinal: 1, SignID: "A/B", LabelNe: "क", LabelEn: "x:y"},
		{Ordinal: 2, SignID: "A_B", LabelNe: "ख", LabelEn: "x?y"},
		{Ordinal: 3, SignID: "s1", LabelNe: "ग", LabelEn: "Same"},
		{Ordinal: 4, SignID: "S1", LabelNe: "घ", LabelEn: "same"},
	})
	ctx := context.Background()
	a1, err := st.AllocateClipName(ctx, insertClipNameSample(t, st, sess.ID, 1, 1, ""))
	if err != nil {
		t.Fatal(err)
	}
	a2, err := st.AllocateClipName(ctx, insertClipNameSample(t, st, sess.ID, 2, 1, ""))
	if err != nil {
		t.Fatal(err)
	}
	if a1.Token != "NSL01_x_y" {
		t.Fatalf("first sanitized token = %q", a1.Token)
	}
	if a2.Token != "NSL01_x_y(1)" || a2.FilenameSequence != 1 {
		t.Fatalf("collision token = %+v, want deterministic sequence suffix", a2)
	}
	if strings.EqualFold(a1.Token, a2.Token) {
		t.Fatalf("tokens collide case-insensitively: %q %q", a1.Token, a2.Token)
	}
	a3, err := st.AllocateClipName(ctx, insertClipNameSample(t, st, sess.ID, 3, 1, ""))
	if err != nil {
		t.Fatal(err)
	}
	a4, err := st.AllocateClipName(ctx, insertClipNameSample(t, st, sess.ID, 4, 1, ""))
	if err != nil {
		t.Fatal(err)
	}
	if strings.EqualFold(a3.Token, a4.Token) || a4.FilenameSequence != 1 {
		t.Fatalf("case-insensitive collision not resolved: %+v %+v", a3, a4)
	}

	// A second participant whose code sanitizes/case-folds identically but is
	// a distinct participant must receive a unique filename token.
	p2, err := st.CreateParticipant(ctx, "nsl01", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p2.ID, store.ConsentInput{Version: "v1", ScopeTraining: true}); err != nil {
		t.Fatal(err)
	}
	imp2, _ := st.SaveVocabularyImport(ctx, "v2.csv", "s2", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "Same"},
	})
	sess2, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p2.ID, VocabularyImportID: imp2.ID})
	if err != nil {
		t.Fatal(err)
	}
	aP2, err := st.AllocateClipName(ctx, insertClipNameSample(t, st, sess2.ID, 1, 1, ""))
	if err != nil {
		t.Fatal(err)
	}
	if strings.EqualFold(aP2.Token, a3.Token) || aP2.ParticipantID != p2.ID {
		t.Fatalf("participant collision not resolved: %+v vs %+v", aP2, a3)
	}

	// Persistence across reopen: existing keys keep their allocated tokens.
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "nsl.db")
	st2, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st2.EnsureDefaultVolume(ctx, dir); err != nil {
		t.Fatal(err)
	}
	p, _ := st2.CreateParticipant(ctx, "NSL01", "")
	st2.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true})
	imp, _ := st2.SaveVocabularyImport(ctx, "v.csv", "s", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "A/B", LabelNe: "क", LabelEn: "x:y"},
	})
	d, _, _ := st2.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID})
	smp := insertClipNameSample(t, st2, d.ID, 1, 1, "")
	first, err := st2.AllocateClipName(ctx, smp)
	if err != nil {
		t.Fatal(err)
	}
	st2.Close()
	reopened, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	again, err := reopened.AllocateClipName(ctx, smp)
	if err != nil {
		t.Fatal(err)
	}
	if again.ID != first.ID || again.Token != first.Token || again.FilenameSequence != first.FilenameSequence {
		t.Fatalf("allocation not persistent across reopen: %+v vs %+v", first, again)
	}
}

func TestClipNameAllocationConcurrentRequestsAreTransactionalAndUnique(t *testing.T) {
	st, sess, _ := clipNameFixtureWithVocab(t, []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "Ka"},
	})
	ctx := context.Background()

	// Concurrent requests for the same sample/identity return one row.
	sameSample := insertClipNameSample(t, st, sess.ID, 1, 1, "")
	const workers = 8
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	allocIDs := make(chan string, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			alloc, err := st.AllocateClipName(ctx, sameSample)
			if err != nil {
				errs <- err
				return
			}
			allocIDs <- alloc.ID + "|" + alloc.Token
		}()
	}
	wg.Wait()
	close(errs)
	close(allocIDs)
	for err := range errs {
		t.Fatalf("concurrent allocation failed: %v", err)
	}
	seen := map[string]bool{}
	for v := range allocIDs {
		seen[v] = true
	}
	if len(seen) != 1 {
		t.Fatalf("concurrent same-sample allocations produced %d results: %v", len(seen), seen)
	}

	// Concurrent distinct samples under one participant+vocabulary identity get
	// unique, sequential, never-shared tokens.
	distinct := make([]string, 6)
	for i := range distinct {
		distinct[i] = insertClipNameSample(t, st, sess.ID, 1, i+2, "")
	}
	errs2 := make(chan error, len(distinct))
	tokens := make(chan string, len(distinct))
	var wg2 sync.WaitGroup
	for _, id := range distinct {
		wg2.Add(1)
		go func(sampleID string) {
			defer wg2.Done()
			alloc, err := st.AllocateClipName(ctx, sampleID)
			if err != nil {
				errs2 <- err
				return
			}
			tokens <- alloc.Token
		}(id)
	}
	wg2.Wait()
	close(errs2)
	close(tokens)
	for err := range errs2 {
		t.Fatalf("concurrent distinct allocation failed: %v", err)
	}
	gotTokens := map[string]bool{}
	for tok := range tokens {
		if gotTokens[tok] {
			t.Fatalf("duplicate concurrent token %q", tok)
		}
		gotTokens[tok] = true
	}
	wantTokens := map[string]bool{
		"NSL01_Ka(1)": true, "NSL01_Ka(2)": true, "NSL01_Ka(3)": true,
		"NSL01_Ka(4)": true, "NSL01_Ka(5)": true, "NSL01_Ka(6)": true,
	}
	if len(gotTokens) != len(wantTokens) {
		t.Fatalf("concurrent tokens = %v", gotTokens)
	}
	for tok := range wantTokens {
		if !gotTokens[tok] {
			t.Fatalf("missing sequential concurrent token %q in %v", tok, gotTokens)
		}
	}
	var allocRows int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM clip_filename_allocations`).Scan(&allocRows); err != nil {
		t.Fatal(err)
	}
	if allocRows != 7 {
		t.Fatalf("allocation rows = %d, want 7 (one same-sample + six distinct)", allocRows)
	}
}

func TestCurrentSampleAssetUsesMetadataAndLegacyFallback(t *testing.T) {
	st, sess, _ := clipNameFixtureWithVocab(t, []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "Ka"},
	})
	ctx := context.Background()
	smp := insertClipNameSample(t, st, sess.ID, 1, 1, "")
	// Sample starts at version 1. Insert a legacy asset (no sample_version column).
	legacyRel := filepath.ToSlash(filepath.Join("sessions", sess.ID, "clips", smp+"-v1.mp4"))
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "clip", RelPath: legacyRel,
		Bytes: 10, SHA256: "legacy", DurationMs: ptrI64(1000), Format: "mp4",
	}); err != nil {
		t.Fatal(err)
	}
	got, err := st.CurrentSampleAsset(ctx, sess.ID, smp, "clip", 1)
	if err != nil || got.RelPath != legacyRel || got.SampleVersion != nil {
		t.Fatalf("legacy current asset = %+v, err=%v", got, err)
	}
	if _, err := st.CurrentSampleAsset(ctx, sess.ID, smp, "clip", 2); err == nil {
		t.Fatal("legacy v1 asset must not satisfy version 2")
	}

	alloc, err := st.AllocateClipName(ctx, smp)
	if err != nil {
		t.Fatal(err)
	}
	v1 := 1
	newRelV1 := store.ClipAssetRelPath(sess.ID, smp, 1, alloc)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "clip", RelPath: newRelV1,
		Bytes: 20, SHA256: "newv1", DurationMs: ptrI64(1000), Format: "mp4",
		SampleVersion: &v1, AllocationID: alloc.ID,
	}); err != nil {
		t.Fatal(err)
	}
	got, err = st.CurrentSampleAsset(ctx, sess.ID, smp, "clip", 1)
	if err != nil || got.RelPath != newRelV1 || got.SampleVersion == nil || *got.SampleVersion != 1 {
		t.Fatalf("newer current v1 asset = %+v, err=%v", got, err)
	}

	// Version 2 uses metadata even if a stale v1 row is registered later, and
	// keeps the same basename in a distinct version directory.
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET version=2 WHERE id=?`, smp); err != nil {
		t.Fatal(err)
	}
	v2 := 2
	newRelV2 := store.ClipAssetRelPath(sess.ID, smp, 2, alloc)
	if filepath.Base(filepath.FromSlash(newRelV1)) != filepath.Base(filepath.FromSlash(newRelV2)) ||
		newRelV1 == newRelV2 {
		t.Fatalf("new versions must share basename in separate dirs: %q %q", newRelV1, newRelV2)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "clip", RelPath: newRelV2,
		Bytes: 30, SHA256: "newv2", DurationMs: ptrI64(1000), Format: "mp4",
		SampleVersion: &v2, AllocationID: alloc.ID,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE media_assets SET created_at_ms=created_at_ms+10000 WHERE relpath=?`, newRelV1); err != nil {
		t.Fatal(err)
	}
	got, err = st.CurrentSampleAsset(ctx, sess.ID, smp, "clip", 2)
	if err != nil || got.RelPath != newRelV2 || got.SampleVersion == nil || *got.SampleVersion != 2 {
		t.Fatalf("latest eligible current v2 asset = %+v, err=%v", got, err)
	}
	gotV1, err := st.CurrentSampleAsset(ctx, sess.ID, smp, "clip", 1)
	if err != nil || gotV1.RelPath != newRelV1 {
		t.Fatalf("older version v1 must remain selectable by metadata: %+v err=%v", gotV1, err)
	}

	// Metadata wins over filename suffix even when the registered path has no matching -vN.
	arbitraryRel := filepath.ToSlash(filepath.Join("sessions", sess.ID, "clips", smp, "v3", "human-name.mp4"))
	three := 3
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "clip", RelPath: arbitraryRel,
		Bytes: 40, SHA256: "meta3", DurationMs: ptrI64(1000), Format: "mp4",
		SampleVersion: &three, AllocationID: alloc.ID,
	}); err != nil {
		t.Fatal(err)
	}
	got, err = st.CurrentSampleAsset(ctx, sess.ID, smp, "clip", 3)
	if err != nil || got.RelPath != arbitraryRel {
		t.Fatalf("metadata-versioned asset not selected: %+v err=%v", got, err)
	}
	// Legacy row with NULL version remains untouched and readable.
	var legacyCount int
	if err := st.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM media_assets WHERE relpath=? AND sample_version IS NULL`, legacyRel).Scan(&legacyCount); err != nil {
		t.Fatal(err)
	}
	if legacyCount != 1 {
		t.Fatalf("legacy registration count = %d", legacyCount)
	}
}
