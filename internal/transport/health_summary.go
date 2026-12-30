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
	"time"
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
	// HealthFrameDropRateDegraded is the (recent-window, when supplied)
	// dropped/(sent+dropped) rate at or above which the stream is degraded.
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

// StreamHealthReport reason codes added by the stream grading layer. Like
// the HealthSummary codes below they are fixed strings only: caller input
// is never echoed into a reason.
const (
	HealthReasonHealthTierDegraded = "health_tier_degraded"
	HealthReasonHealthTierCritical = "health_tier_critical"
	HealthReasonFrameDropElevated  = "frame_drop_elevated"
	HealthReasonRTTCritical        = "rtt_critical"
	HealthReasonRTTDegraded        = "rtt_degraded"
	HealthReasonRTTElevated        = "rtt_elevated"
	HealthReasonRTTUnknown         = "rtt_unknown"
	HealthReasonBitrateCritical    = "bitrate_critical"
	HealthReasonBitrateDegraded    = "bitrate_degraded"
	HealthReasonBitrateReduced     = "bitrate_reduced"
	HealthReasonBitrateUnknown     = "bitrate_unknown"
	HealthReasonNoActiveSession    = "no_active_session"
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
// counters are lifetime totals across both eyes, echoed verbatim into the
// summary; they are not necessarily what the drop rate is derived from
// (see FrameDropRate).
type HealthSummaryInput struct {
	// WiFiHealth is the badge from wifi_health.go: "healthy" or
	// "congested". Empty is treated as "healthy" (the tracker's default);
	// any other value is reported as "unknown" and degrades the tier.
	WiFiHealth string
	// FramesSent and FramesDropped are the lifetime totals across both
	// eyes. They are carried into HealthSummary verbatim.
	FramesSent    uint64
	FramesDropped uint64
	// FrameDropRate, when non-nil, is the recent-window drop rate to
	// grade (drop_window.go: roughly the last 10 s of the current
	// session, clamped into [0,1]); it takes precedence over the ratio
	// derived from FramesSent/FramesDropped. Server.Status always
	// supplies it, so the live tier describes the stream now rather than
	// the process-lifetime average. Nil falls back to the lifetime ratio
	// dropped/(sent+dropped), which keeps this pure function usable for
	// direct callers that only have counters.
	FrameDropRate *float64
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
	// FrameDropRate is the recent-window drop rate in [0,1] when the
	// summary comes from Server.Status (roughly the last 10 s of the
	// current session; see drop_window.go), or the input counters'
	// dropped/(sent+dropped) ratio for direct ComputeHealthSummary
	// callers without a windowed rate. 0 when no (or too few) frames
	// have been observed in the window. FramesSent/FramesDropped below
	// remain the lifetime totals the input carried.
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
	if in.FrameDropRate != nil {
		// Recent-window rate supplied by the caller (Server.Status):
		// grade the stream now, not the lifetime average. The lifetime
		// counters above are still echoed into the summary verbatim.
		dropRate = clampRate(*in.FrameDropRate)
	}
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
// snapshot does not carry as top-level fields. Per-eye frame counters are
// summed with saturating arithmetic and echoed as the lifetime totals. The
// drop rate, however, is taken from the snapshot's embedded HealthSummary
// (the recent-window rate computed by Status), never recomputed from those
// lifetime totals -- a hand-built snapshot with only top-level counters
// therefore grades with rate 0 until it carries an embedded summary. Only
// the Wi-Fi badge, the frame counters, and the embedded summary's rate are
// read from the snapshot; nothing else (URLs included) reaches the summary.
func ComputeHealthSummaryFromStatus(st StatusSnapshot, ltr LTRCounters) HealthSummary {
	return ComputeHealthSummary(HealthSummaryInput{
		WiFiHealth:    st.WiFiHealth,
		FramesSent:    saturatingAdd(st.FramesSent[0], st.FramesSent[1]),
		FramesDropped: saturatingAdd(st.FramesDropped[0], st.FramesDropped[1]),
		FrameDropRate: embeddedFrameDropRate(st),
		LTRRecovery:   ltr.Recovery,
		LTRAck:        ltr.Ack,
		LTRFallback:   ltr.Fallback,
	})
}

// embeddedFrameDropRate returns a pointer to a copy of the snapshot's
// embedded (recent-window) frame drop rate, for use as a
// HealthSummaryInput.FrameDropRate override.
func embeddedFrameDropRate(st StatusSnapshot) *float64 {
	rate := clampRate(st.HealthSummary.FrameDropRate)
	return &rate
}

// StreamQualityGrade is the deterministic quality grade of one stream,
// derived from a HealthSummary plus bitrate, RTT, and session signals.
// Unlike HealthTier (healthy/degraded/critical) it has four levels: a
// healthy tier with slightly elevated RTT or reduced bitrate is GOOD
// rather than EXCELLENT, without being degraded.
type StreamQualityGrade string

const (
	StreamQualityExcellent StreamQualityGrade = "EXCELLENT"
	StreamQualityGood      StreamQualityGrade = "GOOD"
	StreamQualityDegraded  StreamQualityGrade = "DEGRADED"
	StreamQualityCritical  StreamQualityGrade = "CRITICAL"
)

// Stream grading thresholds. All boundaries are inclusive (>= for the
// drop-rate and RTT ladders, < for the bitrate ladder): a value landing
// exactly on a threshold takes the worse grade. The drop-rate thresholds
// mirror HealthFrameDropRateDegraded/Critical; the bitrate thresholds
// mirror the 4 Mbps API floor (POST /api/bitrate) and the 8 Mbps/eye
// Wi-Fi congestion boundary in wifi_health.go.
const (
	// StreamDropRatePctElevated is the drop percentage at or above which
	// a stream can no longer be EXCELLENT.
	StreamDropRatePctElevated = 0.5
	// StreamDropRatePctDegraded is the drop percentage at or above which
	// a stream is DEGRADED (mirrors the 1% health threshold).
	StreamDropRatePctDegraded = 1.0
	// StreamDropRatePctCritical is the drop percentage at or above which
	// a stream is CRITICAL (mirrors the 5% health threshold).
	StreamDropRatePctCritical = 5.0
	// StreamRTTMsElevated is the RTT in ms at or above which a stream
	// can no longer be EXCELLENT.
	StreamRTTMsElevated = 50.0
	// StreamRTTMsDegraded is the RTT in ms at or above which a stream
	// is DEGRADED.
	StreamRTTMsDegraded = 100.0
	// StreamRTTMsCritical is the RTT in ms at or above which a stream
	// is CRITICAL.
	StreamRTTMsCritical = 150.0
	// StreamBitrateMbpsCriticalBelow is the per-eye bitrate in Mbps
	// below which a stream is CRITICAL (the POST /api/bitrate floor).
	StreamBitrateMbpsCriticalBelow = 4.0
	// StreamBitrateMbpsDegradedBelow is the per-eye bitrate in Mbps
	// below which a stream is DEGRADED (the Wi-Fi congestion boundary).
	StreamBitrateMbpsDegradedBelow = 8.0
	// StreamBitrateMbpsExcellent is the per-eye bitrate in Mbps at or
	// above which a stream is eligible for EXCELLENT.
	StreamBitrateMbpsExcellent = 12.0
)

// StreamHealthReportInput is the value input to ComputeStreamHealthReport.
type StreamHealthReportInput struct {
	// Summary is the existing transport health summary the grade is
	// computed from (see ComputeHealthSummary).
	Summary HealthSummary
	// ActiveSessions is the number of active headset sessions. Negative
	// values are treated as 0.
	ActiveSessions int
	// BitrateMbps is the current per-eye target bitrate in Mbps. 0
	// (including NaN/Inf/negative input, sanitized to 0) means unknown:
	// with an active session it caps the grade at GOOD.
	BitrateMbps float64
	// RttMs is the latest measured round-trip time in ms. 0 (including
	// NaN/Inf/negative input, sanitized to 0) means unknown: with an
	// active session it caps the grade at GOOD.
	RttMs float64
	// MicStreamSubscribers is the current number of live GET
	// /api/mic/stream subscribers. Negative values are treated as 0.
	MicStreamSubscribers int
	// MicStreamDroppedChunks is the cumulative number of mic stream
	// chunks dropped because a subscriber channel was full.
	MicStreamDroppedChunks uint64
	// GeneratedAt stamps the report. The zero value is replaced with
	// the current UTC time; a supplied value is preserved verbatim.
	GeneratedAt time.Time
}

// StreamHealthReport is the structured, credential-free stream quality
// report served at GET /api/health/stream. It carries only a grade,
// fixed-string reasons, and sanitized numeric signals: no credentials,
// URLs, session identifiers, or filesystem paths. It is a plain value,
// safe to copy and read concurrently as long as a shared copy's Reasons
// slice is not mutated while being read.
type StreamHealthReport struct {
	Grade          StreamQualityGrade `json:"grade"`
	Reasons        []string           `json:"reasons"`
	ActiveSessions int                `json:"activeSessions"`
	BitrateMbps    float64            `json:"bitrateMbps"`
	RttMs          float64            `json:"rttMs"`
	// DropRatePct is the summary frame drop rate as a percentage in
	// [0,100]; 0 when no frames have been observed.
	DropRatePct            float64   `json:"dropRatePct"`
	MicStreamSubscribers   int       `json:"micStreamSubscribers"`
	MicStreamDroppedChunks uint64    `json:"micStreamDroppedChunks"`
	GeneratedAt            time.Time `json:"generatedAt"`
}

// Internal severity ranks so the grade is the maximum signal severity:
// EXCELLENT < GOOD < DEGRADED < CRITICAL.
const (
	streamSeverityExcellent = iota
	streamSeverityGood
	streamSeverityDegraded
	streamSeverityCritical
)

// ComputeStreamHealthReport grades one stream from a HealthSummary plus
// session, bitrate, and RTT signals. The grade is the worst signal
// (every boundary inclusive):
//
//   - tier/reasons: a critical health tier (or a *_critical reason) ->
//     CRITICAL; a degraded tier (or degraded reason) -> at least
//     DEGRADED. An unrecognized tier normalizes like FormatHealthSummary
//     (empty healthy, unrecognized degraded).
//   - drop rate: >= 5% -> CRITICAL; >= 1% -> DEGRADED; >= 0.5% -> at
//     least GOOD. The rate is re-derived from the summary's FrameDropRate
//     even for a hand-built summary whose tier disagrees with it.
//   - RTT: >= 150 ms -> CRITICAL; >= 100 ms -> DEGRADED; >= 50 ms -> at
//     least GOOD; 0 (unknown) with a session -> at least GOOD.
//   - bitrate (Mbps/eye): >0 and < 4 -> CRITICAL; < 8 -> DEGRADED;
//     < 12 -> at least GOOD; 0 (unknown) with a session -> at least GOOD.
//   - sessions: 0 -> at least GOOD ("no_active_session"): an idle server
//     is not alarming, but with nothing streaming no stream can be
//     certified EXCELLENT.
//
// Reasons are the summary's known fixed codes (arbitrary hand-built
// values are dropped, never echoed), de-duplicated in evaluation order,
// followed by the stream-layer codes above. The result's Reasons slice
// is freshly allocated (non-nil) on every call. Pure and safe for
// concurrent use.
func ComputeStreamHealthReport(in StreamHealthReportInput) StreamHealthReport {
	severity := streamSeverityExcellent
	reasons := filteredHealthReasons(in.Summary.Reasons)
	raise := func(level int, reason string) {
		if level > severity {
			severity = level
		}
		if reason != "" && !slicesContainsString(reasons, reason) {
			reasons = append(reasons, reason)
		}
	}

	// Reasons carried by a hand-built summary still floor the grade
	// even when its tier disagrees.
	for _, reason := range reasons {
		switch reason {
		case HealthReasonFrameDropCritical, HealthReasonLTRFallbackCritical:
			raise(streamSeverityCritical, "")
		case HealthReasonWiFiCongested, HealthReasonWiFiUnknown,
			HealthReasonFrameDropDegraded, HealthReasonLTRFallbackDegraded,
			HealthReasonLTRRecoveryUnacknowledged:
			raise(streamSeverityDegraded, "")
		}
	}

	switch formatHealthTier(in.Summary.Tier) {
	case HealthTierCritical:
		fallback := ""
		if !hasCriticalHealthReason(reasons) {
			fallback = HealthReasonHealthTierCritical
		}
		raise(streamSeverityCritical, fallback)
	case HealthTierDegraded:
		fallback := ""
		if len(reasons) == 0 {
			fallback = HealthReasonHealthTierDegraded
		}
		raise(streamSeverityDegraded, fallback)
	}

	dropRatePct := clampRate(in.Summary.FrameDropRate) * 100
	switch {
	case dropRatePct >= StreamDropRatePctCritical:
		raise(streamSeverityCritical, HealthReasonFrameDropCritical)
	case dropRatePct >= StreamDropRatePctDegraded:
		raise(streamSeverityDegraded, HealthReasonFrameDropDegraded)
	case dropRatePct >= StreamDropRatePctElevated:
		raise(streamSeverityGood, HealthReasonFrameDropElevated)
	}

	sessions := in.ActiveSessions
	if sessions < 0 {
		sessions = 0
	}
	rttMs := sanitizeStreamMetric(in.RttMs)
	bitrateMbps := sanitizeStreamMetric(in.BitrateMbps)
	micSubscribers := in.MicStreamSubscribers
	if micSubscribers < 0 {
		micSubscribers = 0
	}
	micDropped := in.MicStreamDroppedChunks

	switch {
	case rttMs == 0:
		// Unknown RTT: handled below, only meaningful with a session.
	case rttMs >= StreamRTTMsCritical:
		raise(streamSeverityCritical, HealthReasonRTTCritical)
	case rttMs >= StreamRTTMsDegraded:
		raise(streamSeverityDegraded, HealthReasonRTTDegraded)
	case rttMs >= StreamRTTMsElevated:
		raise(streamSeverityGood, HealthReasonRTTElevated)
	}

	switch {
	case bitrateMbps == 0:
		// Unknown bitrate: handled below, only meaningful with a session.
	case bitrateMbps < StreamBitrateMbpsCriticalBelow:
		raise(streamSeverityCritical, HealthReasonBitrateCritical)
	case bitrateMbps < StreamBitrateMbpsDegradedBelow:
		raise(streamSeverityDegraded, HealthReasonBitrateDegraded)
	case bitrateMbps < StreamBitrateMbpsExcellent:
		raise(streamSeverityGood, HealthReasonBitrateReduced)
	}

	if sessions == 0 {
		raise(streamSeverityGood, HealthReasonNoActiveSession)
	} else {
		if rttMs == 0 {
			raise(streamSeverityGood, HealthReasonRTTUnknown)
		}
		if bitrateMbps == 0 {
			raise(streamSeverityGood, HealthReasonBitrateUnknown)
		}
	}

	if reasons == nil {
		reasons = []string{}
	}
	generatedAt := in.GeneratedAt
	if generatedAt.IsZero() {
		generatedAt = time.Now().UTC()
	}

	return StreamHealthReport{
		Grade:                  streamGradeForSeverity(severity),
		Reasons:                reasons,
		ActiveSessions:         sessions,
		BitrateMbps:            bitrateMbps,
		RttMs:                  rttMs,
		DropRatePct:            dropRatePct,
		MicStreamSubscribers:   micSubscribers,
		MicStreamDroppedChunks: micDropped,
		GeneratedAt:            generatedAt,
	}
}

// ComputeStreamHealthReportFromStatus adapts a StatusSnapshot (as served
// by /api/status) plus the latest feedback RTT into a StreamHealthReport.
// ActiveSessions is 1 when the snapshot is connected, else 0, and
// BitrateMbps is the snapshot's per-eye TargetBitrateBps in Mbps. The
// health summary is recomputed from the snapshot's own Wi-Fi badge, frame
// totals, and LTR counters (taken from the snapshot's HealthSummary) --
// with one deliberate exception: the drop rate is the embedded summary's
// recent-window rate, never recomputed from the lifetime frame totals, so
// /api/health/stream always agrees with /api/status's healthSummary. A
// hand-built snapshot carrying only the top-level lifetime counters (no
// embedded summary) therefore grades with drop rate 0. Only those
// numeric/badge fields are read; URLs and other snapshot data never reach
// the report. Mic stream subscriber/drop counters are copied from the
// snapshot.
func ComputeStreamHealthReportFromStatus(st StatusSnapshot, rttMs float64, generatedAt time.Time) StreamHealthReport {
	sessions := 0
	if st.Connected {
		sessions = 1
	}
	wifi := st.WiFiHealth
	if strings.TrimSpace(wifi) == "" {
		wifi = st.HealthSummary.WiFiHealth
	}
	sent := saturatingAdd(st.FramesSent[0], st.FramesSent[1])
	dropped := saturatingAdd(st.FramesDropped[0], st.FramesDropped[1])
	if sent == 0 && dropped == 0 {
		sent = st.HealthSummary.FramesSent
		dropped = st.HealthSummary.FramesDropped
	}
	summary := ComputeHealthSummary(HealthSummaryInput{
		WiFiHealth:    wifi,
		FramesSent:    sent,
		FramesDropped: dropped,
		FrameDropRate: embeddedFrameDropRate(st),
		LTRRecovery:   st.HealthSummary.LTRRecovery,
		LTRAck:        st.HealthSummary.LTRAck,
		LTRFallback:   st.HealthSummary.LTRFallback,
	})
	return ComputeStreamHealthReport(StreamHealthReportInput{
		Summary:                summary,
		ActiveSessions:         sessions,
		BitrateMbps:            float64(st.TargetBitrateBps) / 1e6,
		RttMs:                  rttMs,
		MicStreamSubscribers:   st.MicStreamSubscribers,
		MicStreamDroppedChunks: st.MicStreamDroppedChunks,
		GeneratedAt:            generatedAt,
	})
}

func streamGradeForSeverity(severity int) StreamQualityGrade {
	switch severity {
	case streamSeverityCritical:
		return StreamQualityCritical
	case streamSeverityDegraded:
		return StreamQualityDegraded
	case streamSeverityGood:
		return StreamQualityGood
	default:
		return StreamQualityExcellent
	}
}

// filteredHealthReasons maps reasons to their canonical known codes,
// dropping anything else, preserving order without duplicates.
func filteredHealthReasons(reasons []string) []string {
	var out []string
	for _, reason := range reasons {
		if code, ok := normalizeHealthReason(reason); ok && !slicesContainsString(out, code) {
			out = append(out, code)
		}
	}
	return out
}

func hasCriticalHealthReason(reasons []string) bool {
	for _, reason := range reasons {
		if reason == HealthReasonFrameDropCritical || reason == HealthReasonLTRFallbackCritical {
			return true
		}
	}
	return false
}

func slicesContainsString(list []string, want string) bool {
	for _, s := range list {
		if s == want {
			return true
		}
	}
	return false
}

// sanitizeStreamMetric maps NaN, +/-Inf, and negative metrics to 0
// (unknown); finite non-negative values pass through verbatim.
func sanitizeStreamMetric(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	return v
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
