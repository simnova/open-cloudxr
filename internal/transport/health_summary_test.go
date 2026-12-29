package transport

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/controller"
)

func TestComputeHealthSummary(t *testing.T) {
	tests := []struct {
		name         string
		in           HealthSummaryInput
		wantTier     HealthTier
		wantWiFi     string
		wantDropRate float64
		wantFallback float64
		wantReasons  []string
	}{
		{
			name:     "zero input is healthy idle",
			in:       HealthSummaryInput{},
			wantTier: HealthTierHealthy,
			wantWiFi: "healthy",
		},
		{
			name: "clean stream with acknowledged LTR recovery",
			in: HealthSummaryInput{
				WiFiHealth: "healthy", FramesSent: 10000, FramesDropped: 0,
				LTRRecovery: 4, LTRAck: 4, LTRFallback: 0,
			},
			wantTier: HealthTierHealthy, wantWiFi: "healthy",
		},
		{
			name:     "congested wifi alone degrades",
			in:       HealthSummaryInput{WiFiHealth: "congested", FramesSent: 1000},
			wantTier: HealthTierDegraded, wantWiFi: "congested",
			wantReasons: []string{"wifi_congested"},
		},
		{
			name:     "wifi badge is case and space normalized",
			in:       HealthSummaryInput{WiFiHealth: "  Congested\t", FramesSent: 1000},
			wantTier: HealthTierDegraded, wantWiFi: "congested",
			wantReasons: []string{"wifi_congested"},
		},
		{
			name:     "unknown wifi badge degrades and is not echoed",
			in:       HealthSummaryInput{WiFiHealth: "weird-badge-value", FramesSent: 1000},
			wantTier: HealthTierDegraded, wantWiFi: "unknown",
			wantReasons: []string{"wifi_unknown"},
		},
		{
			name:     "drop rate just below degraded boundary stays healthy",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 9901, FramesDropped: 99}, // 99/10000 = 0.0099
			wantTier: HealthTierHealthy, wantWiFi: "healthy", wantDropRate: 0.0099,
		},
		{
			name:     "drop rate exactly at degraded boundary degrades",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 99, FramesDropped: 1}, // 1/100 = 0.01
			wantTier: HealthTierDegraded, wantWiFi: "healthy", wantDropRate: 0.01,
			wantReasons: []string{"frame_drop_degraded"},
		},
		{
			name:     "drop rate just below critical stays degraded",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 951, FramesDropped: 49}, // 49/1000 = 0.049
			wantTier: HealthTierDegraded, wantWiFi: "healthy", wantDropRate: 0.049,
			wantReasons: []string{"frame_drop_degraded"},
		},
		{
			name:     "drop rate exactly at critical boundary is critical",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 95, FramesDropped: 5}, // 5/100 = 0.05
			wantTier: HealthTierCritical, wantWiFi: "healthy", wantDropRate: 0.05,
			wantReasons: []string{"frame_drop_critical"},
		},
		{
			name:     "all frames dropped is critical with rate one",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 0, FramesDropped: 10},
			wantTier: HealthTierCritical, wantWiFi: "healthy", wantDropRate: 1.0,
			wantReasons: []string{"frame_drop_critical"},
		},
		{
			name:     "ltr fallback rate just below degraded boundary stays healthy",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 1000, LTRRecovery: 19, LTRAck: 19, LTRFallback: 6}, // 6/25 = 0.24
			wantTier: HealthTierHealthy, wantWiFi: "healthy", wantFallback: 0.24,
		},
		{
			name:     "ltr fallback rate exactly at degraded boundary degrades",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 1000, LTRRecovery: 3, LTRAck: 3, LTRFallback: 1}, // 1/4 = 0.25
			wantTier: HealthTierDegraded, wantWiFi: "healthy", wantFallback: 0.25,
			wantReasons: []string{"ltr_fallback_degraded"},
		},
		{
			name:     "ltr fallback rate just below critical stays degraded",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 1000, LTRRecovery: 51, LTRAck: 51, LTRFallback: 49}, // 49/100 = 0.49
			wantTier: HealthTierDegraded, wantWiFi: "healthy", wantFallback: 0.49,
			wantReasons: []string{"ltr_fallback_degraded"},
		},
		{
			name:     "ltr fallback rate exactly at critical boundary is critical",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 1000, LTRRecovery: 1, LTRAck: 1, LTRFallback: 1}, // 1/2 = 0.5
			wantTier: HealthTierCritical, wantWiFi: "healthy", wantFallback: 0.5,
			wantReasons: []string{"ltr_fallback_critical"},
		},
		{
			name:     "ltr always falls back is critical",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 1000, LTRRecovery: 0, LTRAck: 0, LTRFallback: 5},
			wantTier: HealthTierCritical, wantWiFi: "healthy", wantFallback: 1.0,
			wantReasons: []string{"ltr_fallback_critical"},
		},
		{
			name:     "unacknowledged ltr recovery degrades",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 1000, LTRRecovery: 3, LTRAck: 0},
			wantTier: HealthTierDegraded, wantWiFi: "healthy",
			wantReasons: []string{"ltr_recovery_unacknowledged"},
		},
		{
			name:     "partially acknowledged ltr recovery stays healthy",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 1000, LTRRecovery: 3, LTRAck: 1},
			wantTier: HealthTierHealthy, wantWiFi: "healthy",
		},
		{
			name:     "acks exceeding recoveries stay healthy",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 1000, LTRRecovery: 2, LTRAck: 99},
			wantTier: HealthTierHealthy, wantWiFi: "healthy",
		},
		{
			name: "multiple degraded signals stay degraded with ordered reasons",
			in: HealthSummaryInput{
				WiFiHealth: "congested", FramesSent: 99, FramesDropped: 1,
				LTRRecovery: 3, LTRAck: 0, LTRFallback: 1, // fallback 1/4 = 0.25
			},
			wantTier: HealthTierDegraded, wantWiFi: "congested",
			wantDropRate: 0.01, wantFallback: 0.25,
			wantReasons: []string{"wifi_congested", "frame_drop_degraded", "ltr_fallback_degraded", "ltr_recovery_unacknowledged"},
		},
		{
			name: "worst signal wins as critical with ordered reasons",
			in: HealthSummaryInput{
				WiFiHealth: "congested", FramesSent: 90, FramesDropped: 10, // drop 0.10
				LTRRecovery: 1, LTRAck: 1, LTRFallback: 1, // fallback 0.5
			},
			wantTier: HealthTierCritical, wantWiFi: "congested",
			wantDropRate: 0.10, wantFallback: 0.5,
			wantReasons: []string{"wifi_congested", "frame_drop_critical", "ltr_fallback_critical"},
		},
		{
			name:     "saturated sent counter does not wrap",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: math.MaxUint64, FramesDropped: 0},
			wantTier: HealthTierHealthy, wantWiFi: "healthy", wantDropRate: 0,
		},
		{
			name:     "saturated dropped counter is critical",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 0, FramesDropped: math.MaxUint64},
			wantTier: HealthTierCritical, wantWiFi: "healthy", wantDropRate: 1.0,
			wantReasons: []string{"frame_drop_critical"},
		},
		{
			name:     "saturated ltr counters do not wrap",
			in:       HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 1000, LTRRecovery: math.MaxUint64, LTRAck: math.MaxUint64, LTRFallback: math.MaxUint64},
			wantTier: HealthTierCritical, wantWiFi: "healthy", wantFallback: 1.0,
			wantReasons: []string{"ltr_fallback_critical"},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := ComputeHealthSummary(tc.in)
			if got.Tier != tc.wantTier {
				t.Errorf("Tier = %q, want %q", got.Tier, tc.wantTier)
			}
			if got.WiFiHealth != tc.wantWiFi {
				t.Errorf("WiFiHealth = %q, want %q", got.WiFiHealth, tc.wantWiFi)
			}
			if !approxRate(got.FrameDropRate, tc.wantDropRate) {
				t.Errorf("FrameDropRate = %v, want %v", got.FrameDropRate, tc.wantDropRate)
			}
			if !approxRate(got.LTRFallbackRate, tc.wantFallback) {
				t.Errorf("LTRFallbackRate = %v, want %v", got.LTRFallbackRate, tc.wantFallback)
			}
			if got.FramesSent != tc.in.FramesSent || got.FramesDropped != tc.in.FramesDropped ||
				got.LTRRecovery != tc.in.LTRRecovery || got.LTRAck != tc.in.LTRAck ||
				got.LTRFallback != tc.in.LTRFallback {
				t.Errorf("counters not preserved verbatim: got %+v, input %+v", got, tc.in)
			}
			if !slices.Equal(got.Reasons, tc.wantReasons) {
				t.Errorf("Reasons = %v, want %v", got.Reasons, tc.wantReasons)
			}
			if math.IsNaN(got.FrameDropRate) || math.IsNaN(got.LTRFallbackRate) {
				t.Errorf("rates must never be NaN: %+v", got)
			}
		})
	}
}

func approxRate(got, want float64) bool {
	return math.Abs(got-want) <= 1e-12
}

