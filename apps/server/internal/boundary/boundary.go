package boundary

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"math"
	"sort"
)

// Frame is one sampled feature frame reduced to motion energy.
type Frame struct {
	TMs      int64   `json:"tMs"`
	Activity float64 `json:"activity"`
	Coverage float64 `json:"coverage"`
}

type Landmark struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	Z float64 `json:"z"`
}

type rawFrame struct {
	TMs  int64 `json:"tMs"`
	Hands struct {
		Left  []Landmark `json:"left"`
		Right []Landmark `json:"right"`
	} `json:"hands"`
	Pose []Landmark `json:"pose"`
	Face []Landmark `json:"face"`
	Coverage struct {
		Hands float64 `json:"hands"`
		Pose  float64 `json:"pose"`
		Face  float64 `json:"face"`
	} `json:"coverage"`
}

type Anchor struct {
	TMs  int64
	Type string
	// StartMs bounds the search: the previous timeline event (previous Next,
	// rejection or dismissal). Without it, continuous activity makes the
	// motion-onset scan run back to the start of the recording.
	StartMs int64
}

type Proposal struct {
	StartMs       int64
	EndMs         int64
	Confidence    float64
	UncertaintyMs int64
	Note          string
}

type Negative struct {
	StartMs    int64
	EndMs      int64
	Class      string
	Confidence float64
}

const (
	MinSignMs     = 300
	MaxBackMs     = 4500
	MaxForwardMs  = 1200
	AlgorithmVer  = "boundary-v1"
)

// ParseFeatures computes per-frame motion energy from the worker JSONL artifact.
// It tolerates missing landmarks: frames without points contribute zero coverage.
func ParseFeatures(r io.Reader) ([]Frame, error) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 8<<20)
	var raws []rawFrame
	for sc.Scan() {
		line := sc.Bytes()
		if len(line) == 0 || line[0] != '{' {
			continue
		}
		var rf rawFrame
		if err := json.Unmarshal(line, &rf); err != nil {
			continue
		}
		if !bytes.Contains(line, []byte(`"tMs"`)) {
			continue
		}
		raws = append(raws, rf)
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	points := func(rf rawFrame) []Landmark {
		pts := make([]Landmark, 0, 33+42)
		if rf.Coverage.Hands > 0 {
			pts = append(pts, rf.Hands.Left...)
			pts = append(pts, rf.Hands.Right...)
		}
		if rf.Coverage.Pose > 0 {
			pts = append(pts, rf.Pose...)
		}
		return pts
	}
	meanMove := func(a, b []Landmark) float64 {
		n := len(a)
		if len(b) < n {
			n = len(b)
		}
		if n == 0 {
			return 0
		}
		sum := 0.0
		for k := 0; k < n; k++ {
			dx, dy := b[k].X-a[k].X, b[k].Y-a[k].Y
			sum += math.Hypot(dx, dy)
		}
		return sum / float64(n)
	}
	out := make([]Frame, 0, len(raws))
	for i, rf := range raws {
		cov := (rf.Coverage.Hands + rf.Coverage.Pose + rf.Coverage.Face) / 3.0
		act := 0.0
		if i > 0 {
			prev := raws[i-1]
			dt := float64(rf.TMs-prev.TMs) / 1000.0
			if dt > 0 {
				body := meanMove(points(prev), points(rf)) / dt
				// Facial continuation: a held sign with an active expression is
				// still signing, so face motion can keep the window alive at a
				// reduced weight. Hands and arms always dominate.
				face := 0.0
				if rf.Coverage.Face > 0 && prev.Coverage.Face > 0 {
					face = meanMove(prev.Face, rf.Face) / dt
				}
				act = math.Max(body, face*0.4)
			}
		}
		out = append(out, Frame{TMs: rf.TMs, Activity: act, Coverage: cov})
	}
	return smooth(out), nil
}

func smooth(frames []Frame) []Frame {
	if len(frames) < 3 {
		return frames
	}
	out := make([]Frame, len(frames))
	copy(out, frames)
	for i := 1; i < len(frames)-1; i++ {
		out[i].Activity = (frames[i-1].Activity + 2*frames[i].Activity + frames[i+1].Activity) / 4
		out[i].Coverage = (frames[i-1].Coverage + 2*frames[i].Coverage + frames[i+1].Coverage) / 4
	}
	return out
}

func quantile(vals []float64, q float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	s := append([]float64(nil), vals...)
	sort.Float64s(s)
	i := int(q * float64(len(s)-1))
	return s[i]
}

func threshold(frames []Frame) float64 {
	acts := make([]float64, 0, len(frames))
	for _, f := range frames {
		if f.Activity > 0 {
			acts = append(acts, f.Activity)
		}
	}
	if len(acts) == 0 {
		return 0.01
	}
	lo, hi := quantile(acts, 0.5), quantile(acts, 0.85)
	t := lo + 0.4*(hi-lo)
	if t < 0.004 {
		t = 0.004
	}
	if t > 0.06 {
		t = 0.06
	}
	return t
}

func quantileSorted(vals []float64, q float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	i := int(q * float64(len(vals)-1))
	if i < 0 {
		i = 0
	}
	if i >= len(vals) {
		i = len(vals) - 1
	}
	return vals[i]
}

