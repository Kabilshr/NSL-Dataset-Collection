package media

import (
	"bufio"
	"context"
	cryptorand "crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type Tool struct {
	FFmpeg  string
	FFprobe string
}

// Locate finds ffmpeg/ffprobe from explicit paths, PATH, or the repo-local .tools dir.
func Locate(ffmpeg, ffprobe string) Tool {
	find := func(explicit, name string) string {
		if explicit != "" {
			return explicit
		}
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
		// Walk up from the working directory looking for the project-local toolchain.
		if cwd, err := os.Getwd(); err == nil {
			dir := cwd
			for i := 0; i < 8; i++ {
				p := filepath.Join(dir, ".tools", "ffmpeg", name)
				if _, err := os.Stat(p); err == nil {
					return p
				}
				parent := filepath.Dir(dir)
				if parent == dir {
					break
				}
				dir = parent
			}
		}
		return ""
	}
	return Tool{FFmpeg: find(ffmpeg, "ffmpeg"), FFprobe: find(ffprobe, "ffprobe")}
}

func (t Tool) Available() bool {
	return t.FFmpeg != "" && t.FFprobe != ""
}

func (t Tool) Version(ctx context.Context) string {
	if t.FFmpeg == "" {
		return ""
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, t.FFmpeg, "-version").Output()
	if err != nil {
		return ""
	}
	line := strings.SplitN(string(out), "\n", 2)[0]
	return strings.TrimSpace(line)
}

// RegisteredChunk is one durable chunk file and its registered size/checksum.
// Path is absolute for ConcatBytes, or root-relative for ConcatRegisteredChunks.
type RegisteredChunk struct {
	Path   string
	Bytes  int64
	SHA256 string
}

// ConcatBytes concatenates MediaRecorder fragments in order and returns the sha256.
// Fragments of one recording are raw continuations, so byte concatenation is correct.
func ConcatBytes(paths []string, out string) (int64, string, error) {
	chunks := make([]RegisteredChunk, len(paths))
	for i, p := range paths {
		chunks[i] = RegisteredChunk{Path: p}
	}
	dir := filepath.Dir(out)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return 0, "", err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return 0, "", err
	}
	defer root.Close()
	return concatChunks(root, func(p string) (io.ReadCloser, error) {
		return os.Open(p)
	}, chunks, false, filepath.Base(out))
}

// ConcatRegisteredChunks is ConcatBytes plus verification that each chunk file
// still matches its registered size and SHA-256, confined to root. If out
// already exists it is accepted only when its bytes exactly match the verified
// chunk stream and the stream is a single WebM document; the existing file is
// never modified.
func ConcatRegisteredChunks(root *os.Root, chunks []RegisteredChunk, out string) (int64, string, error) {
	if root == nil {
		return 0, "", errors.New("volume root is required")
	}
	cleanOut, err := cleanRootRel(out)
	if err != nil {
		return 0, "", err
	}
	cleanChunks := make([]RegisteredChunk, len(chunks))
	for i, ch := range chunks {
		cleanPath, err := cleanRootRel(ch.Path)
		if err != nil {
			return 0, "", err
		}
		ch.Path = cleanPath
		cleanChunks[i] = ch
	}
	return concatChunks(root, func(p string) (io.ReadCloser, error) {
		return root.Open(p)
	}, cleanChunks, true, cleanOut)
}

func cleanRootRel(rel string) (string, error) {
	if rel == "" || filepath.IsAbs(rel) || strings.HasPrefix(rel, "/") {
		return "", fmt.Errorf("path must be relative to the volume root: %q", rel)
	}
	clean := filepath.Clean(filepath.FromSlash(rel))
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("path escapes volume root: %q", rel)
	}
	for _, part := range strings.Split(clean, string(filepath.Separator)) {
		if part == ".." {
			return "", fmt.Errorf("path escapes volume root: %q", rel)
		}
	}
	return clean, nil
}

// ErrSourcePublished marks failures after the source file was atomically
// published but before its directory durability step completed. Callers must
// keep the session recoverable and retry rather than marking it permanently failed.
var ErrSourcePublished = errors.New("source published; durability step failed")

// syncSourceDirectory is a package hook for synthetic durability-failure tests.
var syncSourceDirectory = syncDirectoryHandle

