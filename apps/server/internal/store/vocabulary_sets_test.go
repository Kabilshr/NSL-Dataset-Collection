package store_test

import (
	"context"
	"errors"
	"testing"

	"nslcollector/internal/store"
)

func ptrInt(v int) *int { return &v }

func TestVocabularySetRejectsMultibyteRequestIDShorterThanEightCharacters(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp, err := st.SaveVocabularyImport(ctx, "unicode-id.csv", "sha-unicode-id", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "A"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Unicode ID", SourceImportID: imp.ID, DefaultRepetitions: 2,
		Selections:      []store.VocabularySetSelection{{Ordinal: 1}},
		ClientRequestID: "éééé",
	})
	if !errors.Is(err, store.ErrInvalidVocabularyInput) {
		t.Fatalf("multibyte request ID error = %v, want ErrInvalidVocabularyInput", err)
	}
	sets, err := st.ListVocabularySets(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(sets) != 0 {
		t.Fatalf("invalid multibyte request ID created %d sets", len(sets))
	}
}

func TestVocabularySetLifecycleAndVersioning(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp, err := st.SaveVocabularyImport(ctx, "library.csv", "sha-library", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "A"},
		{Ordinal: 2, SignID: "S2", LabelNe: "ख", LabelEn: "B", Repetitions: 4},
		{Ordinal: 3, SignID: "S3", LabelNe: "ग", LabelEn: "C"},
	})
	if err != nil {
		t.Fatal(err)
	}
	created, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name:               "Library A",
		SourceImportID:     imp.ID,
		DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{
			{Ordinal: 1}, {Ordinal: 2, RepetitionOverride: ptrInt(3)},
		},
		ClientRequestID: "create-set-0001",
	})
	if err != nil {
		t.Fatal(err)
	}
	if created.Set.Name != "Library A" || created.Set.DefaultRepetitions != 2 ||
		created.Set.SignCount != 3 || created.Set.SelectedSignCount != 2 ||
		created.Set.TotalAttempts != 5 || created.Set.SourceImportID != imp.ID {
		t.Fatalf("created set summary wrong: %+v", created.Set)
	}
	if len(created.Versions) != 1 || created.Versions[0].VersionNo != 1 ||
		created.Versions[0].ID != created.Set.CurrentVersionID || len(created.Versions[0].Selections) != 2 {
		t.Fatalf("created initial version wrong: %+v", created.Versions)
	}
	// Replay by clientRequestId returns the same set.
	replay, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Ignored replay name", SourceImportID: imp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 3}}, ClientRequestID: "create-set-0001",
	})
	if err != nil || replay.Set.ID != created.Set.ID {
		t.Fatalf("create replay mismatch: %+v err=%v", replay.Set, err)
	}

	renamed, err := st.RenameVocabularySet(ctx, created.Set.ID, "Library B")
	if err != nil || renamed.Name != "Library B" {
		t.Fatalf("rename failed: %+v err=%v", renamed, err)
	}
	v2, err := st.CreateVocabularySetVersion(ctx, created.Set.ID, store.VocabularySetVersionCreateInput{
		ExpectedCurrentVersionID: created.Set.CurrentVersionID,
		SourceImportID:           imp.ID,
		DefaultRepetitions:       5,
		Selections:               []store.VocabularySetSelection{{Ordinal: 3, RepetitionOverride: ptrInt(6)}},
		ClientRequestID:          "create-ver-0001",
	})
	if err != nil {
		t.Fatal(err)
	}
	if v2.Set.VersionNo != 2 || v2.Set.CurrentVersionID == created.Set.CurrentVersionID ||
		len(v2.Versions) != 2 || v2.Set.TotalAttempts != 6 || v2.Set.SelectedSignCount != 1 {
		t.Fatalf("new version wrong: %+v", v2.Set)
	}
	// First version stays immutable.
	if len(v2.Versions[0].Selections) != 2 || v2.Versions[0].DefaultRepetitions != 2 ||
		v2.Versions[0].Selections[1].RepetitionOverride == nil || *v2.Versions[0].Selections[1].RepetitionOverride != 3 {
		t.Fatalf("old version history mutated: %+v", v2.Versions[0])
	}
	if _, err := st.CreateVocabularySetVersion(ctx, created.Set.ID, store.VocabularySetVersionCreateInput{
		ExpectedCurrentVersionID: created.Set.CurrentVersionID,
		SourceImportID:           imp.ID, DefaultRepetitions: 1,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	}); !errors.Is(err, store.ErrVocabularySetVersionNotCurrent) {
		t.Fatalf("stale expectedCurrentVersionId err = %v", err)
	}

	archived, err := st.ArchiveVocabularySet(ctx, created.Set.ID)
	if err != nil || archived.ArchivedAtMs == nil {
		t.Fatalf("archive failed: %+v err=%v", archived, err)
	}
	if _, err := st.CreateVocabularySetVersion(ctx, created.Set.ID, store.VocabularySetVersionCreateInput{
		ExpectedCurrentVersionID: v2.Set.CurrentVersionID,
		SourceImportID:           imp.ID, DefaultRepetitions: 1,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	}); !errors.Is(err, store.ErrVocabularySetArchived) {
		t.Fatalf("version on archived set err = %v", err)
	}
	visible, err := st.ListVocabularySets(ctx, false)
	if err != nil || len(visible) != 0 {
		t.Fatalf("archived set leaked into default list: %+v err=%v", visible, err)
	}
	all, err := st.ListVocabularySets(ctx, true)
	if err != nil || len(all) != 1 || all[0].ArchivedAtMs == nil {
		t.Fatalf("archived set missing from includeArchived: %+v err=%v", all, err)
	}

	// Duplicate copies the selected immutable version, including old v1
	// selections, into a new independent set while reusing import rows.
	dup, err := st.DuplicateVocabularySet(ctx, created.Set.ID, "Library Copy", created.Set.CurrentVersionID, "duplicate-set-0001")
	if err != nil {
		t.Fatal(err)
	}
	if dup.Set.ID == created.Set.ID || dup.Set.Name != "Library Copy" || dup.Set.VersionNo != 1 ||
		dup.Set.SourceImportID != imp.ID || dup.Set.DefaultRepetitions != 2 ||
		dup.Set.TotalAttempts != 5 || len(dup.Versions) != 1 || len(dup.Versions[0].Selections) != 2 {
		t.Fatalf("duplicate set wrong: %+v", dup)
	}
	if dup.Set.ArchivedAtMs != nil {
		t.Fatalf("duplicate inherited archive state: %+v", dup.Set)
	}
	if _, err := st.RenameVocabularySet(ctx, dup.Set.ID, "Copy Renamed"); err != nil {
		t.Fatal(err)
	}
	original, err := st.GetVocabularySet(ctx, created.Set.ID)
	if err != nil || original.Set.Name != "Library B" {
		t.Fatalf("duplicate rename altered source set: %+v err=%v", original.Set, err)
	}
	// Name duplicates are allowed.
	if _, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Copy Renamed", SourceImportID: imp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	}); err != nil {
		t.Fatalf("duplicate display name rejected: %v", err)
	}
}

