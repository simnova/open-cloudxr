package main

import (
	"errors"
	"strings"
	"testing"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

// passingEncodeCheckResult is a baseline in which every admitted pair
// completed on both eyes with a keyframe and no errors.
func passingEncodeCheckResult() encodeCheckResult {
	return encodeCheckResult{
		Submitted: 5,
		Admitted:  5,
		Busy:      0,
		Completed: [2]uint64{5, 5},
		Keys:      [2]uint64{1, 1},
	}
}

func TestEncodeCheckVerdict(t *testing.T) {
	cases := []struct {
		name    string
		mutate  func(*encodeCheckResult)
		wantErr string // substring; empty means the verdict must pass
	}{
		{"pass clean", func(r *encodeCheckResult) {}, ""},
		{
			"busy but passing",
			func(r *encodeCheckResult) {
				r.Submitted = 10
				r.Admitted = 7
				r.Busy = 3
				r.Completed = [2]uint64{7, 7}
			},
			"",
		},
		{
			"bad set",
			func(r *encodeCheckResult) { r.Bad = true; r.Error = "VT failure" },
			"Bad",
		},
		{
			"bad set carries stats error",
			func(r *encodeCheckResult) { r.Bad = true; r.Error = "VT failure" },
			"VT failure",
		},
		{
			"no pairs admitted",
			func(r *encodeCheckResult) { r.Admitted = 0; r.Submitted = 5; r.Busy = 5 },
			"no pairs admitted",
		},
		{
			"left eye no completed frames",
			func(r *encodeCheckResult) { r.Completed[0] = 0 },
			"left eye completed no frames",
		},
		{
			"right eye no completed frames",
			func(r *encodeCheckResult) { r.Completed[1] = 0 },
			"right eye completed no frames",
		},
		{
			"left eye no keyframe",
			func(r *encodeCheckResult) { r.Keys[0] = 0 },
			"left eye completed no keyframes",
		},
		{
			"right eye no keyframe",
			func(r *encodeCheckResult) { r.Keys[1] = 0 },
			"right eye completed no keyframes",
		},
		{
			"left eye nonzero status frames",
			func(r *encodeCheckResult) { r.ErrorFrames[0] = 2 },
			"left eye reported 2 frames with nonzero Status",
		},
		{
			"right eye nonzero status frames",
			func(r *encodeCheckResult) { r.ErrorFrames[1] = 1 },
			"right eye reported 1 frames with nonzero Status",
		},
		{
			"left eye completed fewer than admitted",
			func(r *encodeCheckResult) { r.Completed[0] = 3 },
			"left eye completed 3 frames, fewer than 5 admitted",
		},
		{
			"right eye completed fewer than admitted",
			func(r *encodeCheckResult) { r.Completed[1] = 4 },
			"right eye completed 4 frames, fewer than 5 admitted",
		},
		{
			"losing most admitted pairs fails",
			func(r *encodeCheckResult) {
				r.Submitted = 45
				r.Admitted = 45
				r.Completed = [2]uint64{1, 1}
			},
			"fewer than 45 admitted",
		},
		{
			"zero keyframes on both eyes fails",
			func(r *encodeCheckResult) { r.Keys = [2]uint64{0, 0} },
			"completed no keyframes",
		},
		{
			"invalid eye frames",
			func(r *encodeCheckResult) { r.InvalidFrames = 1 },
			"invalid eye",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := passingEncodeCheckResult()
			tc.mutate(&r)
			err := evaluateEncodeCheck(r)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("evaluateEncodeCheck(%+v) = %v, want pass", r, err)
				}
				return
			}
			if err == nil {
				t.Fatalf("evaluateEncodeCheck(%+v) = nil, want error containing %q", r, tc.wantErr)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("evaluateEncodeCheck(%+v) error = %q, want containing %q", r, err, tc.wantErr)
			}
		})
	}
}