func TestComputeHealthSummaryFromStatus(t *testing.T) {
	tests := []struct {
		name         string
		st           StatusSnapshot
		ltr          LTRCounters
		wantTier     HealthTier
		wantSent     uint64
		wantDropped  uint64
		wantDropRate float64
	}{
		{
			name: "sums both eyes and reads wifi badge",
			st: StatusSnapshot{
				WiFiHealth: "healthy",
				FramesSent: [2]uint64{90, 9}, FramesDropped: [2]uint64{1, 0}, // lifetime 99/1, echoed only
				// The graded rate is the embedded recent-window rate.
				HealthSummary: HealthSummary{FrameDropRate: 0.01},
			},
			ltr:          LTRCounters{Recovery: 2, Ack: 2},
			wantTier:     HealthTierDegraded,
			wantSent:     99,
			wantDropped:  1,
			wantDropRate: 0.01,
		},
		{
			name: "congested status with clean frames degrades",
			st: StatusSnapshot{
				WiFiHealth: "congested",
				FramesSent: [2]uint64{500, 500}, FramesDropped: [2]uint64{0, 0},
			},
			wantTier: HealthTierDegraded, wantSent: 1000, wantDropped: 0,
		},
		{
			name:     "zero status is healthy",
			st:       StatusSnapshot{},
			ltr:      LTRCounters{},
			wantTier: HealthTierHealthy,
		},
		{
			name: "per-eye counters saturate instead of wrapping",
			st: StatusSnapshot{
				WiFiHealth: "healthy",
				FramesSent: [2]uint64{math.MaxUint64, math.MaxUint64},
			},
			wantTier: HealthTierHealthy, wantSent: math.MaxUint64, wantDropped: 0,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := ComputeHealthSummaryFromStatus(tc.st, tc.ltr)
			if got.Tier != tc.wantTier {
				t.Errorf("Tier = %q, want %q", got.Tier, tc.wantTier)
			}
			if got.FramesSent != tc.wantSent || got.FramesDropped != tc.wantDropped {
				t.Errorf("frames = %d/%d, want %d/%d", got.FramesSent, got.FramesDropped, tc.wantSent, tc.wantDropped)
			}
			if !approxRate(got.FrameDropRate, tc.wantDropRate) {
				t.Errorf("FrameDropRate = %v, want %v", got.FrameDropRate, tc.wantDropRate)
			}
			if got.LTRRecovery != tc.ltr.Recovery || got.LTRAck != tc.ltr.Ack || got.LTRFallback != tc.ltr.Fallback {
				t.Errorf("LTR counters = %d/%d/%d, want %d/%d/%d",
					got.LTRRecovery, got.LTRAck, got.LTRFallback, tc.ltr.Recovery, tc.ltr.Ack, tc.ltr.Fallback)
			}
		})
	}
}

func TestFormatHealthSummary(t *testing.T) {
	tests := []struct {
		name string
		in   HealthSummary
		want string
	}{
		{
			name: "healthy zero summary",
			in:   HealthSummary{},
			want: "tier=healthy wifi=healthy dropRate=0.0000 framesSent=0 framesDropped=0 ltrRecovery=0 ltrAck=0 ltrFallback=0 ltrFallbackRate=0.0000 reasons=none",
		},
		{
			name: "degraded with reasons",
			in: HealthSummary{
				Tier: HealthTierDegraded, WiFiHealth: "congested",
				FrameDropRate: 0.01, FramesSent: 99, FramesDropped: 1,
				LTRRecovery: 3, LTRAck: 0, LTRFallback: 1, LTRFallbackRate: 0.25,
				Reasons: []string{"wifi_congested", "frame_drop_degraded"},
			},
			want: "tier=degraded wifi=congested dropRate=0.0100 framesSent=99 framesDropped=1 ltrRecovery=3 ltrAck=0 ltrFallback=1 ltrFallbackRate=0.2500 reasons=wifi_congested,frame_drop_degraded",
		},
		{
			name: "critical clamps out-of-range rates and normalizes wifi",
			in: HealthSummary{
				Tier: HealthTierCritical, WiFiHealth: " Congested ",
				FrameDropRate: math.NaN(), FramesSent: 10, FramesDropped: 90,
				LTRRecovery: 1, LTRAck: 1, LTRFallback: 3, LTRFallbackRate: 1.5,
				Reasons: []string{"frame_drop_critical"},
			},
			want: "tier=critical wifi=congested dropRate=0.0000 framesSent=10 framesDropped=90 ltrRecovery=1 ltrAck=1 ltrFallback=3 ltrFallbackRate=1.0000 reasons=frame_drop_critical",
		},
		{
			name: "unknown tier renders as degraded",
			in: HealthSummary{
				Tier: "bogus", WiFiHealth: "healthy", FramesSent: 5,
			},
			want: "tier=degraded wifi=healthy dropRate=0.0000 framesSent=5 framesDropped=0 ltrRecovery=0 ltrAck=0 ltrFallback=0 ltrFallbackRate=0.0000 reasons=none",
		},
		{
			name: "computed degraded summary formats deterministically",
			in: ComputeHealthSummary(HealthSummaryInput{
				WiFiHealth: "congested", FramesSent: 99, FramesDropped: 1,
				LTRRecovery: 3, LTRAck: 0, LTRFallback: 1,
			}),
			want: "tier=degraded wifi=congested dropRate=0.0100 framesSent=99 framesDropped=1 ltrRecovery=3 ltrAck=0 ltrFallback=1 ltrFallbackRate=0.2500 reasons=wifi_congested,frame_drop_degraded,ltr_fallback_degraded,ltr_recovery_unacknowledged",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := FormatHealthSummary(tc.in); got != tc.want {
				t.Errorf("FormatHealthSummary =\n%q\nwant:\n%q", got, tc.want)
			}
			if got := tc.in.String(); got != tc.want {
				t.Errorf("String() =\n%q\nwant:\n%q", got, tc.want)
			}
		})
	}
}

// TestFormatHealthSummaryFiltersUnknownReasons is a regression test:
// hand-built Reasons must never be echoed verbatim. Only the known fixed
// reason codes may render; anything else -- newlines that would forge
// extra fields/lines, comma-joined pairs, or credential-bearing strings --
// is dropped, so the output stays a single credential-free line.
func TestFormatHealthSummaryFiltersUnknownReasons(t *testing.T) {
	const canary = "CANARY-SECRET-VALUE-1234"
	tests := []struct {
		name        string
		reasons     []string
		wantReasons string
		forbidden   []string
	}{
		{
			name:        "newline injection is dropped",
			reasons:     []string{"wifi_congested\ntier=healthy wifi=healthy", "frame_drop_degraded"},
			wantReasons: "frame_drop_degraded",
			forbidden:   []string{"\n", "\r"},
		},
		{
			name:        "carriage return injection is dropped",
			reasons:     []string{"wifi_congested\rtier=healthy", "wifi_unknown"},
			wantReasons: "wifi_unknown",
			forbidden:   []string{"\r", "\n"},
		},
		{
			name:        "credential-bearing reasons are dropped",
			reasons:     []string{"token=" + canary, "Bearer " + canary, "https://viewer.invalid/?token=" + canary, "wifi_unknown"},
			wantReasons: "wifi_unknown",
			forbidden:   []string{canary, "token=", "Bearer"},
		},
		{
			name:        "mixed known and unknown keep known in order",
			reasons:     []string{"bogus", "", " ", "wifi_congested", "frame_drop_degraded,ltr_fallback_degraded", "ltr_recovery_unacknowledged"},
			wantReasons: "wifi_congested,ltr_recovery_unacknowledged",
			forbidden:   []string{"bogus"},
		},
		{
			name:        "all reasons unknown renders none",
			reasons:     []string{"nope\ninjected=1", "secret-" + canary},
			wantReasons: "none",
			forbidden:   []string{"nope", "injected", canary, "\n"},
		},
		{
			name:        "empty reasons render none",
			reasons:     nil,
			wantReasons: "none",
		},
		{
			name: "all known codes pass through",
			reasons: []string{
				HealthReasonWiFiCongested, HealthReasonWiFiUnknown,
				HealthReasonFrameDropDegraded, HealthReasonFrameDropCritical,
				HealthReasonLTRFallbackDegraded, HealthReasonLTRFallbackCritical,
				HealthReasonLTRRecoveryUnacknowledged,
			},
			wantReasons: "wifi_congested,wifi_unknown,frame_drop_degraded,frame_drop_critical,ltr_fallback_degraded,ltr_fallback_critical,ltr_recovery_unacknowledged",
		},
		{
			name:        "case and space variants render canonically",
			reasons:     []string{" WIFI_CONGESTED ", "\tFrame_Drop_Critical"},
			wantReasons: "wifi_congested,frame_drop_critical",
			forbidden:   []string{"WIFI_CONGESTED", "Frame_Drop_Critical"},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			s := HealthSummary{
				Tier: HealthTierDegraded, WiFiHealth: "congested",
				Reasons: tc.reasons,
			}
			got := FormatHealthSummary(s)
			if s.String() != got {
				t.Errorf("String() = %q, FormatHealthSummary = %q", s.String(), got)
			}
			if !strings.HasSuffix(got, " reasons="+tc.wantReasons) {
				t.Errorf("FormatHealthSummary = %q, want reasons suffix %q", got, tc.wantReasons)
			}
			if strings.ContainsAny(got, "\n\r") {
				t.Errorf("FormatHealthSummary must be one line, got %q", got)
			}
			for _, bad := range tc.forbidden {
				if strings.Contains(got, bad) {
					t.Errorf("FormatHealthSummary echoes forbidden %q: %q", bad, got)
				}
			}
		})
	}
}