func TestVocabularyIdentityConflictsAcrossSets(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	impA, err := st.SaveVocabularyImport(ctx, "a.csv", "sha-a", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "A"},
	})
	if err != nil {
		t.Fatal(err)
	}
	setA, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Set A", SourceImportID: impA.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	impSame, err := st.SaveVocabularyImport(ctx, "same.csv", "sha-same", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "A"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Set A again", SourceImportID: impSame.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	}); err != nil {
		t.Fatalf("same sign/labels across sets rejected: %v", err)
	}

	impConflict, err := st.SaveVocabularyImport(ctx, "conflict.csv", "sha-conflict", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "ख", LabelEn: "A2"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Conflicting", SourceImportID: impConflict.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if !errors.Is(err, store.ErrVocabularyIdentityConflict) {
		t.Fatalf("conflicting labels across sets err = %v", err)
	}
	conflicts, err := st.VocabularyIdentityConflicts(ctx, []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "ख", LabelEn: "A2"},
	}, "")
	if err != nil || len(conflicts) == 0 {
		t.Fatalf("conflict report empty: %+v err=%v", conflicts, err)
	}
	foundA := false
	for _, c := range conflicts {
		if c.SetID == setA.Set.ID && c.SignID == "S1" {
			foundA = true
		}
	}
	if !foundA {
		t.Fatalf("conflict report missing set A: %+v", conflicts)
	}
	// Excluding the target set ignores that set's prior versions.
	excluded, err := st.VocabularyIdentityConflicts(ctx, []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "ख", LabelEn: "A2"},
	}, setA.Set.ID)
	if err != nil {
		t.Fatal(err)
	}
	// The same-label set still exists, so only conflict entry for set A is excluded.
	for _, c := range excluded {
		if c.SetID == setA.Set.ID {
			t.Fatalf("target set was not excluded: %+v", excluded)
		}
	}
}

