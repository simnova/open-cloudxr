// health_summary.go -- pure, credential-free transport health aggregation.
//
// ComputeHealthSummary folds the signals the server already tracks -- the
// Wi-Fi badge from wifi_health.go, LTR recovery/ack/fallback counters, and
// the stream frame drop rate -- into a single healthy/degraded/critical
// tier. It is a pure function over value inputs: no shared mutable state, no
// locks, no goroutines, and nothing retained between calls, so concurrent
// callers (e.g. /api/status at <= 1 Hz) are data-race free. The returned
// Reasons slice is freshly allocated on every call.
//
// The summary deliberately carries counters and rates only. It has no
// credential-bearing fields, and ComputeHealthSummaryFromStatus copies only
// the Wi-Fi badge and frame counters out of a StatusSnapshot, never its
// URLs or other snapshot data.
package transport

import (
	"fmt"
	"math"
	"strings"
)

// HealthTier is the aggregated transport health tier.
type HealthTier string

const (
	HealthTierHealthy  HealthTier = "healthy"
	HealthTierDegraded HealthTier = "degraded"
	HealthTierCritical HealthTier = "critical"
)

// Aggregate thresholds. Boundaries are inclusive (>=): a rate landing
// exactly on a threshold raises the tier.
const (
	// HealthFrameDropRateDegraded is the dropped/(sent+dropped) rate at
	// or above which the stream is degraded.
	HealthFrameDropRateDegraded = 0.01 // 1%
	// HealthFrameDropRateCritical is the drop rate at or above which the
	// stream is critical.
	HealthFrameDropRateCritical = 0.05 // 5%
	// HealthLTRFallbackRateDegraded is the fallback/(recovery+fallback)
	// rate at or above which LTR recovery is degraded.
	HealthLTRFallbackRateDegraded = 0.25
	// HealthLTRFallbackRateCritical is the LTR fallback rate at or above
	// which recovery is critical.
	HealthLTRFallbackRateCritical = 0.50
)

// Reason codes attached to a summary, in deterministic evaluation order.
// They are fixed strings only: caller input is never echoed into a reason.
const (
	HealthReasonWiFiCongested             = "wifi_congested"
	HealthReasonWiFiUnknown               = "wifi_unknown"
	HealthReasonFrameDropDegraded         = "frame_drop_degraded"
	HealthReasonFrameDropCritical         = "frame_drop_critical"
	HealthReasonLTRFallbackDegraded       = "ltr_fallback_degraded"
	HealthReasonLTRFallbackCritical       = "ltr_fallback_critical"
	HealthReasonLTRRecoveryUnacknowledged = "ltr_recovery_unacknowledged"
)

// LTRCounters carries the lifetime LTR (long-term reference) recovery
// counters: successful single-eye LTR recoveries, viewer Q72L
// acknowledgements received, and fallbacks from LTR recovery to a full IDR.
type LTRCounters struct {
	Recovery uint64 `json:"ltrRecovery"`
	Ack      uint64 `json:"ltrAck"`
	Fallback uint64 `json:"ltrFallback"`
}

// HealthSummaryInput is the value input to ComputeHealthSummary. Frame
// counters are lifetime totals across both eyes (see
// ComputeHealthSummaryFromStatus for the per-eye adapter).
type HealthSummaryInput struct {
	// WiFiHealth is the badge from wifi_health.go: "healthy" or
	// "congested". Empty is treated as "healthy" (the tracker's default);
	// any other value is reported as "unknown" and degrades the tier.
	WiFiHealth    string
	FramesSent    uint64
	FramesDropped uint64
	LTRRecovery   uint64
	LTRAck        uint64
	LTRFallback   uint64
}

// HealthSummary is the aggregated, credential-free health snapshot. It is a
// plain value: safe to copy and to read concurrently as long as a shared
// copy's Reasons slice is not mutated while being read.
type HealthSummary struct {
	Tier HealthTier `json:"tier"`
	// WiFiHealth is the normalized badge: "healthy", "congested", or
	// "unknown" (arbitrary caller input is never echoed back).
	WiFiHealth string `json:"wifiHealth"`
	// FrameDropRate is FramesDropped/(FramesSent+FramesDropped) in
	// [0,1]; 0 when no frames have been observed.
	FrameDropRate float64 `json:"frameDropRate"`
	FramesSent    uint64  `json:"framesSent"`
	FramesDropped uint64  `json:"framesDropped"`
	// LTRRecovery, LTRAck and LTRFallback are the counters verbatim.
	LTRRecovery uint64 `json:"ltrRecovery"`
	LTRAck      uint64 `json:"ltrAck"`
	LTRFallback uint64 `json:"ltrFallback"`
	// LTRFallbackRate is LTRFallback/(LTRRecovery+LTRFallback) in
	// [0,1]; 0 when no LTR recovery has been attempted.
	LTRFallbackRate float64 `json:"ltrFallbackRate"`
	// Reasons lists the signals that raised the tier, in fixed order;
	// nil for a healthy summary.
	Reasons []string `json:"reasons,omitempty"`
}

