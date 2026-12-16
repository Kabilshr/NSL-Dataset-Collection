package app

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nslcollector/internal/store"
)

func writeFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func sha(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// Export depends on copyRegisteredAsset accepting only bytes that still match
// the registered size and checksum. A tampered or truncated clip must fail the
// export instead of being published.
func TestCopyRegisteredAssetVerifiesRegistration(t *testing.T) {
	payload := []byte("synthetic clip bytes")
	rel := "sessions/smp_synthetic/clips/clip-v1.mp4"
	tests := []struct {
		name     string
		content  []byte
		checksum string
		bytes    int64
		wantErr  bool
	}{
		{
			name:     "matching size and checksum",
			content:  payload,
			checksum: sha(payload),
			bytes:    int64(len(payload)),
		},
		{
			name:     "tampered content with same size",
			content:  []byte("synthetic clap bytes"),
			checksum: sha(payload),
			bytes:    int64(len(payload)),
			wantErr:  true,
		},
		{
			name:     "size differs from registration",
			content:  payload,
			checksum: sha(payload),
			bytes:    int64(len(payload) + 1),
			wantErr:  true,
		},
		{
			name:     "missing checksum",
			content:  payload,
			checksum: "",
			bytes:    int64(len(payload)),
			wantErr:  true,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			writeFile(t, filepath.Join(root, filepath.FromSlash(rel)), tt.content)
			dst := filepath.Join(t.TempDir(), "export", "clip.mp4")
			asset := store.MediaAsset{RelPath: rel, Bytes: tt.bytes, SHA256: tt.checksum}
			err := copyRegisteredAsset(root, asset, dst)
			if tt.wantErr {
				if err == nil {
					t.Fatal("expected registration mismatch to fail the copy")
				}
				if _, statErr := os.Stat(dst); statErr == nil {
					t.Fatal("failed copy left a published destination")
				}
				return
			}
			if err != nil {
				t.Fatalf("copy: %v", err)
			}
			got, err := os.ReadFile(dst)
			if err != nil || string(got) != string(payload) {
				t.Fatalf("copied bytes differ: %v", err)
			}
		})
	}
}

// clipLandmarks keeps startMs <= tMs < endMs, rebases tMs and preserves the
// original source timestamps for provenance.
func TestClipLandmarksHalfOpenAndRebased(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "features.jsonl")
	out := filepath.Join(dir, "clip.jsonl")
	var feats []byte
	for _, tms := range []int{0, 500, 999, 1000, 1500, 1999, 2000} {
		line, _ := json.Marshal(map[string]any{
			"tMs":   tms,
			"hands": map[string]any{"left": []any{}},
		})
		feats = append(feats, append(line, '\n')...)
	}
	feats = append(feats, []byte("not-json\n")...)
	writeFile(t, src, feats)

	n, err := clipLandmarks(src, out, 1000, 2000)
	if err != nil {
		t.Fatal(err)
	}
	if n != 3 {
		t.Fatalf("kept %d frames, want 3", n)
	}
	f, err := os.Open(out)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var got []struct {
		TMs       int64 `json:"tMs"`
		SourceTMs int64 `json:"sourceTMs"`
		ClipStart int64 `json:"clipStartMs"`
	}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		var row struct {
			TMs       int64 `json:"tMs"`
			SourceTMs int64 `json:"sourceTMs"`
			ClipStart int64 `json:"clipStartMs"`
		}
		if err := json.Unmarshal(sc.Bytes(), &row); err != nil {
			t.Fatal(err)
		}
		got = append(got, struct {
			TMs       int64 `json:"tMs"`
			SourceTMs int64 `json:"sourceTMs"`
			ClipStart int64 `json:"clipStartMs"`
		}{row.TMs, row.SourceTMs, row.ClipStart})
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	want := []struct{ tMs, sourceTMs, clipStart int64 }{{0, 1000, 1000}, {500, 1500, 1000}, {999, 1999, 1000}}
	if len(got) != len(want) {
		t.Fatalf("rows = %d, want %d", len(got), len(want))
	}
	for i := range want {
		row := got[i]
		if row.TMs != want[i].tMs || row.SourceTMs != want[i].sourceTMs || row.ClipStart != want[i].clipStart {
			t.Fatalf("row %d = %+v, want tMs=%d sourceTMs=%d clipStart=%d", i, row,
				want[i].tMs, want[i].sourceTMs, want[i].clipStart)
		}
	}
}

func activeFeaturesJSONL(maxMs, stepMs int64) []byte {
	var b strings.Builder
	for t := int64(0); t <= maxMs; t += stepMs {
		fmt.Fprintf(&b, `{"tMs":%d,"hands":{"left":[{"x":%.3f,"y":0,"z":0}],"right":[]},"pose":[],"face":[],"coverage":{"hands":1,"pose":0,"face":0}}`+"\n",
			t, float64(t)/float64(stepMs)*0.05)
	}
	return []byte(b.String())
}