func TestSetVersionMayChangeImportedLabelsAgainstOwnHistory(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp1, _ := st.SaveVocabularyImport(ctx, "v1.csv", "sha-v1", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "A"},
	})
	set, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Changing", SourceImportID: imp1.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	imp2, _ := st.SaveVocabularyImport(ctx, "v2.csv", "sha-v2", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "ख", LabelEn: "A2"},
	})
	v2, err := st.CreateVocabularySetVersion(ctx, set.Set.ID, store.VocabularySetVersionCreateInput{
		ExpectedCurrentVersionID: set.Set.CurrentVersionID,
		SourceImportID:           imp2.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatalf("own-set label update rejected: %v", err)
	}
	if v2.Set.VersionNo != 2 || v2.Set.SourceImportID != imp2.ID || v2.Set.SourceName != "v2.csv" {
		t.Fatalf("new version did not reference new import: %+v", v2.Set)
	}
	if len(v2.Versions) != 2 || v2.Versions[0].SourceImportID != imp1.ID || v2.Versions[1].SourceImportID != imp2.ID {
		t.Fatalf("version import provenance history mutated: %+v", v2.Versions)
	}
	// A different set matching the current version's labels is allowed.
	imp3, _ := st.SaveVocabularyImport(ctx, "v3.csv", "sha-v3", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "ख", LabelEn: "A2"},
	})
	if _, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Matching current", SourceImportID: imp3.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	}); err != nil {
		t.Fatalf("new set matching current labels rejected (old version must not conflict): %v", err)
	}
}

func TestDuplicateOlderVersionValidatesAgainstCurrentSets(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	impV1, err := st.SaveVocabularyImport(ctx, "old.csv", "sha-old", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "A"},
	})
	if err != nil {
		t.Fatal(err)
	}
	setA, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Evolving", SourceImportID: impV1.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	oldVersionID := setA.Set.CurrentVersionID
	impV2, err := st.SaveVocabularyImport(ctx, "new.csv", "sha-new", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "ख", LabelEn: "A2"},
	})
	if err != nil {
		t.Fatal(err)
	}
	v2, err := st.CreateVocabularySetVersion(ctx, setA.Set.ID, store.VocabularySetVersionCreateInput{
		ExpectedCurrentVersionID: oldVersionID,
		SourceImportID:           impV2.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	// A second set's current version matches set A's current labels, so it is
	// the cross-set witness even if the source set were excluded.
	impB, err := st.SaveVocabularyImport(ctx, "peer.csv", "sha-peer", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "ख", LabelEn: "A2"},
	})
	if err != nil {
		t.Fatal(err)
	}
	setB, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Current Peer", SourceImportID: impB.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatalf("matching current set rejected: %v", err)
	}
	_, err = st.DuplicateVocabularySet(ctx, setA.Set.ID, "Stale Copy", oldVersionID, "dup-older-0001")
	if !errors.Is(err, store.ErrVocabularyIdentityConflict) {
		t.Fatalf("duplicate of older version with changed labels err = %v, want identity conflict", err)
	}
	var conflictErr *store.VocabularyIdentityConflictError
	if !errors.As(err, &conflictErr) {
		t.Fatalf("duplicate conflict error type = %T", err)
	}
	foundPeer := false
	for _, c := range conflictErr.Conflicts {
		if c.SetID == setB.Set.ID && c.SignID == "S1" {
			foundPeer = true
		}
	}
	if !foundPeer {
		t.Fatalf("conflict report missing current peer set %s: %+v", setB.Set.ID, conflictErr.Conflicts)
	}
	sets, err := st.ListVocabularySets(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(sets) != 2 {
		t.Fatalf("failed duplicate created a set: sets=%d, want 2", len(sets))
	}
	// Duplicating the current version still succeeds.
	dup, err := st.DuplicateVocabularySet(ctx, setA.Set.ID, "Current Copy", v2.Set.CurrentVersionID, "dup-current-0001")
	if err != nil {
		t.Fatalf("duplicate of current version rejected: %v", err)
	}
	if dup.Set.Name != "Current Copy" || dup.Set.VersionNo != 1 || len(dup.Versions) != 1 ||
		dup.Versions[0].SourceImportID != impV2.ID {
		t.Fatalf("duplicate of current version wrong: %+v", dup)
	}
}