// Internal severity ranks so the aggregate tier is the maximum signal
// severity: degraded signals never mask, and never escalate past, a
// critical signal.
const (
	healthSeverityHealthy = iota
	healthSeverityDegraded
	healthSeverityCritical
)

// ComputeHealthSummary aggregates one snapshot of transport signals into a
// HealthSummary. Tier rules (each boundary inclusive, tier = worst signal):
//
//   - Wi-Fi "congested" (or an unrecognized badge) -> degraded.
//   - Frame drop rate >= 1% -> degraded; >= 5% -> critical.
//   - LTR fallback rate >= 25% -> degraded; >= 50% -> critical.
//   - LTR recoveries with zero acknowledgements -> degraded (recoveries
//     are unconfirmed; some acks in flight is not flagged).
//
// It is pure and safe for concurrent use.
func ComputeHealthSummary(in HealthSummaryInput) HealthSummary {
	severity := healthSeverityHealthy
	var reasons []string
	raise := func(level int, reason string) {
		if level > severity {
			severity = level
		}
		reasons = append(reasons, reason)
	}

	wifi, wifiSeverity, wifiReason := normalizeWiFiHealth(in.WiFiHealth)
	if wifiReason != "" {
		raise(wifiSeverity, wifiReason)
	}

	dropRate := counterRate(in.FramesDropped, saturatingAdd(in.FramesSent, in.FramesDropped))
	switch {
	case dropRate >= HealthFrameDropRateCritical:
		raise(healthSeverityCritical, HealthReasonFrameDropCritical)
	case dropRate >= HealthFrameDropRateDegraded:
		raise(healthSeverityDegraded, HealthReasonFrameDropDegraded)
	}

	fallbackAttempts := saturatingAdd(in.LTRRecovery, in.LTRFallback)
	fallbackRate := counterRate(in.LTRFallback, fallbackAttempts)
	switch {
	case fallbackRate >= HealthLTRFallbackRateCritical:
		raise(healthSeverityCritical, HealthReasonLTRFallbackCritical)
	case fallbackRate >= HealthLTRFallbackRateDegraded:
		raise(healthSeverityDegraded, HealthReasonLTRFallbackDegraded)
	}

	if in.LTRRecovery > 0 && in.LTRAck == 0 {
		raise(healthSeverityDegraded, HealthReasonLTRRecoveryUnacknowledged)
	}

	var tier HealthTier
	switch severity {
	case healthSeverityCritical:
		tier = HealthTierCritical
	case healthSeverityDegraded:
		tier = HealthTierDegraded
	default:
		tier = HealthTierHealthy
	}

	return HealthSummary{
		Tier:            tier,
		WiFiHealth:      wifi,
		FrameDropRate:   dropRate,
		FramesSent:      in.FramesSent,
		FramesDropped:   in.FramesDropped,
		LTRRecovery:     in.LTRRecovery,
		LTRAck:          in.LTRAck,
		LTRFallback:     in.LTRFallback,
		LTRFallbackRate: fallbackRate,
		Reasons:         reasons,
	}
}

// ComputeHealthSummaryFromStatus adapts a StatusSnapshot (as served by
// /api/status, see server_http.go) plus the LTR counters, which the
// snapshot does not carry. Per-eye frame counters are summed with
// saturating arithmetic. Only the Wi-Fi badge and the frame counters are
// read from the snapshot; nothing else (URLs included) reaches the summary.
func ComputeHealthSummaryFromStatus(st StatusSnapshot, ltr LTRCounters) HealthSummary {
	return ComputeHealthSummary(HealthSummaryInput{
		WiFiHealth:    st.WiFiHealth,
		FramesSent:    saturatingAdd(st.FramesSent[0], st.FramesSent[1]),
		FramesDropped: saturatingAdd(st.FramesDropped[0], st.FramesDropped[1]),
		LTRRecovery:   ltr.Recovery,
		LTRAck:        ltr.Ack,
		LTRFallback:   ltr.Fallback,
	})
}