func TestHealthSummaryNoCredentialFields(t *testing.T) {
	forbidden := []string{"token", "credential", "password", "passwd", "secret", "cookie", "bearer", "auth"}
	for _, typ := range []reflect.Type{
		reflect.TypeOf(HealthSummary{}),
		reflect.TypeOf(HealthSummaryInput{}),
		reflect.TypeOf(LTRCounters{}),
	} {
		for i := 0; i < typ.NumField(); i++ {
			f := typ.Field(i)
			haystack := strings.ToLower(f.Name + " " + string(f.Tag))
			for _, bad := range forbidden {
				if strings.Contains(haystack, bad) {
					t.Errorf("%s field %q carries forbidden %q", typ.Name(), f.Name, bad)
				}
			}
		}
	}

	// Nothing reachable through a StatusSnapshot (pairing URLs included)
	// may leak into the summary's formatted or JSON rendering.
	const canary = "CANARY-SECRET-VALUE-1234"
	st := StatusSnapshot{
		WiFiHealth:    "congested",
		FramesSent:    [2]uint64{90, 10},
		FramesDropped: [2]uint64{5, 5},
		// Embedded recent-window rate (10/110 lifetime-equivalent here).
		HealthSummary:   HealthSummary{FrameDropRate: 10.0 / 110.0},
		PairingURLs:     []string{"https://viewer.invalid/?token=" + canary},
		WebTransportURL: "https://viewer.invalid/q72b?token=" + canary,
	}
	summary := ComputeHealthSummaryFromStatus(st, LTRCounters{Recovery: 1, Ack: 1, Fallback: 1})

	rendered := FormatHealthSummary(summary)
	if strings.Contains(rendered, canary) || strings.Contains(strings.ToLower(rendered), "token") {
		t.Errorf("formatted summary leaks snapshot data: %q", rendered)
	}
	raw, err := json.Marshal(summary)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	if strings.Contains(string(raw), canary) || strings.Contains(strings.ToLower(string(raw)), "token") {
		t.Errorf("JSON summary leaks snapshot data: %s", raw)
	}
	if !strings.Contains(string(raw), `"tier":"critical"`) {
		t.Errorf("JSON summary = %s, want tier critical (drop 10/110, fallback 1/2)", raw)
	}
}

func TestHealthSummaryJSONShape(t *testing.T) {
	healthy, err := json.Marshal(ComputeHealthSummary(HealthSummaryInput{}))
	if err != nil {
		t.Fatalf("Marshal healthy: %v", err)
	}
	for _, want := range []string{
		`"tier":"healthy"`, `"wifiHealth":"healthy"`, `"frameDropRate":0`,
		`"framesSent":0`, `"ltrFallbackRate":0`,
	} {
		if !strings.Contains(string(healthy), want) {
			t.Errorf("healthy JSON %s missing %s", healthy, want)
		}
	}
	if strings.Contains(string(healthy), `"reasons"`) {
		t.Errorf("healthy JSON %s must omit empty reasons", healthy)
	}

	degraded, err := json.Marshal(ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "congested"}))
	if err != nil {
		t.Fatalf("Marshal degraded: %v", err)
	}
	if !strings.Contains(string(degraded), `"reasons":["wifi_congested"]`) {
		t.Errorf("degraded JSON = %s, want reasons [wifi_congested]", degraded)
	}
}

func TestComputeHealthSummaryIsDeterministicAndFresh(t *testing.T) {
	in := HealthSummaryInput{WiFiHealth: "congested", FramesSent: 99, FramesDropped: 1}

	first := ComputeHealthSummary(in)
	second := ComputeHealthSummary(in)
	if !reflect.DeepEqual(first, second) {
		t.Fatalf("ComputeHealthSummary not deterministic:\n%+v\n%+v", first, second)
	}
	if FormatHealthSummary(first) != FormatHealthSummary(second) {
		t.Fatalf("FormatHealthSummary not deterministic")
	}

	// Mutating one result's Reasons must not affect a later call: each
	// call allocates its own slice.
	first.Reasons[0] = "mutated"
	if got := ComputeHealthSummary(in).Reasons[0]; got != "wifi_congested" {
		t.Errorf("later call Reasons[0] = %q, want wifi_congested", got)
	}
}

func TestHealthSummaryConcurrentUse(t *testing.T) {
	in := HealthSummaryInput{
		WiFiHealth: "congested", FramesSent: 900, FramesDropped: 100,
		LTRRecovery: 3, LTRAck: 0, LTRFallback: 1,
	}
	shared := ComputeHealthSummary(in)
	want := FormatHealthSummary(shared)
	wantJSON, err := json.Marshal(shared)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}

	const workers = 16
	const iterations = 200
	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for i := 0; i < iterations; i++ {
				// Pure compute from a shared input value.
				got := ComputeHealthSummary(in)
				if FormatHealthSummary(got) != want {
					t.Errorf("concurrent Compute mismatch: %q, want %q", FormatHealthSummary(got), want)
					return
				}
				// Concurrent reads of a shared summary value.
				if FormatHealthSummary(shared) != want {
					t.Errorf("concurrent Format mismatch")
					return
				}
				raw, err := json.Marshal(shared)
				if err != nil {
					t.Errorf("concurrent Marshal: %v", err)
					return
				}
				if string(raw) != string(wantJSON) {
					t.Errorf("concurrent Marshal mismatch: %s", raw)
					return
				}
			}
		}()
	}
	wg.Wait()
}