func concatChunks(root *os.Root, openChunk func(string) (io.ReadCloser, error), chunks []RegisteredChunk, verifyRegistered bool, outRel string) (int64, string, error) {
	if len(chunks) == 0 {
		return 0, "", errors.New("no chunks to concatenate")
	}
	if err := ensureRootParentDirs(root, outRel, true); err != nil {
		return 0, "", err
	}
	dirRoot, dirFile, outBase, err := openPinnedSourceDir(root, outRel)
	if err != nil {
		return 0, "", err
	}
	closed := false
	defer func() {
		if !closed {
			_ = dirFile.Close()
			_ = dirRoot.Close()
		}
	}()
	finish := func() error {
		closed = true
		if err := dirFile.Close(); err != nil {
			_ = dirRoot.Close()
			return err
		}
		return dirRoot.Close()
	}

	if info, err := dirRoot.Lstat(outBase); err == nil {
		total, sum, reuseErr := reuseExistingConcat(dirRoot, openChunk, chunks, verifyRegistered, outBase, info)
		if reuseErr != nil {
			return 0, "", reuseErr
		}
		if err := syncSourceDirectory(dirFile); err != nil {
			return 0, "", fmt.Errorf("%w: directory sync failed: %v", ErrSourcePublished, err)
		}
		if err := finish(); err != nil {
			return 0, "", fmt.Errorf("%w: directory close failed: %v", ErrSourcePublished, err)
		}
		return total, sum, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return 0, "", err
	}

	tmpBase, f, err := createDirTemp(dirRoot)
	if err != nil {
		return 0, "", err
	}
	w := bufio.NewWriterSize(f, 1<<20)
	total, sum, err := streamConcat(openChunk, chunks, verifyRegistered, w)
	if err != nil {
		f.Close()
		return 0, "", removeTempAfterFailure(dirRoot, tmpBase, err)
	}
	if err := w.Flush(); err != nil {
		f.Close()
		return 0, "", removeTempAfterFailure(dirRoot, tmpBase, err)
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return 0, "", removeTempAfterFailure(dirRoot, tmpBase, err)
	}
	if err := f.Close(); err != nil {
		return 0, "", removeTempAfterFailure(dirRoot, tmpBase, err)
	}
	if err := publishRootFile(dirRoot, int(dirFile.Fd()), tmpBase, outBase); err != nil {
		return 0, "", removeTempAfterFailure(dirRoot, tmpBase, err)
	}
	if err := syncSourceDirectory(dirFile); err != nil {
		return 0, "", fmt.Errorf("%w: directory sync failed: %v", ErrSourcePublished, err)
	}
	if err := finish(); err != nil {
		return 0, "", fmt.Errorf("%w: directory close failed: %v", ErrSourcePublished, err)
	}
	return total, sum, nil
}

// openPinnedSourceDir opens a root confined to the source directory and an
// already-open directory handle. All later temporary-file, link, rename, and
// sync operations are relative to these handles, so a parent symlink swapped
// after long streaming cannot redirect them.
func openPinnedSourceDir(root *os.Root, outRel string) (*os.Root, *os.File, string, error) {
	dirRel := filepath.Dir(outRel)
	dirRoot, err := root.OpenRoot(dirRel)
	if err != nil {
		return nil, nil, "", err
	}
	dirFile, err := dirRoot.Open(".")
	if err != nil {
		dirRoot.Close()
		return nil, nil, "", err
	}
	return dirRoot, dirFile, filepath.Base(outRel), nil
}

func rootAbsPath(root *os.Root, rel string) string {
	rootName := root.Name()
	if !filepath.IsAbs(rootName) {
		if abs, err := filepath.Abs(rootName); err == nil {
			rootName = abs
		}
	}
	return filepath.Join(rootName, rel)
}

func publishRootFile(dirRoot *os.Root, dirFD int, tmpBase, outBase string) error {
	return publishNoReplace(outBase,
		func() error { return renameNoReplaceAt(dirFD, tmpBase, outBase) },
		func() error { return dirRoot.Link(tmpBase, outBase) },
		func() error { return dirRoot.Remove(tmpBase) },
	)
}

