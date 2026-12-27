package transport

import (
	"encoding/json"
	"math"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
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
				FramesSent: [2]uint64{90, 9}, FramesDropped: [2]uint64{1, 0}, // 1/100 = 0.01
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
		WiFiHealth:      "congested",
		FramesSent:      [2]uint64{90, 10},
		FramesDropped:   [2]uint64{5, 5},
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
			srv.ltrRecovery.Store(tc.ltrRecovery)
			srv.ltrAck.Store(tc.ltrAck)
			srv.ltrFallback.Store(tc.ltrFallback)
			srv.ltrSessionRecovery.Store(tc.ltrRecovery)
			srv.ltrSessionAck.Store(tc.ltrAck)
			srv.ltrSessionFallback.Store(tc.ltrFallback)
			if tc.congestedWiFi {
				srv.wifiHealth.observe(time.Now(), 1_000_000, true)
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
