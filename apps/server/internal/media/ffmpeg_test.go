package media

import (
	"context"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestLastPacketEndMs(t *testing.T) {
	if got := lastPacketEndMs("0.000000,0.033000,1\n65.960000,0.033000,1\n65.990000,0.033000,1\n"); got != 66023 {
		t.Fatalf("got %d", got)
	}
	if got := lastPacketEndMs(""); got != 0 {
		t.Fatalf("empty got %d", got)
	}
}

const testFrameBytes = 64 * 64 * 3

func runTool(t *testing.T, bin string, args ...string) []byte {
	t.Helper()
	out, err := exec.Command(bin, args...).CombinedOutput()
	if err != nil {
		t.Fatalf("%s %v: %v: %s", filepath.Base(bin), args, err, out)
	}
	return out
}

func framePTSMs(t *testing.T, tools Tool, path string) []int64 {
	t.Helper()
	out := runTool(t, tools.FFprobe, "-v", "error", "-select_streams", "v:0",
		"-show_entries", "frame=pts_time", "-of", "csv=p=0", path)
	pts := []int64{}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		field := strings.SplitN(strings.TrimSpace(line), ",", 2)[0]
		v, err := strconv.ParseFloat(field, 64)
		if err != nil {
			continue
		}
		pts = append(pts, int64(math.Round(v*1000)))
	}
	return pts
}

// rawFrames decodes a 64x64 RGB24 video into one slice per frame. It is used to
// identify which source frames ended up in a clip across a lossy re-encode.
func rawFrames(t *testing.T, tools Tool, path string) [][]byte {
	t.Helper()
	out := runTool(t, tools.FFmpeg, "-hide_banner", "-loglevel", "error",
		"-i", path, "-f", "rawvideo", "-pix_fmt", "rgb24", "-")
	if len(out) == 0 || len(out)%testFrameBytes != 0 {
		t.Fatalf("decoded %d bytes, not whole %dx%d frames", len(out), 64, 64)
	}
	frames := make([][]byte, 0, len(out)/testFrameBytes)
	for i := 0; i < len(out); i += testFrameBytes {
		frames = append(frames, out[i:i+testFrameBytes])
	}
	return frames
}

func frameDistance(a, b []byte) uint64 {
	var sum uint64
	for i := 0; i < len(a) && i < len(b); i++ {
		d := int(a[i]) - int(b[i])
		sum += uint64(d * d)
	}
	return sum
}

// matchClipFrames maps every decoded clip frame back to its source frame index.
func matchClipFrames(t *testing.T, clip, source [][]byte) []int {
	t.Helper()
	mapped := make([]int, 0, len(clip))
	for n, f := range clip {
		best, bestDist := -1, uint64(math.MaxUint64)
		for i := range source {
			if d := frameDistance(f, source[i]); d < bestDist {
				best, bestDist = i, d
			}
		}
		if best < 0 {
			t.Fatalf("clip frame %d matched no source frame", n)
		}
		mapped = append(mapped, best)
	}
	return mapped
}

func wantedFrames(pts []int64, startMs, endMs int64) []int {
	out := []int{}
	for i, ms := range pts {
		if ms >= startMs && ms < endMs {
			out = append(out, i)
		}
	}
	return out
}

func assertClipFrames(t *testing.T, label string, got, want []int) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: clip has %d frames, want %d\n got=%v\nwant=%v", label, len(got), len(want), got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("%s: frame %d is source #%d, want #%d\n got=%v\nwant=%v",
				label, i, got[i], want[i], got, want)
		}
	}
}

