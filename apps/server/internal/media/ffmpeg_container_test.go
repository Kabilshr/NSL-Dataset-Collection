package media

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var ebmlMagic = []byte{0x1a, 0x45, 0xdf, 0xa3}

func syntheticWebMContainer(t *testing.T, tools Tool, name, color string) []byte {
	t.Helper()
	out := filepath.Join(t.TempDir(), name)
	runTool(t, tools.FFmpeg, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "color=c="+color+":size=64x64:rate=10",
		"-t", "0.4", "-c:v", "libvpx-vp9", "-b:v", "80k", "-an", out)
	data, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) < 16 || !bytes.Equal(data[:4], ebmlMagic) {
		t.Fatalf("synthetic %s fixture is not an EBML/WebM document (%d bytes)", name, len(data))
	}
	return data
}

func writeChunkParts(t *testing.T, parts [][]byte) []string {
	t.Helper()
	dir := t.TempDir()
	paths := make([]string, len(parts))
	for i, part := range parts {
		path := filepath.Join(dir, fmt.Sprintf("%06d.webm", i+1))
		if err := os.WriteFile(path, part, 0o644); err != nil {
			t.Fatal(err)
		}
		paths[i] = path
	}
	return paths
}

func splitBytes(data []byte, cuts ...int) [][]byte {
	if len(cuts) == 0 {
		return [][]byte{append([]byte(nil), data...)}
	}
	parts := make([][]byte, 0, len(cuts)+1)
	start := 0
	for _, cut := range cuts {
		parts = append(parts, append([]byte(nil), data[start:cut]...))
		start = cut
	}
	parts = append(parts, append([]byte(nil), data[start:]...))
	return parts
}

// Independent MediaRecorder restarts produce another EBML/WebM document. Raw
// byte concatenation must reject that even when the second header is split
// across chunk boundaries or sits inside a single chunk.
func TestConcatBytesRejectsRestartedWebMDocumentsAcrossChunkBoundaries(t *testing.T) {
	tools := Locate("", "")
	if !tools.Available() {
		t.Skip("ffmpeg/ffprobe not available")
	}
	first := syntheticWebMContainer(t, tools, "first.webm", "red")
	second := syntheticWebMContainer(t, tools, "second.webm", "blue")
	if len(second) < 16 {
		t.Fatalf("second synthetic document too short: %d", len(second))
	}
	combined := append(append([]byte(nil), first...), second...)
	cases := []struct {
		name  string
		parts [][]byte
	}{
		{name: "second document begins on chunk boundary", parts: [][]byte{first, second}},
		{name: "second EBML magic split after one byte", parts: [][]byte{first, second[:1], second[1:]}},
		{name: "second EBML magic split across chunks", parts: [][]byte{first, second[:2], second[2:]}},
		{name: "second EBML magic split after three bytes", parts: [][]byte{first, second[:3], second[3:]}},
		{name: "second EBML size split across chunks", parts: [][]byte{first, second[:5], second[5:]}},
		{name: "second EBML header split across chunks", parts: [][]byte{first, second[:10], second[10:]}},
		{name: "both documents inside one chunk", parts: [][]byte{combined}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			paths := writeChunkParts(t, tc.parts)
			out := filepath.Join(t.TempDir(), "source.webm")
			n, sum, err := ConcatBytes(paths, out)
			if err == nil {
				t.Fatalf("ConcatBytes accepted independent WebM documents: bytes=%d sum=%s", n, sum)
			}
			if !strings.Contains(err.Error(), "multiple WebM documents") {
				t.Fatalf("unexpected error: %v", err)
			}
			if want := fmt.Sprintf("byte offset %d", len(first)); !strings.Contains(err.Error(), want) {
				t.Fatalf("error %q does not identify second header at %s", err, want)
			}
			for _, path := range []string{out, out + ".part"} {
				if _, statErr := os.Stat(path); !os.IsNotExist(statErr) {
					t.Fatalf("failed concatenation left %s behind: %v", path, statErr)
				}
			}
		})
	}
}

