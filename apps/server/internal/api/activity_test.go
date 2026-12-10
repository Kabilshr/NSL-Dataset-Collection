package api

import "testing"

func f(v float64) *float64 { return &v }

func TestQuietPointRequiresTrackedLowMovement(t *testing.T) {
	quiet := func(p activityPoint) bool {
		if p.Left == nil && p.Right == nil {
			return false
		}
		lowHand := func(v *float64) bool { return v == nil || *v < 0.10 }
		if !lowHand(p.Left) || !lowHand(p.Right) {
			return false
		}
		if p.Arms != nil && *p.Arms >= 0.15 {
			return false
		}
		if p.Face != nil && *p.Face >= 0.15 {
			return false
		}
		return true
	}
	cases := []struct {
		name string
		p    activityPoint
		want bool
	}{
		{"static tracked hands", activityPoint{Left: f(0.02), Right: f(0.01), Arms: f(0.05), Face: f(0.03)}, true},
		{"missing tracking only", activityPoint{Left: nil, Right: nil}, false},
		{"one hand moving", activityPoint{Left: f(0.5), Right: f(0.01)}, false},
		{"arms moving", activityPoint{Left: f(0.01), Right: f(0.01), Arms: f(0.6)}, false},
		{"face active", activityPoint{Left: f(0.01), Right: f(0.01), Face: f(0.4)}, false},
	}
	for _, c := range cases {
		if got := quiet(c.p); got != c.want {
			t.Fatalf("%s: got %v want %v", c.name, got, c.want)
		}
	}
}

func TestDownsamplePreservesGaps(t *testing.T) {
	pts := []activityPoint{
		{TMs: 0, Left: f(0.5)}, {TMs: 250, Left: nil}, {TMs: 500, Left: nil}, {TMs: 750, Left: f(0.2)},
	}
	out := downsample(pts, 0, 1000, 4)
	if len(out) != 4 {
		t.Fatalf("want 4 buckets, got %d", len(out))
	}
	if out[1].Left != nil || out[2].Left != nil {
		t.Fatalf("untracked buckets must stay null: %+v", out)
	}
}