// TestCutUsesAbsoluteHalfOpenSourceBounds reproduces the served MediaRecorder
// defect: a fast input seek followed by a relative duration can drop the first
// eligible frame and include a frame at/after the absolute end when source
// timestamps are VFR or off-grid. Cut must keep exactly
// startMs <= sourcePTS < endMs.
func TestCutUsesAbsoluteHalfOpenSourceBounds(t *testing.T) {
	tools := Locate("", "")
	if !tools.Available() {
		t.Skip("ffmpeg/ffprobe not available")
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "vfr.webm")
	// 30 fps pattern with a +20 ms offset and a 0/4/8 ms jitter cycle: frames
	// are dense (so duration validation applies) but never on the seek grid.
	runTool(t, tools.FFmpeg, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30:duration=7.5",
		"-vf", "settb=1/1000,setpts=PTS-STARTPTS+20+4*(N-3*floor(N/3))",
		"-fps_mode", "passthrough", "-c:v", "libvpx-vp9", "-b:v", "300k", "-an", src)

	pts := framePTSMs(t, tools, src)
	if len(pts) < 200 {
		t.Fatalf("synthetic source has %d frames", len(pts))
	}
	source := rawFrames(t, tools, src)
	if len(source) != len(pts) {
		t.Fatalf("source decoded %d frames but reported %d timestamps", len(source), len(pts))
	}
	srcBefore, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}

	firstWanted := -1
	for i, ms := range pts {
		if ms >= 610 {
			firstWanted = i
			break
		}
	}
	if firstWanted < 0 || pts[firstWanted] == 610 {
		t.Fatalf("fixture must start off-grid after 610ms, got %+v", pts)
	}
	lastWanted := 0
	for i, ms := range pts {
		if ms < 2350 {
			lastWanted = i
		}
	}
	if pts[lastWanted+1] < 2350 || pts[lastWanted+1] > 2450 {
		t.Fatalf("fixture needs an out-of-range frame just past 2350ms, got %d", pts[lastWanted+1])
	}

	// Dense interval: the old relative-duration command included the frame at
	// ~2.367s and dropped the frame at ~0.633s.
	out := filepath.Join(dir, "clip.mp4")
	if err := tools.Cut(context.Background(), src, out, 610, 2350); err != nil {
		t.Fatalf("cut: %v", err)
	}
	if _, err := os.Stat(out + ".part.mp4"); !os.IsNotExist(err) {
		t.Fatalf("partial clip left behind: %v", err)
	}
	assertClipFrames(t, "dense interval", matchClipFrames(t, rawFrames(t, tools, out), source),
		wantedFrames(pts, 610, 2350))
	if dur, derr := tools.ProbeDurationMs(context.Background(), out); derr != nil {
		t.Fatalf("probe clip: %v", derr)
	} else if dur < 1740-120 || dur > 1740+120 {
		t.Fatalf("clip duration %dms outside the existing +/-120ms validation for 1740ms", dur)
	}
	if cpts := framePTSMs(t, tools, out); len(cpts) == 0 || cpts[0] != 0 {
		t.Fatalf("clip must be rebased to 0, first frame pts=%v", cpts)
	}

	// Non-zero input seek path (start beyond the preroll).
	out2 := filepath.Join(dir, "clip-seek.mp4")
	if err := tools.Cut(context.Background(), src, out2, 6200, 6500); err != nil {
		t.Fatalf("cut with seek: %v", err)
	}
	assertClipFrames(t, "seeked interval", matchClipFrames(t, rawFrames(t, tools, out2), source),
		wantedFrames(pts, 6200, 6500))

	// Half-open end: a frame whose source PTS equals endMs is excluded.
	k := len(pts) / 2
	for k < len(pts) && pts[k] < 3000 {
		k++
	}
	endExact := pts[k]
	out3 := filepath.Join(dir, "clip-halfopen.mp4")
	if err := tools.Cut(context.Background(), src, out3, 1000, endExact); err != nil {
		t.Fatalf("cut to exact frame boundary: %v", err)
	}
	got3 := matchClipFrames(t, rawFrames(t, tools, out3), source)
	want3 := wantedFrames(pts, 1000, endExact)
	assertClipFrames(t, "half-open end", got3, want3)
	if len(got3) > 0 && got3[len(got3)-1] == k {
		t.Fatalf("frame at exactly endMs=%d was included", endExact)
	}

	srcAfter, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	if string(srcBefore) != string(srcAfter) {
		t.Fatal("Cut modified the immutable source")
	}
}