// Existing single-container recordings must continue to finalize even when
// their chunks split the initial EBML header or arbitrary frame boundaries.
func TestConcatBytesAllowsLegacySingleWebMDocumentSplitAcrossChunks(t *testing.T) {
	tools := Locate("", "")
	if !tools.Available() {
		t.Skip("ffmpeg/ffprobe not available")
	}
	doc := syntheticWebMContainer(t, tools, "legacy.webm", "green")
	if len(doc) < 32 {
		t.Fatalf("synthetic document too short: %d", len(doc))
	}
	// Cuts include the EBML magic and header body, plus later arbitrary payload cuts.
	parts := splitBytes(doc, 1, 3, 6, 13, 29, len(doc)/2)
	paths := writeChunkParts(t, parts)
	out := filepath.Join(t.TempDir(), "source.webm")
	n, sum, err := ConcatBytes(paths, out)
	if err != nil {
		t.Fatalf("legacy single-container concat failed: %v", err)
	}
	if n != int64(len(doc)) {
		t.Fatalf("byte count = %d, want %d", n, len(doc))
	}
	wantSum := sha256.Sum256(doc)
	if sum != hex.EncodeToString(wantSum[:]) {
		t.Fatalf("sha = %s, want %s", sum, hex.EncodeToString(wantSum[:]))
	}
	got, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, doc) {
		t.Fatal("concatenated bytes differ from single WebM document")
	}
	if _, err := os.Stat(out + ".part"); !os.IsNotExist(err) {
		t.Fatalf("temporary file left behind: %v", err)
	}
}

// EBML magic bytes in compressed payloads are not enough: only a structurally
// valid EBML header with a WebM/Matroska DocType counts as another document.
func TestConcatBytesIgnoresInvalidOrPartialEBMLMagicInPayload(t *testing.T) {
	tools := Locate("", "")
	if !tools.Available() {
		t.Skip("ffmpeg/ffprobe not available")
	}
	doc := syntheticWebMContainer(t, tools, "payload.webm", "yellow")
	withFakeHeaders := append([]byte(nil), doc...)
	// Full magic followed by a finite EBML size whose body is not a valid
	// EBML header (no DocType element).
	withFakeHeaders = append(withFakeHeaders,
		ebmlMagic...)
	withFakeHeaders = append(withFakeHeaders, 0x84, '1', '2', '3', '4')
	withFakeHeaders = append(withFakeHeaders,
		0x42, 0x82, 0x84, 'w', 'e', 'b', 'x') // wrong DocType
	// Partial magic at EOF must also stay ignored.
	withFakeHeaders = append(withFakeHeaders, 0x1a, 0x45, 0xdf)

	paths := writeChunkParts(t, [][]byte{withFakeHeaders[:len(doc)/2], withFakeHeaders[len(doc)/2:]})
	out := filepath.Join(t.TempDir(), "source.webm")
	n, _, err := ConcatBytes(paths, out)
	if err != nil {
		t.Fatalf("invalid EBML-like payload caused false positive: %v", err)
	}
	if n != int64(len(withFakeHeaders)) {
		t.Fatalf("byte count = %d, want %d", n, len(withFakeHeaders))
	}
}

func manualWebMHeader(docType string) []byte {
	body := []byte{
		0x42, 0x86, 0x81, 0x01,
		0x42, 0xf7, 0x81, 0x01,
		0x42, 0xf2, 0x81, 0x04,
		0x42, 0xf3, 0x81, 0x08,
		0x42, 0x82, byte(0x80 | len(docType)),
	}
	body = append(body, []byte(docType)...)
	body = append(body,
		0x42, 0x87, 0x81, 0x04,
		0x42, 0x85, 0x81, 0x02,
	)
	return append([]byte{0x1a, 0x45, 0xdf, 0xa3, byte(0x80 | len(body))}, body...)
}

