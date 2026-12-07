package boundary

import (
	"math"
	"testing"
)

// Score captures the deterministic boundary-error metrics that will later be
// evaluated against manually annotated NSL footage.
type Score struct {
	StartErrorMs float64
	EndErrorMs   float64
	OverlapIoU   float64
	MissedFrames float64 // fraction of reference frames outside the proposal
	ExcessFrames float64 // fraction of proposal frames outside the reference
}

// Evaluate scores one proposal against one reference annotation (start/end in
// ms) over the sampled frame grid. Zero-valued frames are skipped.
func Evaluate(p, ref Proposal, stepMs int64) Score {
	iou := 0.0
	{
		inter := min64(p.EndMs, ref.EndMs) - max64(p.StartMs, ref.StartMs)
		union := max64(p.EndMs, ref.EndMs) - min64(p.StartMs, ref.StartMs)
		if union > 0 {
			iou = float64(max64(0, inter)) / float64(union)
		}
	}
	count := func(a, b, c, d int64) int {
		lo, hi := max64(a, c), min64(b, d)
		if hi <= lo {
			return 0
		}
		return int((hi - lo) / stepMs)
	}
	refFrames := count(ref.StartMs, ref.EndMs, ref.StartMs, ref.EndMs)
	missed := 0
	if refFrames > 0 {
		missed = refFrames - count(p.StartMs, p.EndMs, ref.StartMs, ref.EndMs)
	}
	proposalFrames := count(p.StartMs, p.EndMs, p.StartMs, p.EndMs)
	excess := 0
	if proposalFrames > 0 {
		excess = proposalFrames - count(p.StartMs, p.EndMs, ref.StartMs, ref.EndMs)
	}
	return Score{
		StartErrorMs: math.Abs(float64(p.StartMs - ref.StartMs)),
		EndErrorMs:   math.Abs(float64(p.EndMs - ref.EndMs)),
		OverlapIoU:   iou,
		MissedFrames: float64(missed) / math.Max(1, float64(refFrames)),
		ExcessFrames: float64(excess) / math.Max(1, float64(proposalFrames)),
	}
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

// Aggregate averages a set of per-sample scores.
func Aggregate(scores []Score) Score {
	if len(scores) == 0 {
		return Score{}
	}
	var out Score
	for _, s := range scores {
		out.StartErrorMs += s.StartErrorMs
		out.EndErrorMs += s.EndErrorMs
		out.OverlapIoU += s.OverlapIoU
		out.MissedFrames += s.MissedFrames
		out.ExcessFrames += s.ExcessFrames
	}
	n := float64(len(scores))
	return Score{
		StartErrorMs: out.StartErrorMs / n,
		EndErrorMs:   out.EndErrorMs / n,
		OverlapIoU:   out.OverlapIoU / n,
		MissedFrames: out.MissedFrames / n,
		ExcessFrames: out.ExcessFrames / n,
	}
}

func TestEvaluatePerfectMatch(t *testing.T) {
	s := Evaluate(Proposal{StartMs: 1000, EndMs: 2000}, Proposal{StartMs: 1000, EndMs: 2000}, 100)
	if s.OverlapIoU != 1 || s.StartErrorMs != 0 || s.EndErrorMs != 0 || s.MissedFrames != 0 || s.ExcessFrames != 0 {
		t.Fatalf("perfect match scored wrong: %+v", s)
	}
}

func TestEvaluateDisjoint(t *testing.T) {
	s := Evaluate(Proposal{StartMs: 0, EndMs: 500}, Proposal{StartMs: 2000, EndMs: 3000}, 100)
	if s.OverlapIoU != 0 || s.MissedFrames != 1 || s.ExcessFrames != 1 {
		t.Fatalf("disjoint scored wrong: %+v", s)
	}
}

func TestAggregateAverages(t *testing.T) {
	agg := Aggregate([]Score{
		{OverlapIoU: 1, StartErrorMs: 0, EndErrorMs: 0},
		{OverlapIoU: 0.5, StartErrorMs: 100, EndErrorMs: 300},
	})
	if agg.OverlapIoU != 0.75 || agg.StartErrorMs != 50 || agg.EndErrorMs != 150 {
		t.Fatalf("aggregate wrong: %+v", agg)
	}
}