// VerifyRootFile confines rel beneath root, rejects symlink/non-regular path
// components, and verifies the exact registered size and SHA-256 before
// returning the confined path for an external reader such as ffprobe.
func VerifyRootFile(root *os.Root, rel string, expectedBytes int64, expectedSHA256 string) (string, error) {
	if root == nil {
		return "", errors.New("volume root is required")
	}
	cleanRel, err := cleanRootRel(rel)
	if err != nil {
		return "", err
	}
	if err := ensureRootParentDirs(root, cleanRel, false); err != nil {
		return "", err
	}
	info, err := root.Lstat(cleanRel)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("source is not a regular file or is a symlink: %s", cleanRel)
	}
	if expectedBytes < 0 || expectedBytes >= maxInt64 {
		return "", fmt.Errorf("source registration has invalid size %d", expectedBytes)
	}
	if expectedSHA256 == "" {
		return "", errors.New("source registration has no checksum")
	}
	if info.Size() != expectedBytes {
		return "", fmt.Errorf("source size %d differs from registration %d", info.Size(), expectedBytes)
	}
	f, err := root.Open(cleanRel)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	n, copyErr := io.Copy(h, io.LimitReader(f, expectedBytes+1))
	closeErr := f.Close()
	if copyErr != nil {
		return "", copyErr
	}
	if closeErr != nil {
		return "", closeErr
	}
	if n != expectedBytes {
		return "", fmt.Errorf("source bytes %d differ from registration %d", n, expectedBytes)
	}
	got := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(got, expectedSHA256) {
		return "", fmt.Errorf("source checksum differs from registration")
	}
	return rootAbsPath(root, cleanRel), nil
}

func removeTempAfterFailure(root *os.Root, tmpRel string, cause error) error {
	if removeErr := root.Remove(tmpRel); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
		return errors.Join(cause, fmt.Errorf("temporary source cleanup failed for %s: %w", tmpRel, removeErr))
	}
	return cause
}

func ensureRootParentDirs(root *os.Root, outRel string, create bool) error {
	dir := filepath.Dir(outRel)
	if dir == "." || dir == "" {
		return nil
	}
	cur := ""
	for _, part := range strings.Split(dir, string(filepath.Separator)) {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			return fmt.Errorf("source path escapes volume root: %s", outRel)
		}
		if cur == "" {
			cur = part
		} else {
			cur = filepath.Join(cur, part)
		}
		info, err := root.Lstat(cur)
		if errors.Is(err, os.ErrNotExist) {
			if !create {
				return fmt.Errorf("source parent directory missing: %s", cur)
			}
			if err := root.Mkdir(cur, 0o755); err != nil {
				return err
			}
			continue
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("source path contains symlink: %s", cur)
		}
		if !info.IsDir() {
			return fmt.Errorf("source parent is not a directory: %s", cur)
		}
	}
	return nil
}

func createDirTemp(dirRoot *os.Root) (string, *os.File, error) {
	for attempt := 0; attempt < 128; attempt++ {
		var nonce [8]byte
		if _, err := cryptorand.Read(nonce[:]); err != nil {
			return "", nil, err
		}
		name := ".source-" + hex.EncodeToString(nonce[:]) + ".part"
		f, err := dirRoot.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o644)
		if err == nil {
			return name, f, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return "", nil, err
		}
	}
	return "", nil, errors.New("could not allocate temporary source file")
}

func reuseExistingConcat(root *os.Root, openChunk func(string) (io.ReadCloser, error), chunks []RegisteredChunk, verifyRegistered bool, outRel string, info os.FileInfo) (int64, string, error) {
	// outRel is the source basename relative to the pinned source directory root.
	if !info.Mode().IsRegular() {
		return 0, "", fmt.Errorf("source already exists and is not a regular file; refusing to overwrite %s", outRel)
	}
	total, sum, err := streamConcat(openChunk, chunks, verifyRegistered, nil)
	if err != nil {
		return 0, "", err
	}
	mismatch := func() (int64, string, error) {
		return 0, "", fmt.Errorf("source already exists with different bytes than the registered chunk stream; refusing to overwrite %s", outRel)
	}
	if total != info.Size() {
		return mismatch()
	}
	f, err := root.Open(outRel)
	if err != nil {
		return 0, "", err
	}
	h := sha256.New()
	limit := info.Size()
	if limit < 0 || limit >= maxInt64 {
		f.Close()
		return mismatch()
	}
	n, copyErr := io.Copy(h, io.LimitReader(f, limit+1))
	closeErr := f.Close()
	if copyErr != nil {
		return 0, "", copyErr
	}
	if closeErr != nil {
		return 0, "", closeErr
	}
	if n != total || hex.EncodeToString(h.Sum(nil)) != sum {
		return mismatch()
	}
	return total, sum, nil
}

const maxInt64 = int64(^uint64(0) >> 1)