// Direct scanner writes exercise headers carried across arbitrary Write
// boundaries independent of ConcatBytes' buffered writer.
func TestWebMEBMLScannerCarriesHeadersAcrossArbitraryWrites(t *testing.T) {
	header := manualWebMHeader("webm")
	single := append(append([]byte(nil), header...), []byte("frame-data")...)
	s := &webMEBMLScanner{}
	for i := range single {
		if _, err := s.Write(single[i : i+1]); err != nil {
			t.Fatalf("single document byte %d rejected: %v", i, err)
		}
	}

	combined := append(append([]byte(nil), single...), header...)
	combined = append(combined, []byte("second-frame-data")...)
	s = &webMEBMLScanner{}
	var gotErr error
	for i := range combined {
		if _, err := s.Write(combined[i : i+1]); err != nil {
			gotErr = err
			break
		}
	}
	if gotErr == nil || !strings.Contains(gotErr.Error(), fmt.Sprintf("byte offset %d", len(single))) {
		t.Fatalf("byte-wise scanner error = %v, want second header at byte offset %d", gotErr, len(single))
	}

	invalid := append(append([]byte(nil), single...), ebmlMagic...)
	invalid = append(invalid, 0x42, 0x82, 0x84, 'w', 'e', 'b', 'x')
	s = &webMEBMLScanner{}
	for i := range invalid {
		if _, err := s.Write(invalid[i : i+1]); err != nil {
			t.Fatalf("invalid DocType rejected while split across writes: %v", err)
		}
	}
}

func TestWebMEBMLScannerDoesNotLetIncompleteCandidateMaskLaterHeader(t *testing.T) {
	first := append(manualWebMHeader("webm"), []byte("first-document")...)
	// Declared header body is 200 bytes, but only a small suffix follows before
	// the real second document, making the decoy candidate incomplete.
	decoy := append(append([]byte(nil), ebmlMagic...), 0x40, 0xc8)
	second := append(manualWebMHeader("webm"), []byte("second-document")...)
	stream := append(append([]byte(nil), first...), decoy...)
	secondOffset := len(stream)
	stream = append(stream, second...)

	scanner := &webMEBMLScanner{}
	if _, err := scanner.Write(stream); err == nil {
		t.Fatal("incomplete decoy candidate masked the later complete WebM header")
	} else if !strings.Contains(err.Error(), fmt.Sprintf("byte offset %d", secondOffset)) {
		t.Fatalf("scanner error %q does not report later header at byte offset %d", err, secondOffset)
	}
}

func TestWebMEBMLScannerDetectsTruncatedHeaderWithCompleteDocType(t *testing.T) {
	first := append(manualWebMHeader("webm"), []byte("first-document")...)
	// Declared EBML header body is 31 bytes, but only EBMLVersion and DocType
	// are present before EOF.
	prefix := []byte{0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 'w', 'e', 'b', 'm'}
	truncated := append([]byte{0x1a, 0x45, 0xdf, 0xa3, 0x9f}, prefix...)
	stream := append(append([]byte(nil), first...), truncated...)
	scanner := &webMEBMLScanner{}
	if _, err := scanner.Write(stream); err == nil {
		t.Fatal("truncated EBML header with complete WebM DocType was not detected")
	} else if !strings.Contains(err.Error(), fmt.Sprintf("byte offset %d", len(first))) {
		t.Fatalf("scanner error %q does not report truncated header offset %d", err, len(first))
	}

	// A truncated candidate before any complete DocType remains deliberately
	// ignored to avoid treating payload magic as a document header.
	beforeDocType := append([]byte(nil), first...)
	beforeDocType = append(beforeDocType, ebmlMagic...)
	beforeDocType = append(beforeDocType, 0x9f, 0x42, 0x86, 0x81, 0x01)
	scanner = &webMEBMLScanner{}
	if _, err := scanner.Write(beforeDocType); err != nil {
		t.Fatalf("truncated candidate without DocType caused false positive: %v", err)
	}
}