// FormatHealthSummary renders s as one deterministic line, e.g.
//
//	tier=degraded wifi=congested dropRate=0.0100 framesSent=99 framesDropped=1 ltrRecovery=3 ltrAck=0 ltrFallback=1 ltrFallbackRate=0.2500 reasons=wifi_congested,frame_drop_degraded
//
// It is pure and safe for concurrent use on a summary that is not being
// mutated. Defensive normalization for hand-built summaries: an empty tier
// renders as "healthy", an unrecognized tier as "degraded", an empty Wi-Fi
// badge as "healthy" (anything unrecognized as "unknown"), rates are
// clamped into [0,1] with NaN rendered as 0, and Reasons are filtered to
// the known fixed reason codes above -- any other hand-built reason,
// including one carrying newlines or credentials, is dropped rather than
// echoed (and a summary with no known reason renders "none").
func FormatHealthSummary(s HealthSummary) string {
	reasons := formatHealthReasons(s.Reasons)
	wifi, _, _ := normalizeWiFiHealth(s.WiFiHealth)
	return fmt.Sprintf(
		"tier=%s wifi=%s dropRate=%.4f framesSent=%d framesDropped=%d ltrRecovery=%d ltrAck=%d ltrFallback=%d ltrFallbackRate=%.4f reasons=%s",
		formatHealthTier(s.Tier), wifi,
		clampRate(s.FrameDropRate), s.FramesSent, s.FramesDropped,
		s.LTRRecovery, s.LTRAck, s.LTRFallback,
		clampRate(s.LTRFallbackRate), reasons,
	)
}

// String renders the summary via FormatHealthSummary.
func (s HealthSummary) String() string {
	return FormatHealthSummary(s)
}

// normalizeWiFiHealth maps a raw badge to its canonical form. It returns
// the normalized Wi-Fi state, the severity it implies, and the reason code
// ("" when the badge is healthy).
func normalizeWiFiHealth(raw string) (string, int, string) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", wifiHealthHealthy:
		return wifiHealthHealthy, healthSeverityHealthy, ""
	case wifiHealthCongested:
		return wifiHealthCongested, healthSeverityDegraded, HealthReasonWiFiCongested
	default:
		return "unknown", healthSeverityDegraded, HealthReasonWiFiUnknown
	}
}

// formatHealthReasons renders only the known fixed reason codes from
// reasons, in their original order, or "none" when none remain. Arbitrary
// hand-built values are never echoed: a reason matching a known code only
// after trimming spaces and lower-casing renders in its canonical form,
// and anything else (empty, unknown, or containing separators such as
// newlines or commas) is dropped.
func formatHealthReasons(reasons []string) string {
	known := make([]string, 0, len(reasons))
	for _, reason := range reasons {
		if code, ok := normalizeHealthReason(reason); ok {
			known = append(known, code)
		}
	}
	if len(known) == 0 {
		return "none"
	}
	return strings.Join(known, ",")
}

// normalizeHealthReason maps a raw reason to its canonical fixed code.
func normalizeHealthReason(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case HealthReasonWiFiCongested:
		return HealthReasonWiFiCongested, true
	case HealthReasonWiFiUnknown:
		return HealthReasonWiFiUnknown, true
	case HealthReasonFrameDropDegraded:
		return HealthReasonFrameDropDegraded, true
	case HealthReasonFrameDropCritical:
		return HealthReasonFrameDropCritical, true
	case HealthReasonLTRFallbackDegraded:
		return HealthReasonLTRFallbackDegraded, true
	case HealthReasonLTRFallbackCritical:
		return HealthReasonLTRFallbackCritical, true
	case HealthReasonLTRRecoveryUnacknowledged:
		return HealthReasonLTRRecoveryUnacknowledged, true
	default:
		return "", false
	}
}

func formatHealthTier(t HealthTier) HealthTier {
	switch HealthTier(strings.ToLower(strings.TrimSpace(string(t)))) {
	case HealthTierHealthy, HealthTierDegraded, HealthTierCritical:
		return HealthTier(strings.ToLower(strings.TrimSpace(string(t))))
	case "":
		// The zero summary is the healthy idle state.
		return HealthTierHealthy
	default:
		return HealthTierDegraded
	}
}

// counterRate returns num/denom in [0,1], or 0 when denom is 0.
func counterRate(num, denom uint64) float64 {
	if denom == 0 {
		return 0
	}
	return clampRate(float64(num) / float64(denom))
}

// clampRate pins r into [0,1], mapping NaN to 0.
func clampRate(r float64) float64 {
	switch {
	case math.IsNaN(r) || r < 0:
		return 0
	case r > 1:
		return 1
	default:
		return r
	}
}

// saturatingAdd is a+b capped at math.MaxUint64 so lifetime counters can
// never wrap a rate denominator back to a small (or zero) value.
func saturatingAdd(a, b uint64) uint64 {
	if math.MaxUint64-a < b {
		return math.MaxUint64
	}
	return a + b
}