func TestCanonicalDuplicateSignIDWithConflictingLabelsRejectedWithinSelection(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp, err := st.SaveVocabularyImport(ctx, "unicode.csv", "sha-unicode", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "\u00e9", LabelNe: "क", LabelEn: "A"},
		{Ordinal: 2, SignID: "e\u0301", LabelNe: "ख", LabelEn: "B"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Canonical Duplicate", SourceImportID: imp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}, {Ordinal: 2}},
	})
	if !errors.Is(err, store.ErrVocabularyIdentityConflict) {
		t.Fatalf("create with inconsistent canonical duplicate sign IDs err = %v, want identity conflict", err)
	}
	baseImp, err := st.SaveVocabularyImport(ctx, "base.csv", "sha-base", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S9", LabelNe: "ग", LabelEn: "C"},
	})
	if err != nil {
		t.Fatal(err)
	}
	base, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Base Version", SourceImportID: baseImp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateVocabularySetVersion(ctx, base.Set.ID, store.VocabularySetVersionCreateInput{
		ExpectedCurrentVersionID: base.Set.CurrentVersionID,
		SourceImportID:           imp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}, {Ordinal: 2}},
	})
	if !errors.Is(err, store.ErrVocabularyIdentityConflict) {
		t.Fatalf("new version with inconsistent canonical duplicate sign IDs err = %v, want identity conflict", err)
	}
}

func TestVersionedCollectionStartPinsAndSnapshots(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp, err := st.SaveVocabularyImport(ctx, "set.csv", "sha-set", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "A", Repetitions: 4},
		{Ordinal: 2, SignID: "S2", LabelNe: "ख", LabelEn: "B"},
		{Ordinal: 3, SignID: "S3", LabelNe: "ग", LabelEn: "C", Repetitions: 4},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Keep a legacy active config around to prove versioned starts never mutate it.
	if _, err := st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID, Ordinals: []int{2}}); err != nil {
		t.Fatal(err)
	}
	set, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Set Start", SourceImportID: imp.ID, DefaultRepetitions: 3,
		Selections: []store.VocabularySetSelection{
			{Ordinal: 1, RepetitionOverride: ptrInt(5)},
			{Ordinal: 2},
			{Ordinal: 3},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	startIn := store.CollectionStartInput{
		ClientRequestID:        "ver-start-0001",
		ParticipantName:        "Start Volunteer",
		VocabularySetVersionID: set.Set.CurrentVersionID,
		Permissions:            store.ConsentInput{Version: "external-v1", ScopeTraining: true, ScopeRetention: true},
	}
	detail, participant, err := st.StartCollection(ctx, startIn)
	if err != nil {
		t.Fatal(err)
	}
	if participant.Code != "NSL01" || detail.VocabularyImportID != imp.ID {
		t.Fatalf("versioned start identity/import wrong: participant=%+v detail=%+v", participant, detail)
	}
	if detail.TargetRepetitions != 3 {
		t.Fatalf("session target repetitions = %d, want version default 3", detail.TargetRepetitions)
	}
	labels := detail.Labels
	if len(labels) != 3 {
		t.Fatalf("versioned snapshot labels = %+v", labels)
	}
	// Precedence: selection override 5 > row repetition 4 > default 3.
	if labels[0].Repetitions != 5 || labels[1].Repetitions != 3 || labels[2].Repetitions != 4 {
		t.Fatalf("effective repetitions wrong: %+v", labels)
	}
	orig := detail.VocabularyOrigin
	if orig == nil || orig.Kind != "set" || orig.VocabularySetID != set.Set.ID ||
		orig.VocabularySetName != "Set Start" || orig.VocabularySetVersionID != set.Set.CurrentVersionID ||
		orig.VocabularySetVersion != 1 || orig.VocabularyImportID != imp.ID ||
		orig.VocabularySourceName != "set.csv" || orig.SnapshotLabelCount != 3 || orig.ImportCreatedAtMs == nil {
		t.Fatalf("set origin wrong: %+v", orig)
	}
	cfg, err := st.CollectionConfig(ctx)
	if err != nil || cfg.ImportID != imp.ID || len(cfg.Ordinals) != 1 || cfg.Ordinals[0] != 2 {
		t.Fatalf("versioned start mutated legacy activeConfig: %+v err=%v", cfg, err)
	}
	// Immutable snapshot unaffected by later version creation.
	if _, err := st.CreateVocabularySetVersion(ctx, set.Set.ID, store.VocabularySetVersionCreateInput{
		ExpectedCurrentVersionID: set.Set.CurrentVersionID,
		SourceImportID:           imp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 2}},
	}); err != nil {
		t.Fatal(err)
	}
	labelsAfter, _ := st.SessionLabels(ctx, detail.ID)
	if len(labelsAfter) != 3 || labelsAfter[0].Repetitions != 5 {
		t.Fatalf("session snapshot changed after set version update: %+v", labelsAfter)
	}
	// Stale version rejected explicitly.
	_, _, err = st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "ver-start-0002", ParticipantID: participant.ID,
		VocabularySetVersionID: set.Set.CurrentVersionID,
		Permissions:            store.ConsentInput{Version: "external-v1", ScopeTraining: true},
	})
	if !errors.Is(err, store.ErrVocabularySetVersionNotCurrent) {
		t.Fatalf("stale version start err = %v", err)
	}
	if _, err := st.ArchiveVocabularySet(ctx, set.Set.ID); err != nil {
		t.Fatal(err)
	}
	current, _ := st.GetVocabularySet(ctx, set.Set.ID)
	_, _, err = st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "ver-start-0003", ParticipantID: participant.ID,
		VocabularySetVersionID: current.Set.CurrentVersionID,
		Permissions:            store.ConsentInput{Version: "external-v1", ScopeTraining: true},
	})
	if !errors.Is(err, store.ErrVocabularySetArchived) {
		t.Fatalf("archived version start err = %v", err)
	}
	// Retry of the original start remains idempotent even though v1 is now
	// both stale and archived.
	replay, participant2, err := st.StartCollection(ctx, startIn)
	if err != nil || replay.ID != detail.ID || participant2.ID != participant.ID {
		t.Fatalf("idempotent replay failed after archive/version change: %+v err=%v", replay.ID, err)
	}
	// The rejected starts must not have created participants/sessions.
	sessions, _ := st.ListSessions(ctx, "", 50)
	if len(sessions) != 1 {
		t.Fatalf("rejected starts created sessions: %d", len(sessions))
	}
}