func TestWebMEBMLScannerDetectsOversizedHeaderByBoundedDocTypePrefix(t *testing.T) {
	first := append(manualWebMHeader("webm"), []byte("first-document")...)
	// EBML size VINT declares a 10,000-byte header (larger than maxWebMHeaderBytes),
	// but its bounded prefix contains a valid DocType element.
	prefix := []byte{0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 'w', 'e', 'b', 'm'}
	oversized := append([]byte{0x1a, 0x45, 0xdf, 0xa3, 0x10, 0x00, 0x27, 0x10}, prefix...)
	stream := append(append([]byte(nil), first...), oversized...)
	scanner := &webMEBMLScanner{}
	if _, err := scanner.Write(stream); err == nil {
		t.Fatal("oversized EBML header with WebM DocType prefix was not detected")
	} else if !strings.Contains(err.Error(), fmt.Sprintf("byte offset %d", len(first))) {
		t.Fatalf("scanner error %q does not report oversized header offset %d", err, len(first))
	}

	// Magic plus an oversized size alone, without a valid DocType prefix, must
	// not be treated as an independent document.
	falsePositive := append(append([]byte(nil), first...), ebmlMagic...)
	falsePositive = append(falsePositive, 0x10, 0x00, 0x27, 0x10)
	falsePositive = append(falsePositive, bytes.Repeat([]byte{0x41}, maxWebMHeaderBytes+16)...)
	scanner = &webMEBMLScanner{}
	if _, err := scanner.Write(falsePositive); err != nil {
		t.Fatalf("oversized magic without DocType caused false positive: %v", err)
	}
}

func TestConcatBytesDoesNotFollowFixedPartSymlink(t *testing.T) {
	doc := append(manualWebMHeader("webm"), []byte("single-document-payload")...)
	paths := writeChunkParts(t, splitBytes(doc, 7, 19))
	dir := t.TempDir()
	out := filepath.Join(dir, "source.webm")
	victim := filepath.Join(dir, "victim.txt")
	sentinel := []byte("do not truncate this file")
	if err := os.WriteFile(victim, sentinel, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, out+".part"); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	n, sum, err := ConcatBytes(paths, out)
	if err != nil {
		t.Fatalf("ConcatBytes with unrelated .part symlink failed: %v", err)
	}
	wantSum := sha256.Sum256(doc)
	if n != int64(len(doc)) || sum != hex.EncodeToString(wantSum[:]) {
		t.Fatalf("concatenation result = %d %s", n, sum)
	}
	gotVictim, err := os.ReadFile(victim)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotVictim, sentinel) {
		t.Fatalf("fixed .part symlink target was mutated: %q", gotVictim)
	}
	info, err := os.Lstat(out)
	if err != nil {
		t.Fatal(err)
	}
	if !info.Mode().IsRegular() {
		t.Fatalf("published source is not a regular file: mode=%v", info.Mode())
	}
	got, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, doc) {
		t.Fatal("published source bytes differ from expected document")
	}
}

type countingReader struct {
	remaining int
	read      int
}

func (r *countingReader) Read(p []byte) (int, error) {
	if r.remaining <= 0 {
		return 0, io.EOF
	}
	n := len(p)
	if n > r.remaining {
		n = r.remaining
	}
	for i := 0; i < n; i++ {
		p[i] = 0
	}
	r.remaining -= n
	r.read += n
	return n, nil
}

func TestCopyChunkBoundsOversizedRegisteredChunkRead(t *testing.T) {
	expected := int64(16)
	zeros := make([]byte, expected)
	sum := sha256.Sum256(zeros)
	chunk := RegisteredChunk{Path: "000001.webm", Bytes: expected, SHA256: hex.EncodeToString(sum[:])}

	exact := &countingReader{remaining: int(expected)}
	n, gotSum, err := copyChunk(exact, chunk, true)
	if err != nil {
		t.Fatalf("exact chunk failed: %v", err)
	}
	if n != expected || exact.read != int(expected) || gotSum != chunk.SHA256 {
		t.Fatalf("exact chunk result n=%d read=%d sum=%s", n, exact.read, gotSum)
	}

	oversized := &countingReader{remaining: 1 << 20}
	n, _, err = copyChunk(oversized, chunk, true)
	if err == nil || !strings.Contains(err.Error(), "exceeds registered size") {
		t.Fatalf("oversized chunk error = %v, want registered-size failure", err)
	}
	if n != 0 {
		t.Fatalf("failed oversized chunk returned n=%d, want 0", n)
	}
	if oversized.read != int(expected+1) {
		t.Fatalf("oversized chunk read %d bytes, want bounded %d", oversized.read, expected+1)
	}
}