type proposalEvent struct {
	seq   int
	typ   string
	label int
	rep   int
	media int64
}

func appendProposalEvent(t *testing.T, ctx context.Context, st *store.Store, sessionID string, e proposalEvent) {
	t.Helper()
	label, rep, media := e.label, e.rep, e.media
	ev := store.Event{
		SessionID: sessionID, Seq: e.seq, ClientEventID: fmt.Sprintf("evt-%d", e.seq),
		Type: e.typ, ClientWallMs: media, ClientMediaMs: &media,
	}
	if e.label > 0 {
		ev.LabelOrdinal = &label
	}
	if e.rep > 0 {
		ev.RepetitionIndex = &rep
	}
	if _, _, err := st.AppendEvent(ctx, ev); err != nil {
		t.Fatalf("append %s event %d: %v", e.typ, e.seq, err)
	}
}

// New proposal generation and persistence must use the same canonical capture
// timeline as trusted edit-window derivation: media-time ordered boundaries,
// all boundary event types, strictly preceding boundary and half-open bounds.
func TestProposeBoundariesRespectsCanonicalEditWindows(t *testing.T) {
	cases := []struct {
		name            string
		events          []proposalEvent
		sampleRep       int
		wantStart       int64
		wantEnd         int64
		wantWindowStart int64
	}{
		{
			name: "label dismissed boundary bounds the proposal",
			events: []proposalEvent{
				{1, "label_dismissed", 1, 0, 1916},
				{2, "next", 1, 1, 4693},
			},
			sampleRep: 1, wantStart: 1916, wantEnd: 4693, wantWindowStart: 1916,
		},
		{
			name: "separately captured completion boundary stays at 4694",
			events: []proposalEvent{
				{1, "next", 1, 1, 4693},
				{2, "repetition_done", 1, 1, 4694},
				{3, "next", 1, 2, 8815},
			},
			sampleRep: 2, wantStart: 4694, wantEnd: 8815, wantWindowStart: 4694,
		},
		{
			name: "equal time completion keeps shared boundary",
			events: []proposalEvent{
				{1, "next", 1, 1, 4693},
				{2, "repetition_done", 1, 1, 4693},
				{3, "next", 1, 2, 8815},
			},
			sampleRep: 2, wantStart: 4693, wantEnd: 8815, wantWindowStart: 4693,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, a, st, sess, root := newFinalizationApp(t)
			const sourceMs int64 = 22000
			dur := sourceMs
			if err := st.InsertAsset(ctx, store.MediaAsset{
				SessionID: sess.ID, Kind: "source",
				RelPath:    "sessions/" + sess.ID + "/source/source.webm",
				DurationMs: &dur, Format: "webm",
			}); err != nil {
				t.Fatal(err)
			}
			featuresRel := "sessions/" + sess.ID + "/features/features-v1.jsonl"
			writeFile(t, filepath.Join(root, filepath.FromSlash(featuresRel)), activeFeaturesJSONL(sourceMs, 100))
			if err := st.InsertAsset(ctx, store.MediaAsset{
				SessionID: sess.ID, Kind: "features", RelPath: featuresRel, Format: "jsonl",
			}); err != nil {
				t.Fatal(err)
			}
			for _, ev := range tc.events {
				appendProposalEvent(t, ctx, st, sess.ID, ev)
			}
			if err := a.proposeBoundaries(ctx, store.Job{
				ID: "job_propose_synthetic", Kind: "propose_boundaries",
				PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
			}); err != nil {
				t.Fatal(err)
			}
			list, _, err := st.ListSamples(ctx, sess.ID, "", "", 50, 0)
			if err != nil {
				t.Fatal(err)
			}
			var target *store.Sample
			for i := range list {
				if list[i].LabelOrdinal > 0 && list[i].RepetitionIndex == tc.sampleRep {
					target = &list[i]
				}
			}
			if target == nil || target.State != "proposed" || target.StartMs == nil || target.EndMs == nil {
				t.Fatalf("proposal for repetition %d missing: %+v", tc.sampleRep, list)
			}
			if *target.StartMs != tc.wantStart || *target.EndMs != tc.wantEnd {
				t.Fatalf("saved bounds = %d-%d, want %d-%d", *target.StartMs, *target.EndMs, tc.wantStart, tc.wantEnd)
			}
			if target.AttemptStartMs == nil || *target.AttemptStartMs != tc.wantStart ||
				target.AttemptEndMs == nil || *target.AttemptEndMs != tc.wantEnd {
				t.Fatalf("persisted attempt bounds = %+v, want %d-%d", target, tc.wantStart, tc.wantEnd)
			}
			if target.AutoStartMs == nil || *target.AutoStartMs != tc.wantStart ||
				target.AutoEndMs == nil || *target.AutoEndMs != tc.wantEnd {
				t.Fatalf("persisted automatic bounds = %+v, want %d-%d", target, tc.wantStart, tc.wantEnd)
			}
			if target.EditWindowStartMs == nil || *target.EditWindowStartMs != tc.wantWindowStart ||
				target.EditWindowEndMs == nil || *target.EditWindowEndMs != tc.wantEnd {
				t.Fatalf("trusted edit window = %+v, want %d-%d", target, tc.wantWindowStart, tc.wantEnd)
			}
			reviewed := "reviewed"
			approved, err := st.UpdateSample(ctx, target.ID, store.SampleUpdate{
				ExpectedVersion: target.Version, State: &reviewed,
			})
			if err != nil {
				t.Fatalf("generated proposal approval rejected: %v", err)
			}
			if approved.State != "reviewed" || approved.Version != target.Version+1 {
				t.Fatalf("approval revision = %+v, want reviewed version %d", approved.Sample, target.Version+1)
			}
		})
	}
}

