package store_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"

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
		ClientRequestID: "start-0001",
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
		ClientRequestID: "start-0001",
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

func TestStartCollectionAbortsOnConsentReadFailure(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	if _, err := st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID}); err != nil {
		t.Fatal(err)
	}
	p, err := st.CreateParticipant(ctx, "", "Consent Read Volunteer")
	if err != nil {
		t.Fatal(err)
	}
	// A legacy/corrupt row whose integer column stores non-numeric text makes
	// ActiveConsent fail during Scan with a non-ErrNoRows error while inserts
	// still accept valid values.
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO consents(id, participant_id, version, granted_at_ms, revoked_at_ms, revoke_reason, scope_training, scope_retention, scope_sharing, retention_until_ms, document_sha256)
		 VALUES('con_corrupt', ?, 'v0', 1, NULL, '', 'not-an-integer', 0, 0, NULL, '')`, p.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.ActiveConsent(ctx, p.ID); err == nil || errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("fixture consent read error = %v, want non-ErrNoRows failure", err)
	}
	_, _, err = st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "consent-read-failure-0001",
		ParticipantID:   p.ID,
		Permissions:     store.ConsentInput{Version: "v1", ScopeTraining: true},
	})
	if err == nil {
		t.Fatal("start succeeded despite unreadable consent record")
	}
	sessions, total, err := st.ListSessionsPage(ctx, store.SessionListFilter{ParticipantID: p.ID, Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if total != 0 || len(sessions) != 0 {
		t.Fatalf("consent read failure still created sessions: total=%d sessions=%+v", total, sessions)
	}
	var consents int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM consents WHERE participant_id=?`, p.ID).Scan(&consents); err != nil {
		t.Fatal(err)
	}
	if consents != 1 {
		t.Fatalf("consent read failure inserted a new attestation: consents=%d, want 1", consents)
	}
}

func TestStartCollectionRequiresTrainingConfirmation(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID})
	if _, _, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "start-0002",
		ParticipantName: "x",
	}); err == nil {
		t.Fatal("missing training confirmation must be rejected")
	}
}

func TestStartCollectionRejectsMalformedRequestFieldsWithoutPersisting(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	if _, err := st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID}); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name string
		in   store.CollectionStartInput
	}{
		{
			name: "empty request id",
			in: store.CollectionStartInput{
				ParticipantName: "Invalid Start",
				Permissions:     store.ConsentInput{Version: "external-v1", ScopeTraining: true},
			},
		},
		{
			name: "short request id",
			in: store.CollectionStartInput{
				ClientRequestID: "1234567",
				ParticipantName: "Invalid Start",
				Permissions:     store.ConsentInput{Version: "external-v1", ScopeTraining: true},
			},
		},
		{
			name: "empty consent version",
			in: store.CollectionStartInput{
				ClientRequestID: "valid-start-0001",
				ParticipantName: "Invalid Start",
				Permissions:     store.ConsentInput{Version: "", ScopeTraining: true},
			},
		},
		{
			name: "whitespace consent version",
			in: store.CollectionStartInput{
				ClientRequestID: "valid-start-0002",
				ParticipantName: "Invalid Start",
				Permissions:     store.ConsentInput{Version: "   ", ScopeTraining: true},
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := st.StartCollection(ctx, tc.in); err == nil {
				t.Fatal("malformed start must be rejected")
			}
			var participants, sessions, consents int
			for _, q := range []struct {
				query string
				dst   *int
			}{
				{`SELECT COUNT(*) FROM participants`, &participants},
				{`SELECT COUNT(*) FROM sessions`, &sessions},
				{`SELECT COUNT(*) FROM consents`, &consents},
			} {
				if err := st.DB().QueryRowContext(ctx, q.query).Scan(q.dst); err != nil {
					t.Fatal(err)
				}
			}
			if participants != 0 || sessions != 0 || consents != 0 {
				t.Fatalf("malformed start persisted state: participants=%d sessions=%d consents=%d",
					participants, sessions, consents)
			}
		})
	}
}

func TestStartCollectionMalformedRequestLeavesExistingConsentUntouched(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	if _, err := st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID}); err != nil {
		t.Fatal(err)
	}
	p, err := st.CreateParticipant(ctx, "", "Existing Volunteer")
	if err != nil {
		t.Fatal(err)
	}
	existing, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{
		Version: "external-v1", ScopeTraining: true, ScopeRetention: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name string
		in   store.CollectionStartInput
	}{
		{
			name: "short request id",
			in: store.CollectionStartInput{
				ClientRequestID: "1234567", ParticipantID: p.ID,
				Permissions: store.ConsentInput{Version: "external-v1", ScopeTraining: true},
			},
		},
		{
			name: "empty consent version",
			in: store.CollectionStartInput{
				ClientRequestID: "valid-start-0003", ParticipantID: p.ID,
				Permissions: store.ConsentInput{Version: "", ScopeTraining: true},
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := st.StartCollection(ctx, tc.in); err == nil {
				t.Fatal("malformed start must be rejected")
			}
			var sessions, consents int
			if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE participant_id=?`, p.ID).Scan(&sessions); err != nil {
				t.Fatal(err)
			}
			if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM consents WHERE participant_id=?`, p.ID).Scan(&consents); err != nil {
				t.Fatal(err)
			}
			if sessions != 0 || consents != 1 {
				t.Fatalf("malformed start changed persisted state: sessions=%d consents=%d", sessions, consents)
			}
			got, err := st.ActiveConsent(ctx, p.ID)
			if err != nil || got.ID != existing.ID || got.Version != "external-v1" {
				t.Fatalf("existing consent changed: %+v err=%v", got, err)
			}
		})
	}
}