func TestPublishNoReplacePrefersNativeRenameAndFailsClosed(t *testing.T) {
	noop := func() error { return nil }
	skip := func() error { t.Fatal("unexpected fallback"); return nil }

	if err := publishNoReplace("source.webm", noop, skip, skip); err != nil {
		t.Fatalf("native rename success failed: %v", err)
	}
	err := publishNoReplace("source.webm", func() error { return os.ErrExist }, skip, skip)
	if err == nil || !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("existing native target error = %v, want already-exists refusal", err)
	}

	removeCalled := false
	err = publishNoReplace("source.webm",
		func() error { return errAtomicNoReplaceUnsupported },
		noop,
		func() error { removeCalled = true; return nil },
	)
	if err != nil || !removeCalled {
		t.Fatalf("hard-link fallback failed: err=%v removeCalled=%v", err, removeCalled)
	}

	err = publishNoReplace("source.webm",
		func() error { return errAtomicNoReplaceUnsupported },
		func() error { return errors.New("link unsupported") },
		skip,
	)
	if err == nil || !strings.Contains(err.Error(), "atomically publish") {
		t.Fatalf("unsupported link error = %v, want fail-closed atomic publish error", err)
	}

	err = publishNoReplace("source.webm",
		func() error { return errAtomicNoReplaceUnsupported },
		noop,
		func() error { return errors.New("remove denied") },
	)
	if err == nil || !errors.Is(err, ErrSourcePublished) || !strings.Contains(err.Error(), "temporary file cleanup failed") {
		t.Fatalf("cleanup failure error = %v, want visible published-source cleanup failure", err)
	}
}

