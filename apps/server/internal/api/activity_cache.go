package api

import (
	"bufio"
	"encoding/json"
	"math"
	"os"
	"sort"
	"sync"
	"time"
)

// Movement activity for the review timeline. Derived on demand from the existing
// features-v1 artifact; cached in memory keyed by (session, feature mtime,
// algorithm version). Never re-runs MediaPipe. Missing tracking is null (not 0).

type activityPoint struct {
	TMs   int64      `json:"tMs"`
	Left  *float64   `json:"left"`
	Right *float64   `json:"right"`
	Arms  *float64   `json:"arms"`
	Face  *float64   `json:"face"`
}

type activityEntry struct {
	mtime  time.Time
	points []activityPoint
}

type activityCache struct {
	mu      sync.Mutex
	entries map[string]activityEntry
}

const activityAlgorithmVersion = "activity-v1"
const activityBucketMs = 250

func newActivityCache() *activityCache { return &activityCache{entries: map[string]activityEntry{}} }

type rawLM struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

type rawActivityFrame struct {
	TMs   int64 `json:"tMs"`
	Hands struct {
		Left  []rawLM `json:"left"`
		Right []rawLM `json:"right"`
	} `json:"hands"`
	Pose []rawLM `json:"pose"`
	Face []rawLM `json:"face"`
}

func disp(a, b []rawLM) (float64, bool) {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	if n == 0 {
		return 0, false
	}
	sum := 0.0
	for i := 0; i < n; i++ {
		dx, dy := b[i].X-a[i].X, b[i].Y-a[i].Y
		sum += math.Hypot(dx, dy)
	}
	return sum / float64(n), true
}

func p95(vals []float64) float64 {
	if len(vals) == 0 {
		return 1
	}
	s := append([]float64(nil), vals...)
	sort.Float64s(s)
	idx := int(0.95 * float64(len(s)-1))
	if s[idx] <= 1e-9 {
		return 1
	}
	return s[idx]
}

func normalize(ptr *float64, denom float64) *float64 {
	if ptr == nil {
		return nil
	}
	v := *ptr / denom
	if v > 1 {
		v = 1
	}
	if v < 0 {
		v = 0
	}
	return &v
}

// buildActivity parses the artifact and returns fixed 250 ms buckets.
func buildActivity(path string) ([]activityPoint, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 16<<20)
	var prev *rawActivityFrame
	type acc struct {
		left, right, arms, face sumAcc
	}
	buckets := map[int64]*acc{}
	var order []int64
	for sc.Scan() {
		line := sc.Bytes()
		if len(line) < 2 || line[0] != '{' {
			continue
		}
		var rf rawActivityFrame
		if err := json.Unmarshal(line, &rf); err != nil {
			continue
		}
		if prev != nil {
			dt := float64(rf.TMs-prev.TMs) / 1000.0
			if dt > 0 {
				key := (rf.TMs / activityBucketMs) * activityBucketMs
				a := buckets[key]
				if a == nil {
					a = &acc{}
					buckets[key] = a
					order = append(order, key)
				}
				if v, ok := disp(prev.Hands.Left, rf.Hands.Left); ok {
					a.left.add(v / dt)
				}
				if v, ok := disp(prev.Hands.Right, rf.Hands.Right); ok {
					a.right.add(v / dt)
				}
				if v, ok := disp(prev.Pose, rf.Pose); ok {
					a.arms.add(v / dt)
				}
				if v, ok := disp(prev.Face, rf.Face); ok {
					a.face.add(v / dt)
				}
			}
		}
		prev = &rf
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	sort.Slice(order, func(i, j int) bool { return order[i] < order[j] })
	points := make([]activityPoint, 0, len(order))
	var allLeft, allRight, allArms, allFace []float64
	for _, k := range order {
		a := buckets[k]
		p := activityPoint{TMs: k}
		if v, ok := a.left.mean(); ok {
			p.Left = &v
			allLeft = append(allLeft, v)
		}
		if v, ok := a.right.mean(); ok {
			p.Right = &v
			allRight = append(allRight, v)
		}
		if v, ok := a.arms.mean(); ok {
			p.Arms = &v
			allArms = append(allArms, v)
		}
		if v, ok := a.face.mean(); ok {
			p.Face = &v
			allFace = append(allFace, v)
		}
		points = append(points, p)
	}
	dL, dR, dA, dF := p95(allLeft), p95(allRight), p95(allArms), p95(allFace)
	for i := range points {
		points[i].Left = normalize(points[i].Left, dL)
		points[i].Right = normalize(points[i].Right, dR)
		points[i].Arms = normalize(points[i].Arms, dA)
		points[i].Face = normalize(points[i].Face, dF)
	}
	return points, nil
}

type sumAcc struct {
	sum float64
	n   int
}

func (s *sumAcc) add(v float64) {
	s.sum += v
	s.n++
}

func (s sumAcc) mean() (float64, bool) {
	if s.n == 0 {
		return 0, false
	}
	return s.sum / float64(s.n), true
}

// downsample aggregates points into at most `buckets` bins covering [from,to].
func downsample(points []activityPoint, from, to int64, buckets int) []activityPoint {
	if buckets < 4 {
		buckets = 4
	}
	if buckets > 1000 {
		buckets = 1000
	}
	if to <= from {
		return []activityPoint{}
	}
	span := float64(to-from) / float64(buckets)
	out := make([]activityPoint, 0, buckets)
	for i := 0; i < buckets; i++ {
		lo := from + int64(float64(i)*span)
		hi := from + int64(float64(i+1)*span)
		agg := activityPoint{TMs: lo}
		var l, r, a, f sumAcc
		for _, p := range points {
			if p.TMs < lo || p.TMs >= hi {
				continue
			}
			if p.Left != nil {
				l.add(*p.Left)
			}
			if p.Right != nil {
				r.add(*p.Right)
			}
			if p.Arms != nil {
				a.add(*p.Arms)
			}
			if p.Face != nil {
				f.add(*p.Face)
			}
		}
		if v, ok := l.mean(); ok {
			agg.Left = &v
		}
		if v, ok := r.mean(); ok {
			agg.Right = &v
		}
		if v, ok := a.mean(); ok {
			agg.Arms = &v
		}
		if v, ok := f.mean(); ok {
			agg.Face = &v
		}
		out = append(out, agg)
	}
	return out
}

// activityFor loads/caches the session activity points.
func (c *activityCache) activityFor(key, featuresPath string) ([]activityPoint, error) {
	fi, err := os.Stat(featuresPath)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	if e, ok := c.entries[key]; ok && e.mtime.Equal(fi.ModTime()) {
		points := e.points
		c.mu.Unlock()
		return points, nil
	}
	c.mu.Unlock()
	points, err := buildActivity(featuresPath)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.entries[key] = activityEntry{mtime: fi.ModTime(), points: points}
	c.mu.Unlock()
	return points, nil
}