func TestLegacyStartRemainsUnchangedAndOriginDoesNotGuessSetName(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	if _, err := st.SaveCollectionConfig(ctx, store.CollectionConfig{
		ImportID: imp.ID, Ordinals: []int{1, 3}, PerLabelReps: map[string]int{"3": 5},
	}); err != nil {
		t.Fatal(err)
	}
	// A mutable library set for the same import must not be guessed as origin.
	if _, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Renamed Library Set", SourceImportID: imp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}, {Ordinal: 2}, {Ordinal: 3}},
	}); err != nil {
		t.Fatal(err)
	}
	detail, _, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "legacy-start-0001", ParticipantName: "Legacy",
		Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Labels) != 2 || detail.Labels[0].Ordinal != 1 || detail.Labels[1].Ordinal != 3 ||
		detail.Labels[1].Repetitions != 5 {
		t.Fatalf("legacy labels changed: %+v", detail.Labels)
	}
	orig := detail.VocabularyOrigin
	if orig == nil || orig.Kind != "legacy" || orig.VocabularyImportID != imp.ID ||
		orig.VocabularySourceName != "v.csv" || orig.SnapshotLabelCount != 2 {
		t.Fatalf("legacy origin wrong: %+v", orig)
	}
	if orig.VocabularySetID != "" || orig.VocabularySetName != "" || orig.VocabularySetVersionID != "" ||
		orig.VocabularySetVersion != 0 {
		t.Fatalf("legacy origin guessed set fields: %+v", orig)
	}
	var origins int
	if err := st.DB().QueryRow(`SELECT COUNT(*) FROM session_vocabulary_origins WHERE session_id=?`, detail.ID).Scan(&origins); err != nil {
		t.Fatal(err)
	}
	if origins != 0 {
		t.Fatalf("legacy start wrote %d set origins", origins)
	}
}