func TestRenameNoReplaceAtPublishesAtomicallyAndRefusesExisting(t *testing.T) {
	dir := t.TempDir()
	dirFile, err := os.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer dirFile.Close()
	dirFD := int(dirFile.Fd())
	tmp := filepath.Join(dir, "new.part")
	out := filepath.Join(dir, "source.webm")
	if err := os.WriteFile(tmp, []byte("new source"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := renameNoReplaceAt(dirFD, "new.part", "source.webm"); err != nil {
		if errors.Is(err, errAtomicNoReplaceUnsupported) {
			t.Skipf("rooted atomic no-replace rename unsupported: %v", err)
		}
		t.Fatalf("renameNoReplaceAt new target failed: %v", err)
	}
	if _, err := os.Stat(tmp); !os.IsNotExist(err) {
		t.Fatalf("source temporary file still exists after rename: %v", err)
	}
	got, err := os.ReadFile(out)
	if err != nil || string(got) != "new source" {
		t.Fatalf("published source = %q err=%v", got, err)
	}

	sentinel := []byte("existing immutable source")
	if err := os.WriteFile(out, sentinel, 0o644); err != nil {
		t.Fatal(err)
	}
	second := filepath.Join(dir, "second.part")
	if err := os.WriteFile(second, []byte("replacement"), 0o644); err != nil {
		t.Fatal(err)
	}
	err = renameNoReplaceAt(dirFD, "second.part", "source.webm")
	if err == nil || !errors.Is(err, os.ErrExist) {
		t.Fatalf("renameNoReplaceAt existing target = %v, want os.ErrExist", err)
	}
	got, readErr := os.ReadFile(out)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if !bytes.Equal(got, sentinel) {
		t.Fatalf("existing target was overwritten: %q", got)
	}
	if _, statErr := os.Stat(second); statErr != nil {
		t.Fatalf("failed rename removed source temporary file: %v", statErr)
	}
}

type callbackReader struct {
	data      []byte
	offset    int
	onFirst   func()
	triggered bool
}

func (r *callbackReader) Read(p []byte) (int, error) {
	if !r.triggered {
		r.triggered = true
		r.onFirst()
	}
	if r.offset >= len(r.data) {
		return 0, io.EOF
	}
	n := copy(p, r.data[r.offset:])
	r.offset += n
	return n, nil
}

func (r *callbackReader) Close() error { return nil }

func TestConcatChunksUsesPinnedSourceDirAfterParentSymlinkSwap(t *testing.T) {
	volume := t.TempDir()
	root, err := os.OpenRoot(volume)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	sourceDir := filepath.Join(volume, "sessions", "ses_synthetic", "source")
	if err := os.MkdirAll(sourceDir, 0o755); err != nil {
		t.Fatal(err)
	}
	movedDir := filepath.Join(volume, "sessions", "ses_synthetic", "source-real")
	outside := t.TempDir()
	doc := append(manualWebMHeader("webm"), []byte("rooted-publication-payload")...)
	var swapErr error
	swapped := false
	var attackerPart string
	openChunk := func(string) (io.ReadCloser, error) {
		return &callbackReader{
			data: doc,
			onFirst: func() {
				if err := os.Rename(sourceDir, movedDir); err != nil {
					swapErr = err
					return
				}
				if err := os.Symlink(outside, sourceDir); err != nil {
					swapErr = err
					return
				}
				entries, err := os.ReadDir(movedDir)
				if err != nil {
					swapErr = err
					return
				}
				for _, entry := range entries {
					if strings.HasPrefix(entry.Name(), ".source-") {
						attackerPart = filepath.Join(outside, entry.Name())
						if err := os.WriteFile(attackerPart, []byte("outside-attacker"), 0o644); err != nil {
							swapErr = err
							return
						}
					}
				}
				swapped = true
			},
		}, nil
	}
	n, _, err := concatChunks(root, openChunk, []RegisteredChunk{{Path: "stream.webm"}}, false,
		"sessions/ses_synthetic/source/source.webm")
	if swapErr != nil {
		t.Fatal(swapErr)
	}
	if err != nil {
		t.Fatalf("rooted concat failed after parent symlink swap: %v", err)
	}
	if !swapped {
		t.Fatal("synthetic symlink swap was not triggered")
	}
	if n != int64(len(doc)) {
		t.Fatalf("published bytes = %d, want %d", n, len(doc))
	}
	got, err := os.ReadFile(filepath.Join(movedDir, "source.webm"))
	if err != nil {
		t.Fatalf("source not published through pinned directory handle: %v", err)
	}
	if !bytes.Equal(got, doc) {
		t.Fatal("pinned-directory source bytes differ")
	}
	if _, err := os.Stat(filepath.Join(outside, "source.webm")); !os.IsNotExist(err) {
		t.Fatalf("rename escaped into symlink target: %v", err)
	}
	if attackerPart == "" {
		t.Fatal("test did not observe a temporary part name to plant outside")
	}
	attacker, err := os.ReadFile(attackerPart)
	if err != nil {
		t.Fatal(err)
	}
	if string(attacker) != "outside-attacker" {
		t.Fatalf("outside target was modified during rename: %q", attacker)
	}
	entries, err := os.ReadDir(movedDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".part") {
			t.Fatalf("temporary file left in source directory: %s", entry.Name())
		}
	}
}

func TestConcatBytesPostPublishSyncFailureIsTypedAndRetryReusesSource(t *testing.T) {
	doc := append(manualWebMHeader("webm"), []byte("single-document-payload")...)
	paths := writeChunkParts(t, splitBytes(doc, 7, 19))
	dir := t.TempDir()
	out := filepath.Join(dir, "source.webm")
	original := syncSourceDirectory
	syncSourceDirectory = func(*os.File) error { return errors.New("synthetic sync failure") }
	defer func() { syncSourceDirectory = original }()

	_, _, err := ConcatBytes(paths, out)
	if err == nil || !errors.Is(err, ErrSourcePublished) || !strings.Contains(err.Error(), "directory sync failed") {
		t.Fatalf("post-publish sync failure = %v, want ErrSourcePublished", err)
	}
	got, readErr := os.ReadFile(out)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if !bytes.Equal(got, doc) {
		t.Fatal("published source bytes missing after sync failure")
	}
	before, statErr := os.Stat(out)
	if statErr != nil {
		t.Fatal(statErr)
	}
	entries, readDirErr := os.ReadDir(dir)
	if readDirErr != nil {
		t.Fatal(readDirErr)
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".part") {
			t.Fatalf("temporary file left after published sync failure: %s", entry.Name())
		}
	}

	syncSourceDirectory = original
	n, sum, retryErr := ConcatBytes(paths, out)
	if retryErr != nil {
		t.Fatalf("retry after sync recovery failed: %v", retryErr)
	}
	wantSum := sha256.Sum256(doc)
	if n != int64(len(doc)) || sum != hex.EncodeToString(wantSum[:]) {
		t.Fatalf("retry result = %d %s", n, sum)
	}
	after, statErr := os.Stat(out)
	if statErr != nil {
		t.Fatal(statErr)
	}
	if !os.SameFile(before, after) {
		t.Fatal("retry replaced the preserved published source instead of reusing it")
	}
}