func TestReturningVolunteerKeepsCodeAndGainsSession(t *testing.T) {
	st, _ := newStore(t)
	ctx := context.Background()
	imp := seededImport(t, st)
	st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID})
	first, p1, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "start-0003", ParticipantName: "A", Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	second, p2, err := st.StartCollection(ctx, store.CollectionStartInput{
		ClientRequestID: "start-0004", ParticipantID: p1.ID, Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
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
		ClientRequestID: "snap-0001", ParticipantName: "A", Permissions: store.ConsentInput{Version: "v1", ScopeTraining: true},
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

// With a single pooled connection, a start transaction that reads consent or
// legacy vocabulary rows through s.db blocks forever waiting for a second
// connection. Concurrent starts must still complete atomically inside their
// own transaction.
func TestConcurrentStartCollectionCompletesWithSingleConnection(t *testing.T) {
	st, _ := newStore(t)
	st.DB().SetMaxOpenConns(1)
	st.DB().SetMaxIdleConns(1)
	ctx := context.Background()
	imp := seededImport(t, st)
	if _, err := st.SaveCollectionConfig(ctx, store.CollectionConfig{ImportID: imp.ID, Ordinals: []int{1, 3}}); err != nil {
		t.Fatal(err)
	}
	set, err := st.CreateVocabularySet(ctx, store.VocabularySetCreateInput{
		Name: "Pool Set", SourceImportID: imp.ID, DefaultRepetitions: 2,
		Selections: []store.VocabularySetSelection{{Ordinal: 2}},
	})
	if err != nil {
		t.Fatal(err)
	}
	const n = 4
	type startResult struct {
		detail      store.SessionDetail
		participant store.Participant
		err         error
	}
	results := make([]startResult, n)
	startCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			in := store.CollectionStartInput{
				ClientRequestID: fmt.Sprintf("pool-start-%04d", i),
				ParticipantName: fmt.Sprintf("Pool Volunteer %d", i),
				Permissions:     store.ConsentInput{Version: "v1", ScopeTraining: true},
			}
			if i%2 == 1 {
				in.VocabularySetVersionID = set.Set.CurrentVersionID
			}
			detail, participant, err := st.StartCollection(startCtx, in)
			results[i] = startResult{detail: detail, participant: participant, err: err}
		}(i)
	}
	wg.Wait()
	seenCodes := map[string]bool{}
	for i, res := range results {
		if res.err != nil {
			t.Fatalf("start %d failed: %v", i, res.err)
		}
		if res.participant.ID == "" || seenCodes[res.participant.Code] {
			t.Fatalf("start %d participant identity invalid or duplicated: %+v", i, res.participant)
		}
		seenCodes[res.participant.Code] = true
		labels, err := st.SessionLabels(ctx, res.detail.ID)
		if err != nil {
			t.Fatal(err)
		}
		if i%2 == 1 {
			if len(labels) != 1 || labels[0].Ordinal != 2 {
				t.Fatalf("versioned start %d snapshot wrong: %+v", i, labels)
			}
			if res.detail.VocabularyOrigin == nil || res.detail.VocabularyOrigin.Kind != "set" ||
				res.detail.VocabularyOrigin.VocabularySetVersionID != set.Set.CurrentVersionID {
				t.Fatalf("versioned start %d origin wrong: %+v", i, res.detail.VocabularyOrigin)
			}
		} else if len(labels) != 2 || labels[0].Ordinal != 1 || labels[1].Ordinal != 3 {
			t.Fatalf("legacy start %d snapshot wrong: %+v", i, labels)
		}
	}
	var sessions, consents, labels int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions`).Scan(&sessions); err != nil {
		t.Fatal(err)
	}
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM consents`).Scan(&consents); err != nil {
		t.Fatal(err)
	}
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM session_labels`).Scan(&labels); err != nil {
		t.Fatal(err)
	}
	if sessions != n || consents != n || labels != 6 {
		t.Fatalf("atomic starts left sessions=%d consents=%d labels=%d, want %d/%d/6", sessions, consents, labels, n, n)
	}
}