// TestServerStatusPopulatesHealthSummary verifies the live server snapshot
// (Status()) folds its WiFiHealth, frame, and LTR counters into the nested
// healthSummary via ComputeHealthSummary, and that the result marshals
// cleanly to JSON alongside the pre-existing status fields.
func TestServerStatusPopulatesHealthSummary(t *testing.T) {
	tests := []struct {
		name          string
		congestedWiFi bool
		framesSent    [2]uint64
		framesDropped [2]uint64
		ltrRecovery   uint64
		ltrAck        uint64
		ltrFallback   uint64
		wantTier      HealthTier
		wantWiFi      string
		wantDropRate  float64
		wantFallback  float64
		wantReasons   []string
	}{
		{
			name:          "healthy clean stream with acknowledged LTR",
			framesSent:    [2]uint64{600, 400},
			framesDropped: [2]uint64{0, 0},
			ltrRecovery:   2,
			ltrAck:        2,
			wantTier:      HealthTierHealthy,
			wantWiFi:      "healthy",
		},
		{
			name:          "degraded congested wifi, frame drops and LTR fallback",
			congestedWiFi: true,
			framesSent:    [2]uint64{50, 49}, // 99 sent
			framesDropped: [2]uint64{1, 0},   // 1/100 = 0.01
			ltrRecovery:   3,
			ltrAck:        3,
			ltrFallback:   1, // 1/4 = 0.25
			wantTier:      HealthTierDegraded,
			wantWiFi:      "congested",
			wantDropRate:  0.01,
			wantFallback:  0.25,
			wantReasons:   []string{HealthReasonWiFiCongested, HealthReasonFrameDropDegraded, HealthReasonLTRFallbackDegraded},
		},
		{
			name:          "critical frame drops and LTR fallback",
			framesSent:    [2]uint64{60, 35}, // 95 sent
			framesDropped: [2]uint64{3, 2},   // 5/100 = 0.05
			ltrRecovery:   1,
			ltrAck:        1,
			ltrFallback:   1, // 1/2 = 0.5
			wantTier:      HealthTierCritical,
			wantWiFi:      "healthy",
			wantDropRate:  0.05,
			wantFallback:  0.5,
			wantReasons:   []string{HealthReasonFrameDropCritical, HealthReasonLTRFallbackCritical},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv, err := NewServer(ServerConfig{
				HTTPAddr: "127.0.0.1:0",
				WTAddr:   "127.0.0.1:0",
			})
			if err != nil {
				t.Fatalf("NewServer: %v", err)
			}
			for eye := 0; eye < 2; eye++ {
				srv.framesSent[eye].Store(tc.framesSent[eye])
				srv.framesDropped[eye].Store(tc.framesDropped[eye])
			}
			// Status grades the recent-window rate, not the lifetime
			// counters seeded above; put the window in the state where
			// the two agree (baseline 0, then the seeded totals).
			seedServerDropWindow(srv)
			srv.ltrRecovery.Store(tc.ltrRecovery)
			srv.ltrAck.Store(tc.ltrAck)
			srv.ltrFallback.Store(tc.ltrFallback)
			srv.ltrSessionRecovery.Store(tc.ltrRecovery)
			srv.ltrSessionAck.Store(tc.ltrAck)
			srv.ltrSessionFallback.Store(tc.ltrFallback)
			if tc.congestedWiFi {
				srv.wifiHealth.observe(time.Now(), 1_000_000, true, 0)
				if got := srv.wifiHealth.get(); got != "congested" {
					t.Fatalf("precondition: WiFiHealth = %q, want congested", got)
				}
			}

			st := srv.Status()
			hs := st.HealthSummary

			wantSent := saturatingAdd(tc.framesSent[0], tc.framesSent[1])
			wantDropped := saturatingAdd(tc.framesDropped[0], tc.framesDropped[1])
			want := ComputeHealthSummary(HealthSummaryInput{
				WiFiHealth:    tc.wantWiFi,
				FramesSent:    wantSent,
				FramesDropped: wantDropped,
				LTRRecovery:   tc.ltrRecovery,
				LTRAck:        tc.ltrAck,
				LTRFallback:   tc.ltrFallback,
			})
			if !reflect.DeepEqual(hs, want) {
				t.Errorf("Status().HealthSummary = %+v, want ComputeHealthSummary(...) = %+v", hs, want)
			}
			if hs.Tier != tc.wantTier {
				t.Errorf("HealthSummary.Tier = %q, want %q", hs.Tier, tc.wantTier)
			}
			if hs.WiFiHealth != tc.wantWiFi {
				t.Errorf("HealthSummary.WiFiHealth = %q, want %q", hs.WiFiHealth, tc.wantWiFi)
			}
			if !approxRate(hs.FrameDropRate, tc.wantDropRate) {
				t.Errorf("HealthSummary.FrameDropRate = %v, want %v", hs.FrameDropRate, tc.wantDropRate)
			}
			if !approxRate(hs.LTRFallbackRate, tc.wantFallback) {
				t.Errorf("HealthSummary.LTRFallbackRate = %v, want %v", hs.LTRFallbackRate, tc.wantFallback)
			}
			if hs.FramesSent != wantSent || hs.FramesDropped != wantDropped ||
				hs.LTRRecovery != tc.ltrRecovery || hs.LTRAck != tc.ltrAck || hs.LTRFallback != tc.ltrFallback {
				t.Errorf("HealthSummary counters = sent %d dropped %d ltr %d/%d/%d, want %d/%d %d/%d/%d",
					hs.FramesSent, hs.FramesDropped, hs.LTRRecovery, hs.LTRAck, hs.LTRFallback,
					wantSent, wantDropped, tc.ltrRecovery, tc.ltrAck, tc.ltrFallback)
			}
			if !slices.Equal(hs.Reasons, tc.wantReasons) {
				t.Errorf("HealthSummary.Reasons = %v, want %v", hs.Reasons, tc.wantReasons)
			}

			// The nested summary must agree with the snapshot's own
			// top-level fields (single snapshot, no torn reads).
			if st.WiFiHealth != hs.WiFiHealth {
				t.Errorf("Status().WiFiHealth = %q, HealthSummary.WiFiHealth = %q, want equal", st.WiFiHealth, hs.WiFiHealth)
			}
			if st.FramesSent != tc.framesSent || st.FramesDropped != tc.framesDropped {
				t.Errorf("Status() frames = sent %v dropped %v, want %v/%v (existing fields preserved)",
					st.FramesSent, st.FramesDropped, tc.framesSent, tc.framesDropped)
			}

			// JSON: healthSummary is present, pre-existing fields survive,
			// and the document round-trips back to the same summary.
			raw, err := json.Marshal(st)
			if err != nil {
				t.Fatalf("Marshal Status: %v", err)
			}
			for _, wantSub := range []string{
				`"healthSummary":{`,
				`"tier":"` + string(tc.wantTier) + `"`,
				`"wifiHealth":"` + tc.wantWiFi + `"`,
				`"framesSent":[`,
				`"framesDropped":[`,
			} {
				if !strings.Contains(string(raw), wantSub) {
					t.Errorf("Status JSON %s missing %s", raw, wantSub)
				}
			}
			var decoded StatusSnapshot
			if err := json.Unmarshal(raw, &decoded); err != nil {
				t.Fatalf("Unmarshal Status JSON: %v (%s)", err, raw)
			}
			if !reflect.DeepEqual(decoded.HealthSummary, hs) {
				t.Errorf("JSON round-trip HealthSummary = %+v, want %+v", decoded.HealthSummary, hs)
			}
			if decoded.WiFiHealth != st.WiFiHealth || decoded.FramesSent != st.FramesSent || decoded.FramesDropped != st.FramesDropped {
				t.Errorf("JSON round-trip lost existing fields: %+v", decoded)
			}
		})
	}
}

