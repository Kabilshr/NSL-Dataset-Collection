package media

import (
	"bufio"
	"context"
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

// ConcatBytes concatenates MediaRecorder fragments in order and returns the sha256.
// Fragments of one recording are raw continuations, so byte concatenation is correct.
func ConcatBytes(paths []string, out string) (int64, string, error) {
	if len(paths) == 0 {
		return 0, "", errors.New("no chunks to concatenate")
	}
	if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
		return 0, "", err
	}
	tmp := out + ".part"
	f, err := os.Create(tmp)
	if err != nil {
		return 0, "", err
	}
	h := sha256.New()
	w := bufio.NewWriterSize(io.MultiWriter(f, h), 1<<20)
	var total int64
	for _, p := range paths {
		in, err := os.Open(p)
		if err != nil {
			f.Close()
			os.Remove(tmp)
			return 0, "", fmt.Errorf("chunk missing: %s: %w", filepath.Base(p), err)
		}
		n, err := io.Copy(w, in)
		in.Close()
		if err != nil {
			f.Close()
			os.Remove(tmp)
			return 0, "", err
		}
		total += n
	}
	if err := w.Flush(); err != nil {
		f.Close()
		os.Remove(tmp)
		return 0, "", err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		os.Remove(tmp)
		return 0, "", err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return 0, "", err
	}
	if err := os.Rename(tmp, out); err != nil {
		os.Remove(tmp)
		return 0, "", err
	}
	if dir, err := os.Open(filepath.Dir(out)); err == nil {
		dir.Sync()
		dir.Close()
	}
	return total, hex.EncodeToString(h.Sum(nil)), nil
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
