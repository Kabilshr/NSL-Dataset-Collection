package store_test

import (
	"context"
	"path/filepath"
	"sync"
	"testing"

	"nslcollector/internal/store"
)

func newStore(t *testing.T) (*store.Store, string) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureDefaultVolume(context.Background(), dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	return st, dir
}

func seededImport(t *testing.T, st *store.Store) store.VocabularyImport {
	t.Helper()
	imp, err := st.SaveVocabularyImport(context.Background(), "v.csv", "s", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "घर", LabelEn: "House"},
		{Ordinal: 2, SignID: "S2", LabelNe: "खाना", LabelEn: "Food"},
		{Ordinal: 3, SignID: "S3", LabelNe: "पानी", LabelEn: "Water"},
	})
	if err != nil {
		t.Fatal(err)
	}
	return imp
}

func TestSequentialParticipantCodes(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	codes := map[string]bool{}
	last := ""
	for i := 0; i < 100; i++ {
		p, err := st.CreateParticipant(ctx, "", "")
		if err != nil {
			t.Fatal(err)
		}
		if codes[p.Code] {
			t.Fatalf("duplicate code %s", p.Code)
		}
		codes[p.Code] = true
		last = p.Code
	}
	if last != "NSL100" {
		t.Fatalf("expected NSL100 as the 100th code, got %s", last)
	}
	if codes["NSL01"] == false || codes["NSL99"] == false {
		t.Fatalf("expected NSL01..NSL99 to be allocated, got %v", codes)
	}
}

func TestConcurrentParticipantAllocation(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	const n = 8
	var wg sync.WaitGroup
	codes := make(chan string, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			p, err := st.CreateParticipant(ctx, "", "")
			if err != nil {
				t.Error(err)
				return
			}
			codes <- p.Code
		}()
	}
	wg.Wait()
	close(codes)
	seen := map[string]bool{}
	for code := range codes {
		if seen[code] {
			t.Fatalf("duplicate code under concurrency: %s", code)
		}
		seen[code] = true
	}
	if len(seen) != n {
		t.Fatalf("allocated %d unique codes, want %d", len(seen), n)
	}
}

func TestParticipantCodePersistsAcrossRestart(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.CreateParticipant(context.Background(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	st.Close()

	reopened, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	next, err := reopened.CreateParticipant(context.Background(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	if next.Code == p.Code {
		t.Fatalf("restart reused code %s", next.Code)
	}
	want := store.GenerateParticipantCode(numOf(p.Code))
	if next.Code != want {
		t.Fatalf("after restart expected %s, got %s", want, next.Code)
	}
}

func numOf(code string) int {
	n := 0
	for _, r := range code[3:] {
		if r < '0' || r > '9' {
			continue
		}
		n = n*10 + int(r-'0')
	}
	return n
}

func TestReservedParticipantIsIdempotentAndAbandonedIDsAreKept(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	first, created, err := st.ReserveParticipant(ctx, "req-aaaa-bbbb")
	if err != nil || created {
		t.Fatalf("first reserve: created=%v err=%v", created, err)
	}
	again, created, err := st.ReserveParticipant(ctx, "req-aaaa-bbbb")
	if err != nil || !created {
		t.Fatalf("replay must report existing: created=%v err=%v", created, err)
	}
	if again.ID != first.ID || again.Code != first.Code {
		t.Fatalf("reservation replay changed identity: %+v vs %+v", again, first)
	}
	other, _, err := st.ReserveParticipant(ctx, "req-cccc-dddd")
	if err != nil {
		t.Fatal(err)
	}
	if other.Code == first.Code {
		t.Fatal("different request ids must not share a code")
	}
	// The abandoned reservation keeps its ID forever (no recycling).
	if first.Code == "" {
		t.Fatal("reserved code must persist")
	}
}

func TestStartCollectionAtomicallyCreatesParticipantConsentAndSession(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	if _, err := st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID, Ordinals: []int{1, 3}}); err != nil {
		t.Fatal(err)
	}
	detail, participant, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "start-1",
		ParticipantName: "राम बहादुर",
		Permissions:     store.ConsentInput{Version: "external-v1", ScopeTraining: true, ScopeRetention: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if participant.Code != "NSL01" || participant.Name != "राम बहादुर" {
		t.Fatalf("participant wrong: %+v", participant)
	}
	labels, _ := st.SessionLabels(ctx, detail.ID)
	if len(labels) != 2 || labels[0].Ordinal != 1 || labels[1].Ordinal != 3 {
		t.Fatalf("selected ordinals lost: %+v", labels)
	}
	consent, err := st.ActiveConsent(ctx, participant.ID)
	if err != nil || !consent.ScopeTraining || !consent.ScopeRetention {
		t.Fatalf("attested consent missing: %+v err=%v", consent, err)
	}
	// Replay must return the same session without duplicates.
	replay, participant2, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "start-1",
		Permissions:     store.ConsentInput{Version: "external-v1", ScopeTraining: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if replay.ID != detail.ID || participant2.ID != participant.ID {
		t.Fatalf("replay mismatch: %+v vs %+v", replay.ID, detail.ID)
	}
	sessions, _ := st.ListSessions(ctx, "", 50)
	if len(sessions) != 1 {
		t.Fatalf("replay created extra sessions: %d", len(sessions))
	}
}

func TestStartCollectionRequiresTrainingConfirmation(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID})
	if _, _, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "start-2",
		ParticipantName: "x",
	}); err == nil {
		t.Fatal("missing training confirmation must be rejected")
	}
}

func TestReturningVolunteerKeepsCodeAndGainsSession(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID})
	first, p1, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "s-1", ParticipantName: "A", Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	second, p2, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "s-2", ParticipantID: p1.ID, Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if p2.Code != p1.Code || p2.ID != p1.ID {
		t.Fatalf("returning volunteer identity changed: %+v vs %+v", p2, p1)
	}
	if second.ID == first.ID {
		t.Fatal("returning volunteer must get a new session")
	}
	if _, err := st.CreateParticipant(ctx, "", ""); err != nil {
		t.Fatal(err)
	}
	next, _ := st.CreateParticipant(ctx, "", "")
	if next.Code == p1.Code {
		t.Fatalf("participant counter must not reset after sessions: %s", next.Code)
	}
}

func TestCollectionConfigPersistsAcrossRestart(t *testing.T) {
	dir := t.TempDir()
	st, _ := store.Open(filepath.Join(dir, "nsl.db"))
	ctx := context.Background()
	imp := seededImport(t, st)
	if _, err := st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID, Ordinals: []int{2}, PerLabelReps: map[string]int{"2": 3}}); err != nil {
		t.Fatal(err)
	}
	st.Close()
	reopened, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	cfg, err := reopened.CollectionConfig(ctx)
	if err != nil || cfg.ImportID != imp.ID || len(cfg.Ordinals) != 1 || cfg.PerLabelReps["2"] != 3 {
		t.Fatalf("config lost across restart: %+v err=%v", cfg, err)
	}
}

func TestSessionSnapshotUnaffectedByConfigChange(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	if _, err := st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID}); err != nil {
		t.Fatal(err)
	}
	detail, _, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "c-1", ParticipantName: "A", Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Change the active config afterwards.
	if _, err := st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID, Ordinals: []int{3}, PerLabelReps: map[string]int{"3": 5}}); err != nil {
		t.Fatal(err)
	}
	labels, _ := st.SessionLabels(ctx, detail.ID)
	if len(labels) != 3 {
		t.Fatalf("existing session snapshot mutated: %+v", labels)
	}
}
