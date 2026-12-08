package boundary

import (
	"strings"
	"testing"
)

func mkFrames(n int, activeFrom, activeTo int64, step int64) []Frame {
	out := make([]Frame, n)
	for i := range out {
		t := int64(i) * step
		act := 0.001
		if t >= activeFrom && t <= activeTo {
			act = 0.08
		}
		out[i] = Frame{TMs: t, Activity: act, Coverage: 0.9}
	}
	return out
}

func TestProposeUsesMotionOnsetNotFixedOffset(t *testing.T) {
	frames := mkFrames(100, 1500, 3400, 100)
	props, _ := Propose(frames, []Anchor{{TMs: 3500, Type: "next"}}, 10000)
	if len(props) != 1 {
		t.Fatalf("want 1 proposal, got %d", len(props))
	}
	p := props[0]
	if p.StartMs < 1200 || p.StartMs > 1700 {
		t.Fatalf("start %d not near motion onset 1500", p.StartMs)
	}
	if p.EndMs < 3400 || p.EndMs > 3700 {
		t.Fatalf("end %d not near motion end 3400", p.EndMs)
	}
	if p.Confidence <= 0 || p.Confidence > 0.9 {
		t.Fatalf("confidence out of range: %f", p.Confidence)
	}
	if p.UncertaintyMs <= 0 {
		t.Fatalf("uncertainty must be reported")
	}
}

func TestFallbackWhenFeaturesMissing(t *testing.T) {
	props, negs := Propose(nil, []Anchor{{TMs: 3000}}, 5000)
	if len(props) != 1 || len(negs) != 0 {
		t.Fatalf("want 1 proposal, 0 negatives")
	}
	if props[0].Confidence > 0.3 {
		t.Fatalf("fallback must be low confidence, got %f", props[0].Confidence)
	}
	if props[0].EndMs > 5000 || props[0].StartMs < 0 {
		t.Fatalf("bounds not clamped: %+v", props[0])
	}
}

func TestNegativeCandidatesDoNotOverlap(t *testing.T) {
	frames := mkFrames(120, 3000, 4200, 100)
	props, negs := Propose(frames, []Anchor{{TMs: 4300}}, 12000)
	if len(props) != 1 {
		t.Fatalf("want proposal")
	}
	foundIdle := false
	for _, n := range negs {
		if n.Class == "idle" {
			foundIdle = true
		}
		for _, p := range props {
			if n.StartMs < p.EndMs && n.EndMs > p.StartMs {
				t.Fatalf("negative overlaps proposal: %+v vs %+v", n, p)
			}
		}
	}
	if !foundIdle {
		t.Fatalf("expected idle negatives, got %+v", negs)
	}
}

func TestParseFeaturesMonotonicAndCoverage(t *testing.T) {
	jsonl := `{"tMs":0,"hands":{"left":[{"x":0.1,"y":0.1,"z":0}],"right":[]},"pose":[],"face":[],"coverage":{"hands":0.5,"pose":0,"face":0}}
{"tMs":100,"hands":{"left":[{"x":0.2,"y":0.1,"z":0}],"right":[]},"pose":[],"face":[],"coverage":{"hands":0.5,"pose":0,"face":0}}
`
	frames, err := ParseFeatures(strings.NewReader(jsonl))
	if err != nil {
		t.Fatal(err)
	}
	if len(frames) != 2 || frames[1].TMs != 100 {
		t.Fatalf("bad frames: %+v", frames)
	}
	if frames[1].Activity <= 0 {
		t.Fatalf("expected motion energy")
	}
}

func TestStaticHoldStillProducesReviewableWindow(t *testing.T) {
	frames := mkFrames(80, 0, 0, 100) // no movement at all (static hold / idle)
	frames[30].Activity = 0.05
	props, _ := Propose(frames, []Anchor{{TMs: 3200}}, 8000)
	if len(props) != 1 {
		t.Fatalf("want one proposal")
	}
	p := props[0]
	if p.EndMs <= p.StartMs || p.StartMs < 0 || p.EndMs > 8000 {
		t.Fatalf("invalid bounds for static hold: %+v", p)
	}
	if p.Confidence >= 0.9 {
		t.Fatalf("static hold must not be high confidence")
	}
}

func TestMissingLandmarksFallBackSafely(t *testing.T) {
	jsonl := `{"tMs":0,"hands":{"left":[],"right":[]},"pose":[],"face":[],"coverage":{"hands":0,"pose":0,"face":0}}
{"tMs":100,"hands":{"left":[],"right":[]},"pose":[],"face":[],"coverage":{"hands":0,"pose":0,"face":0}}
{"tMs":200,"hands":{"left":[],"right":[]},"pose":[],"face":[],"coverage":{"hands":0,"pose":0,"face":0}}
`
	frames, err := ParseFeatures(strings.NewReader(jsonl))
	if err != nil {
		t.Fatal(err)
	}
	props, negs := Propose(frames, []Anchor{{TMs: 200}}, 400)
	if len(props) != 1 {
		t.Fatalf("want a proposal even with no landmarks")
	}
	if props[0].EndMs < props[0].StartMs {
		t.Fatalf("bad bounds")
	}
	found := false
	for _, n := range negs {
		if n.Class == "no_signer" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected no_signer negative, got %+v", negs)
	}
}

func TestTwoSignsProduceDistinctWindows(t *testing.T) {
	frames := make([]Frame, 200)
	for i := range frames {
		t := int64(i) * 100
		act := 0.001
		if (t >= 2000 && t <= 3200) || (t >= 9000 && t <= 10200) {
			act = 0.08
		}
		coverage := 0.9
		frames[i] = Frame{TMs: t, Activity: act, Coverage: coverage}
	}
	props, _ := Propose(frames, []Anchor{{TMs: 3300}, {TMs: 10300}}, 20000)
	if len(props) != 2 {
		t.Fatalf("want 2 proposals")
	}
	if props[0].EndMs == props[1].EndMs || props[0].StartMs == props[1].StartMs {
		t.Fatalf("two signs collapsed to one window: %+v", props)
	}
	if props[1].StartMs < 8000 {
		t.Fatalf("second window did not follow its own motion onset: %+v", props[1])
	}
}

func TestAnchorStartHintPreventsCumulativeWindows(t *testing.T) {
	// Continuous activity across the whole session must not make the start
	// collapse to zero for later repetitions.
	frames := mkFrames(300, 0, 30000, 100)
	for i := range frames {
		frames[i].Activity = 0.08
	}
	props, _ := Propose(frames, []Anchor{
		{TMs: 8000, StartMs: 5000},
		{TMs: 16000, StartMs: 8200},
		{TMs: 24000, StartMs: 16200},
	}, 30000)
	if len(props) != 3 {
		t.Fatalf("want 3")
	}
	if props[0].StartMs != 5000 || props[1].StartMs != 8200 || props[2].StartMs != 16200 {
		t.Fatalf("later windows must start at their own hint: %+v", props)
	}
}