func TestRemoveTempAfterFailureReportsCleanupFailure(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := root.Close(); err != nil {
		t.Fatal(err)
	}
	cause := errors.New("synthetic concat failure")
	got := removeTempAfterFailure(root, "orphan.part", cause)
	if !errors.Is(got, cause) || !strings.Contains(got.Error(), "temporary source cleanup failed") {
		t.Fatalf("cleanup failure error = %v, want joined cause and cleanup error", got)
	}
}

func TestConcatBytesLeavesNoTempPartFilesOnFailure(t *testing.T) {
	first := manualWebMHeader("webm")
	second := manualWebMHeader("webm")
	paths := writeChunkParts(t, [][]byte{first, second})
	dir := t.TempDir()
	out := filepath.Join(dir, "source.webm")
	if _, _, err := ConcatBytes(paths, out); err == nil {
		t.Fatal("multi-document concat unexpectedly succeeded")
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("failed concat left files behind: %+v", entries)
	}
}

func TestConcatBytesReusesExactExistingSourceWithoutMutation(t *testing.T) {
	doc := append(manualWebMHeader("webm"), []byte("single-document-payload")...)
	paths := writeChunkParts(t, splitBytes(doc, 1, 3, 6, 13))
	dir := t.TempDir()
	out := filepath.Join(dir, "source.webm")
	if err := os.WriteFile(out, doc, 0o644); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(out, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(out)
	if err != nil {
		t.Fatal(err)
	}
	n, sum, err := ConcatBytes(paths, out)
	if err != nil {
		t.Fatalf("exact existing source should be reusable: %v", err)
	}
	wantSum := sha256.Sum256(doc)
	if n != int64(len(doc)) || sum != hex.EncodeToString(wantSum[:]) {
		t.Fatalf("reuse result = %d %s, want %d %s", n, sum, len(doc), hex.EncodeToString(wantSum[:]))
	}
	after, err := os.Stat(out)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(before, after) || !after.ModTime().Equal(before.ModTime()) {
		t.Fatalf("verified existing source was replaced or mutated: before=%v after=%v", before.ModTime(), after.ModTime())
	}
	got, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, doc) {
		t.Fatal("existing matching source bytes changed")
	}
	if _, statErr := os.Stat(out + ".part"); !os.IsNotExist(statErr) {
		t.Fatalf("temporary file left behind: %v", statErr)
	}
}

func TestConcatBytesRefusesToOverwriteExistingSource(t *testing.T) {
	data := []byte("a synthetic single-document payload")
	paths := writeChunkParts(t, [][]byte{data})
	for _, tc := range []struct {
		name     string
		existing []byte
	}{
		{name: "different size", existing: []byte("existing immutable source bytes")},
		{name: "same size different bytes", existing: bytes.Repeat([]byte{'x'}, len(data))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			out := filepath.Join(dir, "source.webm")
			if err := os.WriteFile(out, tc.existing, 0o644); err != nil {
				t.Fatal(err)
			}
			n, sum, err := ConcatBytes(paths, out)
			if err == nil {
				t.Fatalf("ConcatBytes overwrote existing source: bytes=%d sum=%s", n, sum)
			}
			if !strings.Contains(err.Error(), "already exists") {
				t.Fatalf("unexpected overwrite error: %v", err)
			}
			got, readErr := os.ReadFile(out)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if !bytes.Equal(got, tc.existing) {
				t.Fatalf("existing source was modified: %q", got)
			}
			if _, statErr := os.Stat(out + ".part"); !os.IsNotExist(statErr) {
				t.Fatalf("temporary file left behind: %v", statErr)
			}
		})
	}
}