// streamConcat reads the chunk stream once, tracking the overall hash, per-chunk
// hash/size when requested, and the single-document WebM guard. A nil sink
// performs read-only verification.
func streamConcat(openChunk func(string) (io.ReadCloser, error), chunks []RegisteredChunk, verifyRegistered bool, sink io.Writer) (int64, string, error) {
	overall := sha256.New()
	// A single MediaRecorder document starts with one EBML header and continues
	// across fragments. A second complete EBML/WebM header means independent
	// recorder restarts were raw-concatenated and their timestamps reset.
	scanner := &webMEBMLScanner{}
	var total int64
	for _, ch := range chunks {
		in, err := openChunk(ch.Path)
		if err != nil {
			return 0, "", fmt.Errorf("chunk missing: %s: %w", filepath.Base(ch.Path), err)
		}
		extra := []io.Writer{overall, scanner}
		if sink != nil {
			extra = append([]io.Writer{sink}, extra...)
		}
		n, _, copyErr := copyChunk(in, ch, verifyRegistered, extra...)
		closeErr := in.Close()
		if copyErr != nil {
			return 0, "", copyErr
		}
		if closeErr != nil {
			return 0, "", closeErr
		}
		total += n
	}
	return total, hex.EncodeToString(overall.Sum(nil)), nil
}

// copyChunk copies one chunk through the provided writers and its own chunk
// hash. Registered chunks are read through LimitReader(expected+1) so an
// oversized file cannot cause an unbounded read before failing size validation.
func copyChunk(in io.Reader, ch RegisteredChunk, verifyRegistered bool, extra ...io.Writer) (int64, string, error) {
	var src io.Reader = in
	if verifyRegistered {
		if ch.Bytes < 0 || ch.Bytes >= maxInt64 {
			return 0, "", fmt.Errorf("chunk %s has invalid registered size %d", filepath.Base(ch.Path), ch.Bytes)
		}
		src = io.LimitReader(in, ch.Bytes+1)
	}
	chunkHash := sha256.New()
	writers := append([]io.Writer{}, extra...)
	writers = append(writers, chunkHash)
	n, err := io.Copy(io.MultiWriter(writers...), src)
	if err != nil {
		return 0, "", err
	}
	got := hex.EncodeToString(chunkHash.Sum(nil))
	if verifyRegistered {
		if n > ch.Bytes {
			return 0, "", fmt.Errorf("chunk %s exceeds registered size %d", filepath.Base(ch.Path), ch.Bytes)
		}
		if n != ch.Bytes {
			return 0, "", fmt.Errorf("chunk %s size %d differs from registration %d", filepath.Base(ch.Path), n, ch.Bytes)
		}
		if !strings.EqualFold(got, ch.SHA256) {
			return 0, "", fmt.Errorf("chunk %s checksum differs from registration", filepath.Base(ch.Path))
		}
	}
	return n, got, nil
}

// ProbeDurationMs validates decodability and returns the container duration.
func (t Tool) ProbeDurationMs(ctx context.Context, path string) (int64, error) {
	if t.FFprobe == "" {
		return 0, errors.New("ffprobe not available")
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, t.FFprobe, "-v", "error",
		"-show_entries", "format=duration:stream=codec_type,codec_name,width,height",
		"-of", "json", path)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return 0, fmt.Errorf("ffprobe rejected source: %v: %s", err, truncate(string(out), 400))
	}
	// Parse duration without a JSON dependency for one field.
	var duration float64
	for _, line := range strings.Split(string(out), "\n") {
		if strings.Contains(line, "\"duration\"") {
			parts := strings.SplitN(line, ":", 2)
			if len(parts) == 2 {
				raw := strings.Trim(strings.TrimSpace(parts[1]), ",\"")
				if d, err := strconv.ParseFloat(raw, 64); err == nil {
					duration = d
				}
			}
		}
	}
	if duration <= 0 {
		// MediaRecorder WebM fragments often carry no container duration; the
		// source is still valid. Fall back to the last decoded packet PTS.
		ctx2, cancel2 := context.WithTimeout(ctx, 120*time.Second)
		defer cancel2()
		cmd2 := exec.CommandContext(ctx2, t.FFprobe, "-v", "error", "-select_streams", "v:0",
			"-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", path)
		pkts, err2 := cmd2.Output()
		if err2 != nil {
			return 0, fmt.Errorf("ffprobe reported no duration: %s", truncate(string(out), 300))
		}
		if ms := lastPacketEndMs(string(pkts)); ms > 0 {
			return ms, nil
		}
		return 0, fmt.Errorf("ffprobe reported no duration and no packets: %s", truncate(string(out), 300))
	}
	return int64(duration * 1000), nil
}