func TestParticipantCollectionHistoryGroupsSetsAndLegacyImports(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp, err := st.SaveVocabularyImport(ctx, "history.csv", "sha-history", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "A"},
	})
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.CreateParticipant(ctx, "", "History Volunteer")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	// Legacy session: no explicit set origin.
	if _, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID, TargetRepetitions: 2}); err != nil {
		t.Fatal(err)
	}
	setA, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "History Set A", SourceImportID: imp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, rid := range []string{"hist-set-a-1", "hist-set-a-2"} {
		if _, _, err := st.StartCollection(ctx, store.CollectionStartInput{
			ClientRequestID: rid, ParticipantID: p.ID, VocabularySetVersionID: setA.Set.CurrentVersionID,
			Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
		}); err != nil {
			t.Fatal(err)
		}
	}
	impB, _ := st.SaveVocabularyImport(ctx, "history-b.csv", "sha-history-b", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S2", LabelNe: "ख", LabelEn: "B"},
	})
	setB, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "History Set B", SourceImportID: impB.ID, DefaultRepetitions: 1,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "hist-set-b-1", ParticipantID: p.ID, VocabularySetVersionID: setB.Set.CurrentVersionID,
		Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.ArchiveVocabularySet(ctx, setB.Set.ID); err != nil {
		t.Fatal(err)
	}

	hist, err := st.ParticipantCollectionHistory(ctx, p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(hist.Sets) != 2 || len(hist.LegacyImports) != 1 {
		t.Fatalf("history grouping wrong: %+v", hist)
	}
	bySet := map[string]store.ParticipantCollectionSet{}
	for _, s := range hist.Sets {
		bySet[s.SetID] = s
	}
	if a := bySet[setA.Set.ID]; a.SetName != "History Set A" || a.SessionCount != 2 || a.Archived || a.LastSessionAtMs == nil {
		t.Fatalf("set A history wrong: %+v", a)
	}
	if b := bySet[setB.Set.ID]; b.SetName != "History Set B" || b.SessionCount != 1 || !b.Archived {
		t.Fatalf("set B history wrong: %+v", b)
	}
	legacy := hist.LegacyImports[0]
	if legacy.ImportID != imp.ID || legacy.SourceName != "history.csv" || legacy.SessionCount != 1 || legacy.LastSessionAtMs == nil {
		t.Fatalf("legacy history wrong: %+v", legacy)
	}
	if _, err := st.ParticipantCollectionHistory(ctx, "par_missing"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("unknown participant history err = %v", err)
	}
}

func TestListSessionsPageFiltersParticipantAndSet(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	p, _ := st.CreateParticipant(ctx, "", "Sessions Volunteer")
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	legacy, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID, TargetRepetitions: 2})
	if err != nil {
		t.Fatal(err)
	}
	other, _ := st.CreateParticipant(ctx, "", "Other")
	if _, err := st.CreateConsent(ctx, other.ID, store.ConsentInput{Version: "v1", ScopeTraining: true}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: other.ID, VocabularyImportID: imp.ID, TargetRepetitions: 2}); err != nil {
		t.Fatal(err)
	}
	set, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Page Set", SourceImportID: imp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	setSession, _, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "page-set-start", ParticipantID: p.ID, VocabularySetVersionID: set.Set.CurrentVersionID,
		Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
	})
	if err != nil {
		t.Fatal(err)
	}

	all, total, err := st.ListSessionsPage(ctx, store.SessionListFilter{ParticipantID: p.ID, Limit: 10})
	if err != nil || total != 2 || len(all) != 2 {
		t.Fatalf("participant filter wrong: len=%d total=%d err=%v", len(all), total, err)
	}
	bySet, total, err := st.ListSessionsPage(ctx, store.SessionListFilter{VocabularySetID: set.Set.ID, Limit: 10})
	if err != nil || total != 1 || len(bySet) != 1 || bySet[0].ID != setSession.ID {
		t.Fatalf("set filter wrong: %+v total=%d err=%v", bySet, total, err)
	}
	if bySet[0].VocabularyOrigin == nil || bySet[0].VocabularyOrigin.Kind != "set" {
		t.Fatalf("filtered session origin missing: %+v", bySet[0].VocabularyOrigin)
	}
	legacyList, total, err := st.ListSessionsPage(ctx, store.SessionListFilter{ParticipantID: p.ID, Limit: 1, Offset: 1})
	if err != nil || total != 2 || len(legacyList) != 1 {
		t.Fatalf("pagination wrong: len=%d total=%d err=%v", len(legacyList), total, err)
	}
	_ = legacy
}