// Propose builds reviewable windows around weak Next anchors. It never clips or
// approves silently; every result carries confidence and uncertainty.
func Propose(frames []Frame, anchors []Anchor, durationMs int64) ([]Proposal, []Negative) {
	if durationMs <= 0 {
		if len(frames) > 0 {
			durationMs = frames[len(frames)-1].TMs
		} else if len(anchors) > 0 {
			durationMs = anchors[len(anchors)-1].TMs
		}
	}
	if len(frames) == 0 {
		return fallback(anchors, durationMs)
	}
	thr := threshold(frames)
	stepMs := int64(100)
	if len(frames) > 1 {
		stepMs = frames[len(frames)-1].TMs / int64(len(frames)-1)
		if stepMs < 33 {
			stepMs = 33
		}
	}
	active := func(t int64) bool {
		f := at(frames, t)
		return f.Activity >= thr && f.Coverage > 0.05
	}


	proposals := make([]Proposal, 0, len(anchors))
	used := make([]struct{ s, e int64 }, 0, len(anchors))
	for _, a := range anchors {
		end := a.TMs
		// The Next press usually happens just after the sign; extend to where motion settles.
		limit := a.TMs + MaxForwardMs
		if limit > durationMs {
			limit = durationMs
		}
		for t := a.TMs; t <= limit; t += stepMs {
			if !active(t) && !active(t+stepMs) && t >= a.TMs-100 {
				end = t
				break
			}
			end = t
		}
		if end <= a.TMs-100 {
			end = a.TMs + 200
		}
		start := int64(-1)
		// Walk back from the settled end through the active run; stop at a quiet
		// stretch. This finds the motion onset without any fixed offset.
		wasQuiet := 0
		for t := end; t >= 0; t -= stepMs {
			if active(t) {
				start = t
				wasQuiet = 0
			} else {
				wasQuiet++
				if wasQuiet >= 3 && start >= 0 {
					break
				}
			}
		}
		if a.StartMs > 0 && (start < a.StartMs || start < 0) {
			start = a.StartMs
		}
		if start < 0 || start > end-MinSignMs+stepMs {
			start = end - 2500
			if start < 0 {
				start = 0
			}
		}
		if end-start < MinSignMs {
			start = end - MinSignMs
			if start < 0 {
				start = 0
			}
		}
		inside := 0.0
		cnt := 0
		cov := 0.0
		for t := start; t <= end; t += stepMs {
			f := at(frames, t)
			inside += f.Activity
			cov += f.Coverage
			cnt++
		}
		if cnt > 0 {
			inside /= float64(cnt)
			cov /= float64(cnt)
		}
		contrast := inside / (thr + 1e-6)
		conf := 0.30 + 0.25*math.Min(1, contrast/2.5) + 0.25*math.Min(1, cov/0.6)
		if conf > 0.9 {
			conf = 0.9
		}
		if conf < 0.2 {
			conf = 0.2
		}
		unc := stepMs*2 + abs64(a.TMs-end)
		proposals = append(proposals, Proposal{StartMs: start, EndMs: end, Confidence: conf, UncertaintyMs: unc,
			Note: "proposal from motion onset and Next anchor; review required"})
		used = append(used, struct{ s, e int64 }{start, end})
	}
	return proposals, negatives(frames, thr, used, durationMs, stepMs)
}

func fallback(anchors []Anchor, durationMs int64) ([]Proposal, []Negative) {
	out := make([]Proposal, 0, len(anchors))
	for _, a := range anchors {
		s := a.TMs - 1500
		if s < 0 {
			s = 0
		}
		e := a.TMs
		if e > durationMs && durationMs > 0 {
			e = durationMs
		}
		out = append(out, Proposal{StartMs: s, EndMs: e, Confidence: 0.25, UncertaintyMs: 750,
			Note: "features unavailable: anchor-only proposal at low confidence; review required"})
	}
	return out, nil
}

func negatives(frames []Frame, thr float64, used []struct{ s, e int64 }, durationMs, stepMs int64) []Negative {
	overlaps := func(s, e int64) bool {
		for _, u := range used {
			if s < u.e && e > u.s {
				return true
			}
		}
		return false
	}
	var out []Negative
	addSpan := func(pred func(f Frame) bool, class string) {
		var runStart int64 = -1
		for i := 0; i < len(frames); i++ {
			f := frames[i]
			if pred(f) {
				if runStart < 0 {
					runStart = f.TMs
				}
				if i == len(frames)-1 || !pred(frames[i+1]) {
					if f.TMs-runStart >= 800 && !overlaps(runStart, f.TMs) && len(out) < 6 {
						out = append(out, Negative{StartMs: runStart, EndMs: f.TMs, Class: class, Confidence: 0.45})
					}
					runStart = -1
				}
			} else {
				runStart = -1
			}
		}
	}
	addSpan(func(f Frame) bool { return f.Activity < thr*0.7 }, "idle")
	addSpan(func(f Frame) bool { return f.Activity > thr*1.8 }, "unrelated_movement")
	if len(frames) > 2 {
		covSum := 0.0
		for _, f := range frames {
			covSum += f.Coverage
		}
		if covSum/float64(len(frames)) < 0.10 {
			out = append(out, Negative{StartMs: 0, EndMs: durationMs, Class: "no_signer", Confidence: 0.5})
		}
	}
	return out
}

// at returns the nearest frame at or before t (linear scan is bounded by session length).
func at(frames []Frame, t int64) Frame {
	if t <= frames[0].TMs {
		return frames[0]
	}
	lo, hi := 0, len(frames)-1
	for lo < hi {
		mid := (lo + hi + 1) / 2
		if frames[mid].TMs <= t {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	return frames[lo]
}

func abs64(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}