// cutPreroll keeps the fast input seek safely before the requested start. The
// input seek position is interpreted relative to the container start time, so
// the margin also covers a non-zero start_time; the exact bounds are enforced
// afterwards on absolute source timestamps.
const cutPreroll = 5 * time.Second

// Cut writes an independent, exactly-trimmed clip. Re-encoding avoids keyframe
// drift. Input seeking stays for efficiency, but the seek only prefetches:
// absolute trim bounds then keep exactly startMs <= sourcePTS < endMs, so VFR
// or off-grid frame timestamps cannot leak a frame before start or past end.
func (t Tool) Cut(ctx context.Context, src, out string, startMs, endMs int64) error {
	if t.FFmpeg == "" {
		return errors.New("ffmpeg not available")
	}
	if endMs <= startMs {
		return errors.New("invalid clip range")
	}
	if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
		return err
	}
	seekMs := startMs - cutPreroll.Milliseconds()
	if seekMs < 0 {
		seekMs = 0
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	args := []string{"-hide_banner", "-loglevel", "error", "-y",
		"-ss", fmt.Sprintf("%.3f", float64(seekMs)/1000.0),
		"-copyts",
		"-i", src,
		"-vf", fmt.Sprintf("trim=start=%.3f:end=%.3f,setpts=PTS-STARTPTS",
			float64(startMs)/1000.0, float64(endMs)/1000.0),
		"-an", "-sn", "-dn",
		"-fps_mode", "vfr",
		"-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
		"-movflags", "+faststart", out + ".part.mp4"}
	cmd := exec.CommandContext(ctx, t.FFmpeg, args...)
	if outb, err := cmd.CombinedOutput(); err != nil {
		os.Remove(out + ".part.mp4")
		return fmt.Errorf("ffmpeg cut failed: %v: %s", err, truncate(string(outb), 400))
	}
	if err := os.Rename(out+".part.mp4", out); err != nil {
		return err
	}
	return nil
}

// lastPacketEndMs parses "pts_time,duration_time" CSV rows (padded by -of csv
// with side data columns) and returns the final packet end in milliseconds.
func lastPacketEndMs(csv string) int64 {
	var best float64
	for _, line := range strings.Split(strings.TrimSpace(csv), "\n") {
		parts := strings.Split(strings.TrimSpace(line), ",")
		if len(parts) < 1 {
			continue
		}
		pts, err := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
		if err != nil {
			continue
		}
		dur := 0.0
		if len(parts) > 1 {
			if d, err := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64); err == nil {
				dur = d
			}
		}
		if end := pts + dur; end > best {
			best = end
		}
	}
	return int64(best*1000 + 0.5)
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "..."
}

// Thumbnails renders `count` evenly spaced JPEG tiles covering the whole source
// into outDir (0001.jpg …). One FFmpeg invocation; low resolution, cached by the
// caller. Returns the tile file names in order.
func (t Tool) Thumbnails(ctx context.Context, src, outDir string, durationMs int64, count int) ([]string, error) {
	if t.FFmpeg == "" {
		return nil, errors.New("ffmpeg not available")
	}
	if count < 4 || count > 200 {
		return nil, errors.New("thumbnail count out of range")
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return nil, err
	}
	durSec := float64(durationMs) / 1000.0
	if durSec <= 0 {
		return nil, errors.New("unknown source duration")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	fps := float64(count) / durSec
	args := []string{"-hide_banner", "-loglevel", "error", "-y",
		"-i", src,
		"-vf", fmt.Sprintf("fps=%.6f,scale=160:-2", fps),
		"-frames:v", fmt.Sprintf("%d", count),
		"-q:v", "6",
		filepath.Join(outDir, "%04d.jpg")}
	if out, err := exec.CommandContext(ctx, t.FFmpeg, args...).CombinedOutput(); err != nil {
		return nil, fmt.Errorf("thumbnail generation failed: %v: %s", err, truncate(string(out), 300))
	}
	names := make([]string, 0, count)
	for i := 1; i <= count; i++ {
		name := fmt.Sprintf("%04d.jpg", i)
		if _, err := os.Stat(filepath.Join(outDir, name)); err != nil {
			continue
		}
		names = append(names, name)
	}
	if len(names) == 0 {
		return nil, errors.New("thumbnail generation produced no tiles")
	}
	return names, nil
}