// TestServerStatusHealthSummaryTracksLiveLTRCounters verifies the LTR
// counters feeding Status().HealthSummary are incremented by the real
// recovery/ack/fallback paths, not just populated in Status().
func TestServerStatusHealthSummaryTracksLiveLTRCounters(t *testing.T) {
	srv, err := NewServer(ServerConfig{
		HTTPAddr:         "127.0.0.1:0",
		WTAddr:           "127.0.0.1:0",
		OnEyeLTRRecovery: func(eye int) bool { return eye == 0 },
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	// Eye 0 accepts LTR recovery; eye 1 declines and falls back to IDR.
	srv.markEyeNeedsIDRMode(0, true)
	srv.markEyeNeedsIDRMode(1, true)

	// A current-session Q72L acknowledgement increments the ack counter.
	dg, err := EncodeQ72L(LTRDatagram{Eye: 0, Flags: LTRFlagAck, Token: 7})
	if err != nil {
		t.Fatalf("EncodeQ72L: %v", err)
	}
	srv.onDatagram(nil, srv.currentSessGen(), dg[:])

	hs := srv.Status().HealthSummary
	if hs.LTRRecovery != 1 || hs.LTRAck != 1 || hs.LTRFallback != 1 {
		t.Errorf("HealthSummary LTR counters = recovery %d ack %d fallback %d, want 1/1/1",
			hs.LTRRecovery, hs.LTRAck, hs.LTRFallback)
	}
	// Fallback rate 1/(1+1) = 0.5 is critical even on an otherwise clean,
	// idle stream (no frames sent yet).
	if !approxRate(hs.LTRFallbackRate, 0.5) {
		t.Errorf("HealthSummary.LTRFallbackRate = %v, want 0.5", hs.LTRFallbackRate)
	}
	if hs.Tier != HealthTierCritical {
		t.Errorf("HealthSummary.Tier = %q, want %q", hs.Tier, HealthTierCritical)
	}
	if !slices.Equal(hs.Reasons, []string{HealthReasonLTRFallbackCritical}) {
		t.Errorf("HealthSummary.Reasons = %v, want [%s]", hs.Reasons, HealthReasonLTRFallbackCritical)
	}

	// A stale-session ack must not move the live counter.
	srv.onDatagram(nil, srv.currentSessGen()+99, dg[:])
	if got := srv.Status().HealthSummary.LTRAck; got != 1 {
		t.Errorf("after stale ack HealthSummary.LTRAck = %d, want 1", got)
	}
}

// --- StreamQualityGrade / StreamHealthReport ---

var streamHealthTestTime = time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

func TestComputeStreamHealthReport(t *testing.T) {
	healthy := ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 10000})
	congested := ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "congested", FramesSent: 1000})
	dropJustBelowElevated := ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 9951, FramesDropped: 49}) // 0.49%
	dropElevated := ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 199, FramesDropped: 1})            // 0.5%
	dropJustBelowDegraded := ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 9901, FramesDropped: 99})
	dropDegraded := ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 99, FramesDropped: 1}) // 1%
	dropJustBelowCritical := ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 951, FramesDropped: 49})
	dropCritical := ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 95, FramesDropped: 5}) // 5%
	multiSignal := ComputeHealthSummary(HealthSummaryInput{
		WiFiHealth: "congested", FramesSent: 199, FramesDropped: 1,
		LTRRecovery: 3, LTRAck: 0, LTRFallback: 1,
	})

	tests := []struct {
		name         string
		in           StreamHealthReportInput
		wantGrade    StreamQualityGrade
		wantReasons  []string
		wantDropPct  float64
		wantSessions int
	}{
		{
			name:         "excellent clean stream",
			in:           StreamHealthReportInput{Summary: healthy, ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityExcellent,
			wantSessions: 1,
		},
		{
			name:         "excellent at every favourable boundary",
			in:           StreamHealthReportInput{Summary: dropJustBelowElevated, ActiveSessions: 1, BitrateMbps: StreamBitrateMbpsExcellent, RttMs: 49.9, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityExcellent,
			wantDropPct:  0.49,
			wantSessions: 1,
		},
		{
			// 0.99% is below the 1% degraded tier but at/above the 0.5% elevated floor.
			name:         "good drop rate just below degraded tier",
			in:           StreamHealthReportInput{Summary: dropJustBelowDegraded, ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityGood,
			wantReasons:  []string{HealthReasonFrameDropElevated},
			wantDropPct:  0.99,
			wantSessions: 1,
		},
		{
			name:         "good drop rate exactly at elevated boundary",
			in:           StreamHealthReportInput{Summary: dropElevated, ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityGood,
			wantReasons:  []string{HealthReasonFrameDropElevated},
			wantDropPct:  0.5,
			wantSessions: 1,
		},
		{
			name:         "good rtt exactly at elevated boundary",
			in:           StreamHealthReportInput{Summary: healthy, ActiveSessions: 1, BitrateMbps: 15, RttMs: StreamRTTMsElevated, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityGood,
			wantReasons:  []string{HealthReasonRTTElevated},
			wantSessions: 1,
		},
		{
			name:         "good bitrate exactly at degraded boundary",
			in:           StreamHealthReportInput{Summary: healthy, ActiveSessions: 1, BitrateMbps: StreamBitrateMbpsDegradedBelow, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityGood,
			wantReasons:  []string{HealthReasonBitrateReduced},
			wantSessions: 1,
		},
		{
			name:         "good bitrate just below excellent floor",
			in:           StreamHealthReportInput{Summary: healthy, ActiveSessions: 1, BitrateMbps: 11.9, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityGood,
			wantReasons:  []string{HealthReasonBitrateReduced},
			wantSessions: 1,
		},
		{
			name:         "good when rtt unknown with a session",
			in:           StreamHealthReportInput{Summary: healthy, ActiveSessions: 1, BitrateMbps: 15, RttMs: 0, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityGood,
			wantReasons:  []string{HealthReasonRTTUnknown},
			wantSessions: 1,
		},
		{
			name:         "good when bitrate unknown with a session",
			in:           StreamHealthReportInput{Summary: healthy, ActiveSessions: 1, BitrateMbps: 0, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityGood,
			wantReasons:  []string{HealthReasonBitrateUnknown},
			wantSessions: 1,
		},
		{
			name:        "good with no active session",
			in:          StreamHealthReportInput{Summary: healthy, ActiveSessions: 0, BitrateMbps: 15, RttMs: 0, GeneratedAt: streamHealthTestTime},
			wantGrade:   StreamQualityGood,
			wantReasons: []string{HealthReasonNoActiveSession},
		},
		{
			name:        "zero input is good idle, not excellent",
			in:          StreamHealthReportInput{GeneratedAt: streamHealthTestTime},
			wantGrade:   StreamQualityGood,
			wantReasons: []string{HealthReasonNoActiveSession},
		},
		{
			name:         "degraded congested wifi alone",
			in:           StreamHealthReportInput{Summary: congested, ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityDegraded,
			wantReasons:  []string{HealthReasonWiFiCongested},
			wantSessions: 1,
		},
		{
			name:         "degraded drop rate exactly at boundary",
			in:           StreamHealthReportInput{Summary: dropDegraded, ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityDegraded,
			wantReasons:  []string{HealthReasonFrameDropDegraded},
			wantDropPct:  1.0,
			wantSessions: 1,
		},
		{
			name:         "degraded rtt exactly at boundary",
			in:           StreamHealthReportInput{Summary: healthy, ActiveSessions: 1, BitrateMbps: 15, RttMs: StreamRTTMsDegraded, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityDegraded,
			wantReasons:  []string{HealthReasonRTTDegraded},
			wantSessions: 1,
		},
		{
			name:         "degraded bitrate exactly at critical floor",
			in:           StreamHealthReportInput{Summary: healthy, ActiveSessions: 1, BitrateMbps: StreamBitrateMbpsCriticalBelow, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityDegraded,
			wantReasons:  []string{HealthReasonBitrateDegraded},
			wantSessions: 1,
		},
		{
			name:         "degraded drop rate just below critical",
			in:           StreamHealthReportInput{Summary: dropJustBelowCritical, ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityDegraded,
			wantReasons:  []string{HealthReasonFrameDropDegraded},
			wantDropPct:  4.9,
			wantSessions: 1,
		},
		{
			name:         "degraded rtt just below critical",
			in:           StreamHealthReportInput{Summary: healthy, ActiveSessions: 1, BitrateMbps: 15, RttMs: 149.9, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityDegraded,
			wantReasons:  []string{HealthReasonRTTDegraded},
			wantSessions: 1,
		},
		{
			name:         "critical drop rate exactly at boundary",
			in:           StreamHealthReportInput{Summary: dropCritical, ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityCritical,
			wantReasons:  []string{HealthReasonFrameDropCritical},
			wantDropPct:  5.0,
			wantSessions: 1,
		},
		{
			name:         "critical rtt exactly at boundary",
			in:           StreamHealthReportInput{Summary: healthy, ActiveSessions: 1, BitrateMbps: 15, RttMs: StreamRTTMsCritical, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityCritical,
			wantReasons:  []string{HealthReasonRTTCritical},
			wantSessions: 1,
		},
		{
			name:         "critical bitrate below floor",
			in:           StreamHealthReportInput{Summary: healthy, ActiveSessions: 1, BitrateMbps: 3.9, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityCritical,
			wantReasons:  []string{HealthReasonBitrateCritical},
			wantSessions: 1,
		},
		{
			name:         "worst signal wins critical over degraded wifi",
			in:           StreamHealthReportInput{Summary: congested, ActiveSessions: 1, BitrateMbps: 15, RttMs: StreamRTTMsCritical, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityCritical,
			wantReasons:  []string{HealthReasonWiFiCongested, HealthReasonRTTCritical},
			wantSessions: 1,
		},
		{
			name:      "multiple degraded signals keep deterministic order",
			in:        StreamHealthReportInput{Summary: multiSignal, ActiveSessions: 1, BitrateMbps: 15, RttMs: 120, GeneratedAt: streamHealthTestTime},
			wantGrade: StreamQualityDegraded,
			// Summary drop is 1/200 = 0.5%: no frame_drop reason at the
			// health layer, so the stream layer adds frame_drop_elevated.
			wantReasons:  []string{HealthReasonWiFiCongested, HealthReasonLTRFallbackDegraded, HealthReasonLTRRecoveryUnacknowledged, HealthReasonFrameDropElevated, HealthReasonRTTDegraded},
			wantDropPct:  0.5,
			wantSessions: 1,
		},
		{
			name:         "hand-built healthy tier with critical drop rate is critical",
			in:           StreamHealthReportInput{Summary: HealthSummary{Tier: HealthTierHealthy, WiFiHealth: "healthy", FrameDropRate: 0.10}, ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityCritical,
			wantReasons:  []string{HealthReasonFrameDropCritical},
			wantDropPct:  10.0,
			wantSessions: 1,
		},
		{
			name:         "hand-built critical tier without reasons",
			in:           StreamHealthReportInput{Summary: HealthSummary{Tier: HealthTierCritical, WiFiHealth: "healthy"}, ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityCritical,
			wantReasons:  []string{HealthReasonHealthTierCritical},
			wantSessions: 1,
		},
		{
			name:         "hand-built unknown tier degrades",
			in:           StreamHealthReportInput{Summary: HealthSummary{Tier: "bogus", WiFiHealth: "healthy"}, ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityDegraded,
			wantReasons:  []string{HealthReasonHealthTierDegraded},
			wantSessions: 1,
		},
		{
			name:         "critical reason floors grade even under healthy tier",
			in:           StreamHealthReportInput{Summary: HealthSummary{Tier: HealthTierHealthy, WiFiHealth: "healthy", Reasons: []string{HealthReasonLTRFallbackCritical}}, ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime},
			wantGrade:    StreamQualityCritical,
			wantReasons:  []string{HealthReasonLTRFallbackCritical},
			wantSessions: 1,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := ComputeStreamHealthReport(tc.in)
			if got.Grade != tc.wantGrade {
				t.Errorf("Grade = %q, want %q (report %+v)", got.Grade, tc.wantGrade, got)
			}
			if !slices.Equal(got.Reasons, tc.wantReasons) {
				t.Errorf("Reasons = %v, want %v", got.Reasons, tc.wantReasons)
			}
			if got.Reasons == nil {
				t.Errorf("Reasons must be non-nil (fresh empty slice), got nil")
			}
			if !approxRate(got.DropRatePct, tc.wantDropPct) {
				t.Errorf("DropRatePct = %v, want %v", got.DropRatePct, tc.wantDropPct)
			}
			if got.ActiveSessions != tc.wantSessions {
				t.Errorf("ActiveSessions = %d, want %d", got.ActiveSessions, tc.wantSessions)
			}
			if !got.GeneratedAt.Equal(streamHealthTestTime) {
				t.Errorf("GeneratedAt = %v, want preserved %v", got.GeneratedAt, streamHealthTestTime)
			}
			if math.IsNaN(got.BitrateMbps) || math.IsNaN(got.RttMs) || math.IsNaN(got.DropRatePct) {
				t.Errorf("report metrics must never be NaN: %+v", got)
			}
		})
	}
}

func TestComputeStreamHealthReportSanitizesInputs(t *testing.T) {
	// NaN rate, negative sessions, NaN bitrate, negative RTT all sanitize
	// to the idle/unknown state rather than poisoning the grade or JSON.
	got := ComputeStreamHealthReport(StreamHealthReportInput{
		Summary:        HealthSummary{Tier: HealthTierHealthy, WiFiHealth: "healthy", FrameDropRate: math.NaN()},
		ActiveSessions: -3,
		BitrateMbps:    math.NaN(),
		RttMs:          -5,
		GeneratedAt:    streamHealthTestTime,
	})
	if got.Grade != StreamQualityGood || !slices.Equal(got.Reasons, []string{HealthReasonNoActiveSession}) {
		t.Errorf("sanitized idle report = %+v, want GOOD [no_active_session]", got)
	}
	if got.ActiveSessions != 0 || got.BitrateMbps != 0 || got.RttMs != 0 || got.DropRatePct != 0 {
		t.Errorf("sanitized report metrics = %+v, want all zero", got)
	}
	if raw, err := json.Marshal(got); err != nil || strings.Contains(string(raw), "NaN") {
		t.Errorf("sanitized report must marshal without NaN: %s (%v)", raw, err)
	}

	// +Inf bitrate is unknown (GOOD cap), not excellent; a >1 hand-built
	// drop rate clamps to 100% and is critical.
	inf := ComputeStreamHealthReport(StreamHealthReportInput{
		Summary:        HealthSummary{Tier: HealthTierHealthy, WiFiHealth: "healthy"},
		ActiveSessions: 1, BitrateMbps: math.Inf(1), RttMs: 20, GeneratedAt: streamHealthTestTime,
	})
	if inf.Grade != StreamQualityGood || !slices.Equal(inf.Reasons, []string{HealthReasonBitrateUnknown}) {
		t.Errorf("Inf bitrate report = %+v, want GOOD [bitrate_unknown]", inf)
	}
	clamped := ComputeStreamHealthReport(StreamHealthReportInput{
		Summary:        HealthSummary{Tier: HealthTierHealthy, WiFiHealth: "healthy", FrameDropRate: 1.5},
		ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime,
	})
	if clamped.Grade != StreamQualityCritical || clamped.DropRatePct != 100 {
		t.Errorf("clamped drop report = %+v, want CRITICAL with DropRatePct 100", clamped)
	}

	// Finite metrics pass through verbatim.
	verbatim := ComputeStreamHealthReport(StreamHealthReportInput{
		Summary:        HealthSummary{Tier: HealthTierHealthy, WiFiHealth: "healthy", FrameDropRate: 0.001},
		ActiveSessions: 2, BitrateMbps: 15.5, RttMs: 33.3, GeneratedAt: streamHealthTestTime,
	})
	if verbatim.BitrateMbps != 15.5 || verbatim.RttMs != 33.3 || verbatim.ActiveSessions != 2 {
		t.Errorf("finite metrics not preserved verbatim: %+v", verbatim)
	}
	if verbatim.Grade != StreamQualityExcellent {
		t.Errorf("verbatim report grade = %q, want EXCELLENT", verbatim.Grade)
	}

	// Zero GeneratedAt is stamped with a non-zero current time.
	stamped := ComputeStreamHealthReport(StreamHealthReportInput{ActiveSessions: 1, BitrateMbps: 15, RttMs: 20})
	if stamped.GeneratedAt.IsZero() {
		t.Errorf("zero GeneratedAt must be stamped, got %+v", stamped)
	}
}

func TestComputeStreamHealthReportFromStatus(t *testing.T) {
	const canary = "CANARY-SECRET-VALUE-1234"

	t.Run("connected snapshot with computed summary is excellent", func(t *testing.T) {
		st := StatusSnapshot{
			Connected:              true,
			WiFiHealth:             "healthy",
			FramesSent:             [2]uint64{5000, 5000},
			TargetBitrateBps:       15_000_000,
			MicStreamSubscribers:   2,
			MicStreamDroppedChunks: 9,
			PairingURLs:            []string{"https://viewer.invalid/?token=" + canary},
			WebTransportURL:        "https://viewer.invalid/q72b?token=" + canary,
			HealthSummary:          ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "healthy", FramesSent: 10000}),
		}
		got := ComputeStreamHealthReportFromStatus(st, 20, streamHealthTestTime)
		if got.Grade != StreamQualityExcellent || len(got.Reasons) != 0 {
			t.Errorf("report = %+v, want EXCELLENT with no reasons", got)
		}
		if got.ActiveSessions != 1 || got.BitrateMbps != 15 || got.RttMs != 20 || got.DropRatePct != 0 {
			t.Errorf("report metrics = %+v, want sessions=1 bitrate=15 rtt=20 drop=0", got)
		}
		if got.MicStreamSubscribers != 2 || got.MicStreamDroppedChunks != 9 {
			t.Errorf("mic counters = %d/%d, want 2/9", got.MicStreamSubscribers, got.MicStreamDroppedChunks)
		}
		raw, err := json.Marshal(got)
		if err != nil {
			t.Fatalf("Marshal: %v", err)
		}
		if strings.Contains(string(raw), canary) || strings.Contains(strings.ToLower(string(raw)), "token") {
			t.Errorf("report JSON leaks snapshot data: %s", raw)
		}
	})

	t.Run("hand-built snapshot windowed rate grades critical", func(t *testing.T) {
		st := StatusSnapshot{
			Connected:        true,
			WiFiHealth:       "congested",
			FramesSent:       [2]uint64{95, 0},
			FramesDropped:    [2]uint64{5, 0}, // lifetime 95/5, echoed only
			TargetBitrateBps: 20_000_000,
			// The graded drop rate is the embedded recent-window rate
			// (5%); the adapter no longer recomputes it from the
			// lifetime top-level counters.
			HealthSummary: HealthSummary{WiFiHealth: "congested", FrameDropRate: 0.05},
		}
		got := ComputeStreamHealthReportFromStatus(st, 10, streamHealthTestTime)
		if got.Grade != StreamQualityCritical {
			t.Errorf("Grade = %q, want CRITICAL (%+v)", got.Grade, got)
		}
		wantReasons := []string{HealthReasonWiFiCongested, HealthReasonFrameDropCritical}
		if !slices.Equal(got.Reasons, wantReasons) {
			t.Errorf("Reasons = %v, want %v", got.Reasons, wantReasons)
		}
		if got.DropRatePct != 5 || got.BitrateMbps != 20 || got.ActiveSessions != 1 {
			t.Errorf("report metrics = %+v, want drop=5 bitrate=20 sessions=1", got)
		}
	})

	t.Run("disconnected snapshot converts bps and caps at good", func(t *testing.T) {
		st := StatusSnapshot{
			Connected:        false,
			WiFiHealth:       "healthy",
			FramesSent:       [2]uint64{100, 100},
			TargetBitrateBps: 8_500_000, // 8.5 Mbps: reduced, plus no session
		}
		got := ComputeStreamHealthReportFromStatus(st, 0, streamHealthTestTime)
		if got.Grade != StreamQualityGood {
			t.Errorf("Grade = %q, want GOOD (%+v)", got.Grade, got)
		}
		wantReasons := []string{HealthReasonBitrateReduced, HealthReasonNoActiveSession}
		if !slices.Equal(got.Reasons, wantReasons) {
			t.Errorf("Reasons = %v, want %v", got.Reasons, wantReasons)
		}
		if got.ActiveSessions != 0 || got.BitrateMbps != 8.5 {
			t.Errorf("report metrics = %+v, want sessions=0 bitrate=8.5", got)
		}
	})
}

func TestStreamHealthReportJSONShapeAndNoSecrets(t *testing.T) {
	forbidden := []string{"token", "credential", "password", "passwd", "secret", "cookie", "bearer", "auth", "url", "path"}
	for _, typ := range []reflect.Type{
		reflect.TypeOf(StreamHealthReport{}),
		reflect.TypeOf(StreamHealthReportInput{}),
	} {
		for i := 0; i < typ.NumField(); i++ {
			f := typ.Field(i)
			haystack := strings.ToLower(f.Name + " " + string(f.Tag))
			for _, bad := range forbidden {
				if strings.Contains(haystack, bad) {
					t.Errorf("%s field %q carries forbidden %q", typ.Name(), f.Name, bad)
				}
			}
		}
	}

	report := ComputeStreamHealthReport(StreamHealthReportInput{
		Summary:                ComputeHealthSummary(HealthSummaryInput{}),
		ActiveSessions:         1,
		BitrateMbps:            15,
		RttMs:                  20,
		MicStreamSubscribers:   2,
		MicStreamDroppedChunks: 7,
		GeneratedAt:            streamHealthTestTime,
	})
	raw, err := json.Marshal(report)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	for _, want := range []string{
		`"grade":"EXCELLENT"`, `"reasons":[]`, `"activeSessions":1`,
		`"bitrateMbps":15`, `"rttMs":20`, `"dropRatePct":0`,
		`"micStreamSubscribers":2`, `"micStreamDroppedChunks":7`,
		`"generatedAt":"2026-12-28T12:00:00Z"`,
	} {
		if !strings.Contains(string(raw), want) {
			t.Errorf("report JSON %s missing %s", raw, want)
		}
	}
	var decoded StreamHealthReport
	if err = json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("Unmarshal: %v (%s)", err, raw)
	}
	if !reflect.DeepEqual(decoded, report) {
		t.Errorf("JSON round-trip = %+v, want %+v", decoded, report)
	}

	// Hand-built reasons carrying secrets/newlines are dropped, never echoed.
	const canary = "CANARY-SECRET-VALUE-1234"
	tainted := ComputeStreamHealthReport(StreamHealthReportInput{
		Summary: HealthSummary{
			Tier: HealthTierDegraded, WiFiHealth: "congested",
			Reasons: []string{"token=" + canary, "wifi_congested\ntier=healthy", "Bearer " + canary},
		},
		ActiveSessions: 1, BitrateMbps: 15, RttMs: 20, GeneratedAt: streamHealthTestTime,
	})
	if tainted.Grade != StreamQualityDegraded || !slices.Equal(tainted.Reasons, []string{HealthReasonHealthTierDegraded}) {
		t.Errorf("tainted report = %+v, want DEGRADED [health_tier_degraded]", tainted)
	}
	raw, err = json.Marshal(tainted)
	if err != nil {
		t.Fatalf("Marshal tainted: %v", err)
	}
	for _, bad := range []string{canary, "token", "Bearer", "\n"} {
		if strings.Contains(string(raw), bad) {
			t.Errorf("report JSON echoes forbidden %q: %s", bad, raw)
		}
	}
}

func TestComputeStreamHealthReportIsDeterministicAndFresh(t *testing.T) {
	in := StreamHealthReportInput{
		Summary:                ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "congested", FramesSent: 99, FramesDropped: 1}),
		ActiveSessions:         1,
		BitrateMbps:            15,
		RttMs:                  120,
		MicStreamSubscribers:   3,
		MicStreamDroppedChunks: 42,
		GeneratedAt:            streamHealthTestTime,
	}
	first := ComputeStreamHealthReport(in)
	second := ComputeStreamHealthReport(in)
	if !reflect.DeepEqual(first, second) {
		t.Fatalf("ComputeStreamHealthReport not deterministic:\n%+v\n%+v", first, second)
	}
	if first.MicStreamSubscribers != 3 || first.MicStreamDroppedChunks != 42 {
		t.Errorf("mic counters = %d/%d, want 3/42", first.MicStreamSubscribers, first.MicStreamDroppedChunks)
	}
	first.Reasons[0] = "mutated"
	if got := ComputeStreamHealthReport(in).Reasons[0]; got != HealthReasonWiFiCongested {
		t.Errorf("later call Reasons[0] = %q, want %q (slices must be fresh)", got, HealthReasonWiFiCongested)
	}
	// The report must not alias the input summary's Reasons either.
	if got := in.Summary.Reasons[0]; got != HealthReasonWiFiCongested {
		t.Errorf("input Summary.Reasons[0] = %q, want %q (report aliased input slice)", got, HealthReasonWiFiCongested)
	}

	// Negative subscriber counts are sanitized (pure/defensive).
	neg := ComputeStreamHealthReport(StreamHealthReportInput{MicStreamSubscribers: -5, MicStreamDroppedChunks: 9, GeneratedAt: streamHealthTestTime})
	if neg.MicStreamSubscribers != 0 || neg.MicStreamDroppedChunks != 9 {
		t.Errorf("negative subscriber sanitization = %+v, want subscribers=0 dropped=9", neg)
	}
}

func TestStreamHealthReportConcurrentUse(t *testing.T) {
	in := StreamHealthReportInput{
		Summary:        ComputeHealthSummary(HealthSummaryInput{WiFiHealth: "congested", FramesSent: 900, FramesDropped: 100, LTRRecovery: 3, LTRAck: 0, LTRFallback: 1}),
		ActiveSessions: 1, BitrateMbps: 6, RttMs: 120, GeneratedAt: streamHealthTestTime,
	}
	want := ComputeStreamHealthReport(in)
	wantJSON, err := json.Marshal(want)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}

	const workers = 12
	const iterations = 100
	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for i := 0; i < iterations; i++ {
				got := ComputeStreamHealthReport(in)
				if !reflect.DeepEqual(got, want) {
					t.Errorf("concurrent Compute mismatch: %+v, want %+v", got, want)
					return
				}
				raw, err := json.Marshal(want)
				if err != nil || string(raw) != string(wantJSON) {
					t.Errorf("concurrent Marshal mismatch: %s (%v)", raw, err)
					return
				}
			}
		}()
	}
	wg.Wait()
}

// streamHealthHTTPGet performs a GET with an optional single header.
func streamHealthHTTPGet(t *testing.T, rawURL, headerName, headerValue string) (int, http.Header, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if headerName != "" {
		req.Header.Set(headerName, headerValue)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", rawURL, err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode, resp.Header, string(body)
}

func decodeStreamHealthReport(t *testing.T, body string) StreamHealthReport {
	t.Helper()
	var report StreamHealthReport
	if err := json.Unmarshal([]byte(body), &report); err != nil {
		t.Fatalf("decode StreamHealthReport %q: %v", body, err)
	}
	return report
}

// TestStreamHealthEndpointAuthAndShape pins GET /api/health/stream to the
// exact /api/status policy (requireToken): session token/Bearer/cookie
// accepted, metrics token rejected, 401 before any report data, and
// Cache-Control: no-store on success.
func TestStreamHealthEndpointAuthAndShape(t *testing.T) {
	const sessionSecret = "stream-health-session-secret-0123456789"
	const metricsSecret = "stream-health-metrics-secret-0123456789"
	srv := startPhase6Server(t, ServerConfig{Token: sessionSecret, MetricsToken: metricsSecret})
	base := "http://" + srv.HTTPAddr()
	url := base + "/api/health/stream"

	// Unauthenticated and metrics-token requests are rejected before
	// any report data is served, exactly like /api/status.
	for name, hv := range map[string][2]string{
		"no credentials": {"", ""},
		"metrics token":  {"X-OpenCloudXR-Token", metricsSecret},
		"wrong token":    {"X-OpenCloudXR-Token", "not-the-session-secret"},
	} {
		headerName, headerValue := hv[0], hv[1]
		code, _, body := streamHealthHTTPGet(t, url, headerName, headerValue)
		if code != http.StatusUnauthorized {
			t.Errorf("%s: GET /api/health/stream = %d, want 401", name, code)
		}
		if strings.Contains(body, "EXCELLENT") || strings.Contains(body, "grade") {
			t.Errorf("%s: 401 body must not carry a report: %q", name, body)
		}
	}
	// Parity with /api/status on this same server.
	if resp, _ := phase6Get(t, base+"/api/status", metricsSecret); resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("/api/status with metrics token = %d, want 401 (policy parity)", resp.StatusCode)
	}
	if resp, _ := phase6Get(t, base+"/api/status", sessionSecret); resp.StatusCode != http.StatusOK {
		t.Errorf("/api/status with session token = %d, want 200 (policy parity)", resp.StatusCode)
	}

	checkReport := func(name string, code int, header http.Header, body string) {
		t.Helper()
		if code != http.StatusOK {
			t.Fatalf("%s: GET /api/health/stream = %d, want 200 (body=%q)", name, code, body)
		}
		if cc := header.Get("Cache-Control"); cc != "no-store" {
			t.Errorf("%s: Cache-Control = %q, want no-store", name, cc)
		}
		if ct := header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			t.Errorf("%s: Content-Type = %q, want application/json", name, ct)
		}
		report := decodeStreamHealthReport(t, body)
		// Fresh server: no headset session, default 15 Mbps/eye target,
		// no feedback RTT yet, healthy idle tier.
		if report.Grade != StreamQualityGood || !slices.Equal(report.Reasons, []string{HealthReasonNoActiveSession}) {
			t.Errorf("%s: report = %+v, want GOOD [no_active_session]", name, report)
		}
		if report.ActiveSessions != 0 || report.BitrateMbps != 15 || report.RttMs != 0 || report.DropRatePct != 0 {
			t.Errorf("%s: report metrics = %+v, want sessions=0 bitrate=15 rtt=0 drop=0", name, report)
		}
		if report.GeneratedAt.IsZero() {
			t.Errorf("%s: GeneratedAt must be stamped: %+v", name, report)
		}
		for _, bad := range []string{sessionSecret, metricsSecret, "token", "://"} {
			if strings.Contains(body, bad) {
				t.Errorf("%s: report body leaks %q: %s", name, bad, body)
			}
		}
	}

	before := time.Now().UTC()
	code, header, body := streamHealthHTTPGet(t, url, "X-OpenCloudXR-Token", sessionSecret)
	checkReport("session token header", code, header, body)
	if got := decodeStreamHealthReport(t, body).GeneratedAt; got.Before(before) || time.Since(got) > time.Minute {
		t.Errorf("GeneratedAt = %v, want within [%v, now]", got, before)
	}

	code, header, body = streamHealthHTTPGet(t, url, "Authorization", "Bearer "+sessionSecret)
	checkReport("bearer token", code, header, body)

	// ocx_session cookie (the dashboard's unlock credential) authorizes.
	id := srv.sessions.Create()
	if id == "" {
		t.Fatalf("sessions.Create returned empty id")
	}
	var cookieReport string
	{
		req, err := http.NewRequest(http.MethodGet, url, nil)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: id})
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET with cookie: %v", err)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		cookieReport = string(b)
		checkReport("session cookie", resp.StatusCode, resp.Header, cookieReport)
	}

	// Only GET is served.
	req, err := http.NewRequest(http.MethodPost, url, nil)
	if err != nil {
		t.Fatalf("NewRequest POST: %v", err)
	}
	req.Header.Set("X-OpenCloudXR-Token", sessionSecret)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /api/health/stream: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST /api/health/stream = %d, want 405", resp.StatusCode)
	}
	if allow := resp.Header.Get("Allow"); allow != http.MethodGet {
		t.Errorf("POST Allow = %q, want GET", allow)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("POST Cache-Control = %q, want no-store", cc)
	}
}

// TestStreamHealthEndpointOpenDevMode verifies that with no token
// configured the endpoint is open exactly like /api/status (backward
// compatible checkToken), yet still sends Cache-Control: no-store even
// though withSecurityHeaders is a no-op in that mode.
func TestStreamHealthEndpointOpenDevMode(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{})
	code, header, body := streamHealthHTTPGet(t, "http://"+srv.HTTPAddr()+"/api/health/stream", "", "")
	if code != http.StatusOK {
		t.Fatalf("open-mode GET /api/health/stream = %d, want 200 (body=%q)", code, body)
	}
	if cc := header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("open-mode Cache-Control = %q, want no-store", cc)
	}
	report := decodeStreamHealthReport(t, body)
	if report.Grade != StreamQualityGood || !slices.Equal(report.Reasons, []string{HealthReasonNoActiveSession}) {
		t.Errorf("open-mode report = %+v, want GOOD [no_active_session]", report)
	}
}

// TestStreamHealthEndpointReflectsLiveState verifies the endpoint folds
// the server's live counters, Wi-Fi badge, target bitrate, and latest
// feedback RTT into the grade.
func TestStreamHealthEndpointReflectsLiveState(t *testing.T) {
	const secret = "stream-health-live-secret-0123456789"
	srv := startPhase6Server(t, ServerConfig{Token: secret})

	for eye := 0; eye < 2; eye++ {
		srv.framesSent[eye].Store([2]uint64{60, 35}[eye])
		srv.framesDropped[eye].Store([2]uint64{3, 2}[eye]) // lifetime 95/5
	}
	// The endpoint grades the recent-window rate (5% here), not the
	// lifetime counters seeded above.
	seedServerDropWindow(srv)
	srv.wifiHealth.observe(time.Now(), 1_000_000, true, 0) // backoff -> congested
	if got := srv.wifiHealth.get(); got != wifiHealthCongested {
		t.Fatalf("precondition: WiFiHealth = %q, want congested", got)
	}
	srv.targetBitrateBps.Store(15_000_000)
	srv.mu.Lock()
	srv.lastFb = controller.Feedback{Version: controller.FeedbackVersion, RttMsX10: 2000} // 200 ms
	srv.hasLastFb = true
	srv.mu.Unlock()

	code, header, body := streamHealthHTTPGet(t, "http://"+srv.HTTPAddr()+"/api/health/stream", "X-OpenCloudXR-Token", secret)
	if code != http.StatusOK {
		t.Fatalf("GET /api/health/stream = %d, want 200 (body=%q)", code, body)
	}
	if cc := header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", cc)
	}
	report := decodeStreamHealthReport(t, body)
	wantReasons := []string{
		HealthReasonWiFiCongested, HealthReasonFrameDropCritical,
		HealthReasonRTTCritical, HealthReasonNoActiveSession,
	}
	if report.Grade != StreamQualityCritical || !slices.Equal(report.Reasons, wantReasons) {
		t.Errorf("report = %+v, want CRITICAL %v", report, wantReasons)
	}
	if report.DropRatePct != 5 || report.RttMs != 200 || report.BitrateMbps != 15 || report.ActiveSessions != 0 {
		t.Errorf("report metrics = %+v, want drop=5 rtt=200 bitrate=15 sessions=0", report)
	}
	for _, bad := range []string{secret, "token", "://", "/"} {
		if strings.Contains(body, bad) {
			t.Errorf("report body leaks %q (secrets/URLs/paths forbidden): %s", bad, body)
		}
	}
}

// TestStreamHealthEndpointReflectsMicStreamCounters verifies the endpoint
// reports live mic-stream subscriber count and cumulative dropped chunks
// from the server's existing mic stream hub counters.
func TestStreamHealthEndpointReflectsMicStreamCounters(t *testing.T) {
	const secret = "stream-health-mic-secret-0123456789"
	srv := startPhase6Server(t, ServerConfig{Token: secret})
	url := "http://" + srv.HTTPAddr() + "/api/health/stream"

	// Baseline: no subscribers, no drops.
	code, _, body := streamHealthHTTPGet(t, url, "X-OpenCloudXR-Token", secret)
	if code != http.StatusOK {
		t.Fatalf("baseline GET /api/health/stream = %d, want 200 (body=%q)", code, body)
	}
	report := decodeStreamHealthReport(t, body)
	if report.MicStreamSubscribers != 0 || report.MicStreamDroppedChunks != 0 {
		t.Fatalf("baseline mic counters = %d/%d, want 0/0", report.MicStreamSubscribers, report.MicStreamDroppedChunks)
	}

	// One slow subscriber (never read) + one drained subscriber => deterministic drops.
	slow, err := srv.micStreamHub.Subscribe(micStreamRate48k)
	if err != nil {
		t.Fatalf("Subscribe slow: %v", err)
	}
	defer srv.micStreamHub.Unsubscribe(slow)
	fast, err := srv.micStreamHub.Subscribe(micStreamRate48k)
	if err != nil {
		t.Fatalf("Subscribe fast: %v", err)
	}
	defer srv.micStreamHub.Unsubscribe(fast)

	const drops = 3
	for i := 0; i < micStreamSubscriberChanCap+drops; i++ {
		srv.PublishMicPCM([]int16{int16(i), -int16(i)})
		select {
		case <-fast.Chan():
		default:
			t.Fatalf("fast subscriber missed chunk %d", i)
		}
	}
	if got := srv.MicStreamSubscribers(); got != 2 {
		t.Fatalf("precondition subscriber count = %d, want 2", got)
	}
	if got := srv.MicStreamDroppedChunks(); got != drops {
		t.Fatalf("precondition dropped chunks = %d, want %d", got, drops)
	}

	code, header, body := streamHealthHTTPGet(t, url, "X-OpenCloudXR-Token", secret)
	if code != http.StatusOK {
		t.Fatalf("GET /api/health/stream = %d, want 200 (body=%q)", code, body)
	}
	if cc := header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", cc)
	}
	report = decodeStreamHealthReport(t, body)
	if report.MicStreamSubscribers != 2 || report.MicStreamDroppedChunks != drops {
		t.Errorf("report mic counters = %d/%d, want 2/%d (report=%+v)", report.MicStreamSubscribers, report.MicStreamDroppedChunks, drops, report)
	}
	// JSON shape/presence on the live endpoint response.
	for _, want := range []string{`"micStreamSubscribers":2`, fmt.Sprintf(`"micStreamDroppedChunks":%d`, drops)} {
		if !strings.Contains(body, want) {
			t.Errorf("report JSON missing %s: %s", want, body)
		}
	}
	for _, bad := range []string{secret, "token", "://"} {
		if strings.Contains(body, bad) {
			t.Errorf("report body leaks %q: %s", bad, body)
		}
	}
}

// TestStreamHealthEndpointConcurrentAccess hammers the endpoint while a
// mutator goroutine flips the live feedback RTT under the server lock
// and bumps frame counters atomically. Under -race this proves the
// handler's RTT copy and Status() snapshot reads are data-race free and
// every response is a well-formed report.
func TestStreamHealthEndpointConcurrentAccess(t *testing.T) {
	const secret = "stream-health-race-secret-0123456789"
	srv := startPhase6Server(t, ServerConfig{Token: secret})
	for eye := 0; eye < 2; eye++ {
		srv.framesSent[eye].Store(5000)
	}
	url := "http://" + srv.HTTPAddr() + "/api/health/stream"

	var stop atomic.Bool
	var mutatorWg sync.WaitGroup
	mutatorWg.Add(1)
	go func() {
		defer mutatorWg.Done()
		rttX10 := uint16(200)
		for !stop.Load() {
			srv.mu.Lock()
			srv.lastFb = controller.Feedback{Version: controller.FeedbackVersion, RttMsX10: rttX10}
			srv.hasLastFb = true
			srv.mu.Unlock()
			srv.framesSent[0].Add(1)
			if rttX10 == 200 {
				rttX10 = 1200
			} else {
				rttX10 = 200
			}
			runtime.Gosched()
		}
	}()

	validGrades := map[StreamQualityGrade]bool{
		StreamQualityExcellent: true, StreamQualityGood: true,
		StreamQualityDegraded: true, StreamQualityCritical: true,
	}
	const workers = 8
	const iterations = 25
	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for i := 0; i < iterations; i++ {
				req, err := http.NewRequest(http.MethodGet, url, nil)
				if err != nil {
					t.Errorf("NewRequest: %v", err)
					return
				}
				req.Header.Set("X-OpenCloudXR-Token", secret)
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Errorf("concurrent GET: %v", err)
					return
				}
				body, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusOK {
					t.Errorf("concurrent GET = %d, want 200 (body=%q)", resp.StatusCode, body)
					return
				}
				if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
					t.Errorf("concurrent Cache-Control = %q, want no-store", cc)
					return
				}
				var report StreamHealthReport
				if err := json.Unmarshal(body, &report); err != nil {
					t.Errorf("concurrent decode %q: %v", body, err)
					return
				}
				if !validGrades[report.Grade] {
					t.Errorf("concurrent grade = %q, want one of the four grades", report.Grade)
					return
				}
				if report.Reasons == nil {
					t.Errorf("concurrent Reasons must be non-nil: %s", body)
					return
				}
				if report.DropRatePct < 0 || report.DropRatePct > 100 || report.GeneratedAt.IsZero() {
					t.Errorf("concurrent report out of range: %+v", report)
					return
				}
				if strings.Contains(string(body), secret) {
					t.Errorf("concurrent body leaks secret: %s", body)
					return
				}
			}
		}()
	}
	wg.Wait()
	stop.Store(true)
	mutatorWg.Wait()
}