// fakeEncodeCheckSession delivers frames to the counters only when Close
// runs (like the ffmpeg backend flushing on stdin close), and can mimic
// the Darwin backend, whose Stats returns zero after Close.
type fakeEncodeCheckSession struct {
	counters         *encodeCheckCounters
	preStats         encoder.Stats
	postCloseStats   encoder.Stats
	deliverOnClose   [2]int
	closeErr         error
	closed           bool
	closeCalls       int
	statsBeforeClose bool
}

func (f *fakeEncodeCheckSession) Stats() encoder.Stats {
	if f.closed {
		return f.postCloseStats
	}
	f.statsBeforeClose = true
	return f.preStats
}

func (f *fakeEncodeCheckSession) Close() error {
	f.closeCalls++
	if f.closed {
		return nil
	}
	f.closed = true
	for eye := 0; eye < 2; eye++ {
		for i := 0; i < f.deliverOnClose[eye]; i++ {
			f.counters.onFrame(encoder.EncodedFrame{Eye: eye, IsKey: i == 0})
		}
	}
	return f.closeErr
}

func deliverPreCloseFrames(c *encodeCheckCounters, perEye [2]int) {
	for eye := 0; eye < 2; eye++ {
		for i := 0; i < perEye[eye]; i++ {
			c.onFrame(encoder.EncodedFrame{Eye: eye, IsKey: i == 0})
		}
	}
}

func TestEncodeCheckDrain(t *testing.T) {
	errClose := errors.New("flush boom")
	for _, tc := range []struct {
		name           string
		preDelivered   [2]int
		deliverOnClose [2]int
		preStats       encoder.Stats
		postCloseStats encoder.Stats
		closeErr       error
		wantCompleted  [2]uint64
		wantErr        string // substring of encodeCheckVerdict; empty means pass
		wantBad        bool
		wantError      string
	}{
		{
			name:           "last frames delivered only during Close pass",
			preDelivered:   [2]int{3, 3},
			deliverOnClose: [2]int{2, 2},
			wantCompleted:  [2]uint64{5, 5},
		},
		{
			name:           "frames never delivered still fail fewer than admitted",
			preDelivered:   [2]int{3, 3},
			deliverOnClose: [2]int{0, 0},
			wantCompleted:  [2]uint64{3, 3},
			wantErr:        "fewer than 5 admitted",
		},
		{
			name:           "pre-close Bad kept when post-close Stats is lost",
			preDelivered:   [2]int{5, 5},
			preStats:       encoder.Stats{Bad: true, Error: "VT failure"},
			postCloseStats: encoder.Stats{},
			wantCompleted:  [2]uint64{5, 5},
			wantErr:        "VT failure",
			wantBad:        true,
			wantError:      "VT failure",
		},
		{
			name:           "Bad surfaced during Close fails",
			preDelivered:   [2]int{5, 5},
			postCloseStats: encoder.Stats{Bad: true, Error: "ffmpeg died"},
			wantCompleted:  [2]uint64{5, 5},
			wantErr:        "ffmpeg died",
			wantBad:        true,
			wantError:      "ffmpeg died",
		},
		{
			name:           "close error reported even though frames completed",
			preDelivered:   [2]int{3, 3},
			deliverOnClose: [2]int{2, 2},
			closeErr:       errClose,
			wantCompleted:  [2]uint64{5, 5},
			wantErr:        "flush boom",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var counters encodeCheckCounters
			deliverPreCloseFrames(&counters, tc.preDelivered)
			sess := &fakeEncodeCheckSession{
				counters:       &counters,
				preStats:       tc.preStats,
				postCloseStats: tc.postCloseStats,
				deliverOnClose: tc.deliverOnClose,
				closeErr:       tc.closeErr,
			}
			result, st, closeErr := drainEncodeCheck(sess, &counters, 5, 5, 0)
			if !sess.statsBeforeClose {
				t.Fatalf("Stats was not read before Close")
			}
			if sess.closeCalls != 1 {
				t.Fatalf("Close called %d times, want 1", sess.closeCalls)
			}
			if !errors.Is(closeErr, tc.closeErr) {
				t.Fatalf("drainEncodeCheck closeErr = %v, want %v", closeErr, tc.closeErr)
			}
			if result.Completed != tc.wantCompleted {
				t.Fatalf("Completed = %v, want %v (result %+v)", result.Completed, tc.wantCompleted, result)
			}
			if result.Bad != tc.wantBad || result.Error != tc.wantError || st.Bad != tc.wantBad || st.Error != tc.wantError {
				t.Fatalf("Bad/Error = result(%v,%q) stats(%v,%q), want (%v,%q)",
					result.Bad, result.Error, st.Bad, st.Error, tc.wantBad, tc.wantError)
			}
			verdict := encodeCheckVerdict(result, closeErr)
			if tc.wantErr == "" {
				if verdict != nil {
					t.Fatalf("verdict = %v, want pass (result %+v)", verdict, result)
				}
				return
			}
			if verdict == nil || !strings.Contains(verdict.Error(), tc.wantErr) {
				t.Fatalf("verdict = %v, want error containing %q", verdict, tc.wantErr)
			}
		})
	}
}