// Proposals must bind to the sample's persisted anchor_event_id. A later
// same-key next/repeat event cannot replace a negative or missing persisted
// anchor time. Positive short anchors remain eligible; the established 200 ms
// rule is a capture-window check, not an arbitrary proposal cutoff.
func TestProposeBoundariesBindsPersistedAnchorEvent(t *testing.T) {
	cases := []struct {
		name          string
		firstMedia    int64
		firstMediaNil bool
		wantProposed  bool
		wantStart     int64
		wantEnd       int64
		wantWindow    string
	}{
		{
			name:       "negative persisted anchor is not replaced by later same-key event",
			firstMedia: -50, wantProposed: false,
		},
		{
			name:          "missing persisted anchor time is not replaced by later same-key event",
			firstMediaNil: true, wantProposed: false,
		},
		{
			name:       "positive short persisted anchor remains eligible",
			firstMedia: 100, wantProposed: true, wantStart: 0, wantEnd: 100, wantWindow: "attempt",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, a, st, sess, _ := newFinalizationApp(t)
			const sourceMs int64 = 22000
			dur := sourceMs
			if err := st.InsertAsset(ctx, store.MediaAsset{
				SessionID: sess.ID, Kind: "source",
				RelPath:    "sessions/" + sess.ID + "/source/source.webm",
				DurationMs: &dur, Format: "webm",
			}); err != nil {
				t.Fatal(err)
			}
			label, rep := 1, 1
			first := store.Event{
				SessionID: sess.ID, Seq: 1, ClientEventID: "evt-1", Type: "next",
				ClientWallMs: 1, LabelOrdinal: &label, RepetitionIndex: &rep,
			}
			if !tc.firstMediaNil {
				media := tc.firstMedia
				first.ClientMediaMs = &media
			}
			firstSaved, _, err := st.AppendEvent(ctx, first)
			if err != nil {
				t.Fatal(err)
			}
			laterMedia := int64(8815)
			if _, _, err := st.AppendEvent(ctx, store.Event{
				SessionID: sess.ID, Seq: 2, ClientEventID: "evt-2", Type: "next",
				ClientWallMs: laterMedia, LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &laterMedia,
			}); err != nil {
				t.Fatal(err)
			}
			if err := a.proposeBoundaries(ctx, store.Job{
				ID: "job_propose_binding", Kind: "propose_boundaries",
				PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
			}); err != nil {
				t.Fatal(err)
			}
			list, _, err := st.ListSamples(ctx, sess.ID, "", "", 50, 0)
			if err != nil {
				t.Fatal(err)
			}
			var target *store.Sample
			for i := range list {
				if list[i].LabelOrdinal == 1 && list[i].RepetitionIndex == 1 {
					target = &list[i]
				}
			}
			if target == nil || target.AnchorEventID != firstSaved.ID {
				t.Fatalf("pending sample no longer bound to first anchor event: %+v", list)
			}
			if !tc.wantProposed {
				if target.State != "pending" || target.StartMs != nil || target.EndMs != nil || target.Version != 1 {
					t.Fatalf("persisted anchor must stay pending without fabricated proposal: %+v", target)
				}
				return
			}
			if target.State != "proposed" || target.StartMs == nil || target.EndMs == nil ||
				*target.StartMs != tc.wantStart || *target.EndMs != tc.wantEnd {
				t.Fatalf("saved bounds = %+v, want proposed %d-%d", target, tc.wantStart, tc.wantEnd)
			}
			if target.EditWindowSource != tc.wantWindow ||
				target.EditWindowStartMs == nil || *target.EditWindowStartMs != tc.wantStart ||
				target.EditWindowEndMs == nil || *target.EditWindowEndMs != tc.wantEnd {
				t.Fatalf("edit window = %+v, want %s %d-%d", target, tc.wantWindow, tc.wantStart, tc.wantEnd)
			}
		})
	}
}