func TestExplorerVocabularySetFilterIsOptIn(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	p, _ := st.CreateParticipant(ctx, "", "Explorer Volunteer")
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	legacy, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID, TargetRepetitions: 2})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: legacy.ID, Kind: "source", RelPath: "sessions/" + legacy.ID + "/source/source.webm",
		DurationMs: ptrInt64(5000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	set, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Explorer Set", SourceImportID: imp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	setSession, _, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "explorer-set-start", ParticipantID: p.ID, VocabularySetVersionID: set.Set.CurrentVersionID,
		Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: setSession.ID, Kind: "source", RelPath: "sessions/" + setSession.ID + "/source/source.webm",
		DurationMs: ptrInt64(5000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	_, items, total, err := st.Explorer(ctx, store.ExplorerQuery{Category: "originals", Group: "session", Limit: 50})
	if err != nil || total != 2 || len(items) != 2 {
		t.Fatalf("unfiltered originals wrong: items=%d total=%d err=%v", len(items), total, err)
	}
	_, items, total, err = st.Explorer(ctx, store.ExplorerQuery{
		Category: "originals", Group: "session", VocabularySetID: set.Set.ID, Limit: 50,
	})
	if err != nil || total != 1 || len(items) != 1 || items[0].SessionID != setSession.ID {
		t.Fatalf("filtered originals wrong: %+v total=%d err=%v", items, total, err)
	}
	if _, _, _, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "originals", Group: "session", VocabularySetID: string(make([]byte, 201)), Limit: 50,
	}); !errors.Is(err, store.ErrExplorerQuery) {
		t.Fatalf("long vocabularySetId err = %v", err)
	}
}

func TestExportCandidatesVocabularySetFilterIsOptIn(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	p, err := st.CreateParticipant(ctx, "", "Export Volunteer")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	legacy, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID, TargetRepetitions: 2})
	if err != nil {
		t.Fatal(err)
	}
	reviewTestSample(t, st, legacy.ID, "legacy-event")
	set, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Export Set", SourceImportID: imp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	setSession, _, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "export-set-start", ParticipantID: p.ID, VocabularySetVersionID: set.Set.CurrentVersionID,
		Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	reviewTestSample(t, st, setSession.ID, "set-event")

	rows, _, err := st.ExportCandidates(ctx, store.ExportFilters{})
	if err != nil || len(rows) != 2 {
		t.Fatalf("unfiltered export candidates wrong: rows=%d err=%v", len(rows), err)
	}
	filtered, _, err := st.ExportCandidates(ctx, store.ExportFilters{VocabularySetIDs: []string{set.Set.ID}})
	if err != nil || len(filtered) != 1 || filtered[0].SessionID != setSession.ID {
		t.Fatalf("filtered export candidates wrong: %+v err=%v", filtered, err)
	}
	none, _, err := st.ExportCandidates(ctx, store.ExportFilters{VocabularySetIDs: []string{"vset_unknown"}})
	if err != nil || len(none) != 0 {
		t.Fatalf("unknown set filter leaked legacy sessions: rows=%d err=%v", len(none), err)
	}
}

func reviewTestSample(t *testing.T, st *store.Store, sessionID, eventID string) {
	t.Helper()
	ctx := context.Background()
	if _, err := st.StartSession(ctx, sessionID); err != nil {
		t.Fatal(err)
	}
	label, rep := 1, 1
	media := int64(1000)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sessionID, Seq: 1, ClientEventID: eventID, Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	samples, _, err := st.ListSamples(ctx, sessionID, "", "", 10, 0)
	if err != nil || len(samples) != 1 {
		t.Fatalf("sample fixture: %+v err=%v", samples, err)
	}
	dur := int64(9000)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sessionID, Kind: "source", RelPath: "sessions/" + sessionID + "/source/source.webm",
		DurationMs: &dur, Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	start, end := int64(0), int64(1000)
	d, err := st.UpdateSample(ctx, samples[0].ID, store.SampleUpdate{ExpectedVersion: 1, StartMs: &start, EndMs: &end})
	if err != nil {
		t.Fatal(err)
	}
	state := "reviewed"
	if _, err := st.UpdateSample(ctx, samples[0].ID, store.SampleUpdate{ExpectedVersion: d.Version, State: &state}); err != nil {
		t.Fatal(err)
	}
}