func TestEncodeCheckVerdictCloseError(t *testing.T) {
	r := passingEncodeCheckResult()
	if err := encodeCheckVerdict(r, nil); err != nil {
		t.Fatalf("encodeCheckVerdict(pass, nil) = %v, want nil", err)
	}
	err := encodeCheckVerdict(r, errors.New("flush boom"))
	if err == nil || !strings.Contains(err.Error(), "flush boom") {
		t.Fatalf("encodeCheckVerdict(pass, closeErr) = %v, want close error reported", err)
	}
}

func TestEncodeCheckPairsValidation(t *testing.T) {
	for _, tc := range []struct {
		pairs int
		ok    bool
	}{
		{-10, false},
		{-1, false},
		{0, false},
		{1, true},
		{45, true},
	} {
		err := validateEncodeCheckPairs(tc.pairs)
		if tc.ok && err != nil {
			t.Fatalf("validateEncodeCheckPairs(%d) = %v, want nil", tc.pairs, err)
		}
		if !tc.ok {
			if err == nil {
				t.Fatalf("validateEncodeCheckPairs(%d) = nil, want error", tc.pairs)
			}
			if !strings.Contains(err.Error(), "--pairs") {
				t.Fatalf("validateEncodeCheckPairs(%d) error = %q, want it to name --pairs", tc.pairs, err)
			}
		}
	}

	// runEncodeCheck must reject --pairs < 1 before opening the encoder,
	// so this is safe to run without hardware on any platform.
	for _, args := range [][]string{{"--pairs=0"}, {"--pairs", "0"}, {"--pairs=-3"}} {
		err := runEncodeCheck(args)
		if err == nil {
			t.Fatalf("runEncodeCheck(%v) = nil, want --pairs validation error", args)
		}
		if !strings.Contains(err.Error(), "--pairs") {
			t.Fatalf("runEncodeCheck(%v) error = %q, want --pairs error", args, err)
		}
	}
}

func TestEncodeCheckAccounted(t *testing.T) {
	for _, tc := range []struct {
		name        string
		admitted    uint64
		completed   [2]uint64
		errorFrames [2]uint64
		want        bool
	}{
		{"nothing admitted", 0, [2]uint64{0, 0}, [2]uint64{0, 0}, true},
		{"both eyes complete", 5, [2]uint64{5, 5}, [2]uint64{0, 0}, true},
		{"left still pending", 5, [2]uint64{4, 5}, [2]uint64{0, 0}, false},
		{"right still pending", 5, [2]uint64{5, 4}, [2]uint64{0, 0}, false},
		{"error frames account", 5, [2]uint64{4, 5}, [2]uint64{1, 0}, true},
		{"error frames short", 5, [2]uint64{4, 4}, [2]uint64{0, 0}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := encodeCheckAccounted(tc.admitted, tc.completed, tc.errorFrames); got != tc.want {
				t.Fatalf("encodeCheckAccounted(%d, %v, %v) = %v, want %v",
					tc.admitted, tc.completed, tc.errorFrames, got, tc.want)
			}
		})
	}
}
