package transport

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/simnova/open-cloudxr/internal/viewer"
)

// requestTokenCandidates collects the accepted session credential carriers:
// X-OpenCloudXR-Token header, Authorization: Bearer, or ?token=.
func requestTokenCandidates(r *http.Request) []string {
	var candidates []string
	if h := r.Header.Get("X-OpenCloudXR-Token"); h != "" {
		candidates = append(candidates, h)
	}
	if auth := r.Header.Get("Authorization"); len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		if tok := strings.TrimSpace(auth[7:]); tok != "" {
			candidates = append(candidates, tok)
		}
	}
	if q := r.URL.Query().Get("token"); q != "" {
		candidates = append(candidates, q)
	}
	return candidates
}

// constantTimeTokenMatch hashes each candidate and compares it in constant
// time against the precomputed hash of the expected secret.
func constantTimeTokenMatch(candidates []string, want [32]byte) bool {
	for _, got := range candidates {
		sum := sha256.Sum256([]byte(got))
		if subtle.ConstantTimeCompare(sum[:], want[:]) == 1 {
			return true
		}
	}
	return false
}

// checkToken reports whether r carries the configured optional auth token.
// When no token is configured every request is allowed (backward compatible).
// Accepted carriers: X-OpenCloudXR-Token, Authorization: Bearer, ?token=, and
// (Phase 14) a live HttpOnly ocx_session cookie minted by /api/auth/unlock or
// /api/auth/pair. Browsers send the cookie on /api/* but never on a
// WebTransport request, so /q72b also accepts a ticket (checkStreamAuth).
func (s *Server) checkToken(r *http.Request) bool {
	if !s.tokenSet {
		return true
	}
	if constantTimeTokenMatch(requestTokenCandidates(r), s.tokenHash) {
		return true
	}
	if c, err := r.Cookie(sessionCookieName); err == nil && s.sessions.Validate(c.Value) {
		return true
	}
	return false
}

// checkStreamAuth authorizes the WebTransport /q72b upgrade: any checkToken
// credential, or a single-use ?ticket= from /api/auth/stream-ticket. A ticket
// minted by a cookie session dies with that session (logout or expiry).
func (s *Server) checkStreamAuth(r *http.Request) bool {
	if s.checkToken(r) {
		return true
	}
	sessionID, ok := s.tickets.Consume(r.URL.Query().Get("ticket"))
	return ok && (sessionID == "" || s.sessions.Validate(sessionID))
}

// checkMetricsToken authorizes /api/metrics. A dedicated metrics token, when
// configured, is the ONLY accepted credential there (the session token is
// deliberately rejected). Otherwise it falls back to the session token, and
// to open access when neither is configured.
func (s *Server) checkMetricsToken(r *http.Request) bool {
	if s.metricsTokenSet {
		return constantTimeTokenMatch(requestTokenCandidates(r), s.metricsTokenHash)
	}
	return s.checkToken(r)
}

// checkBridgeToken authorizes /api/url-bridge with the loopback BridgeToken
// only. The session Token is never accepted on this endpoint.
func (s *Server) checkBridgeToken(r *http.Request) bool {
	candidates := requestTokenCandidates(r)
	if q := r.URL.Query().Get("bridge_token"); q != "" {
		candidates = append(candidates, q)
	}
	if h := r.Header.Get("X-OpenCloudXR-Bridge-Token"); h != "" {
		candidates = append(candidates, h)
	}
	return constantTimeTokenMatch(candidates, s.bridgeTokenHash)
}

// authorize validates one request against a token predicate, applying the
// per-IP failed-auth limiter. It writes 401/429 and returns false on failure.
func (s *Server) authorize(w http.ResponseWriter, r *http.Request, check func(*http.Request) bool) bool {
	ip := clientIP(r)
	if s.authLimiter.blocked(ip) {
		w.Header().Set("Retry-After", strconv.Itoa(int(authFailWindow.Seconds())))
		http.Error(w, "too many requests", http.StatusTooManyRequests)
		return false
	}
	if !check(r) {
		s.authLimiter.fail(ip)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return false
	}
	s.authLimiter.success(ip)
	return true
}

// requireToken wraps an HTTP handler with session-token auth, returning
// 401/429 before the wrapped handler (and any server state it touches) runs.
func (s *Server) requireToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.authorize(w, r, s.checkToken) {
			return
		}
		next.ServeHTTP(w, r)
	})
}

// requireMetricsToken gates /api/metrics on the metrics token (or fallback).
func (s *Server) requireMetricsToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.authorize(w, r, s.checkMetricsToken) {
			return
		}
		next.ServeHTTP(w, r)
	})
}

// requireBridgeToken gates /api/url-bridge on loopback RemoteAddr AND the
// BridgeToken nonce. Non-loopback callers get 403 even with a valid nonce.
func (s *Server) requireBridgeToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackRemote(r.RemoteAddr) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if !s.authorize(w, r, s.checkBridgeToken) {
			return
		}
		next.ServeHTTP(w, r)
	})
}

// writeJSON writes v as a JSON body with an explicit status code.
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// sessionCookie builds the host-only browser session cookie. Domain is never
// set (host-only), it is always HttpOnly + SameSite=Strict + Path=/, and it is
// marked Secure whenever the request arrived over TLS. maxAge is in seconds;
// -1 asks the browser to delete it.
func sessionCookie(r *http.Request, id string, maxAge int) *http.Cookie {
	return &http.Cookie{
		Name:     sessionCookieName,
		Value:    id,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Secure:   r.TLS != nil,
	}
}

// setSessionCookie mints nothing: it only attaches an already-created session
// ID to the response with the fixed 8 hour lifetime.
func (s *Server) setSessionCookie(w http.ResponseWriter, r *http.Request, id string) {
	http.SetCookie(w, sessionCookie(r, id, int(sessionTTL.Seconds())))
}

// clearSessionCookie expires the session cookie with Max-Age=-1.
func (s *Server) clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, sessionCookie(r, "", -1))
}

// handleAuthStatus is the only always-open API: it reports whether a
// credential is required and whether this request already carries a valid one
// (header, bearer, ?token=, or a live ocx_session cookie). It exposes nothing
// else, and it stays always reachable (200, exactly those two booleans).
//
// The per-IP failed-auth limiter still applies, without ever changing the
// shape or status of this response: a wrong explicit credential (X-OpenCloudXR-Token
// header, Authorization: Bearer, or ?token=) counts as a failure, exactly as
// authorize() would count it, so this route cannot be used for unlimited
// token guesses. A request with no credential, or only a stale ocx_session
// cookie, neither counts nor resets -- normal page loads from a browser
// holding an expired cookie must never lock a clinician out, and must not
// launder away earlier failures either. A successful check (valid explicit
// token or live cookie) resets the count as authorize() does, and a blocked
// IP always reports "ok": false, even with the right token. With no token
// configured the limiter is skipped entirely, as before.
func (s *Server) handleAuthStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ok := s.checkToken(r)
	if s.tokenSet && s.authLimiter != nil {
		ip := clientIP(r)
		switch {
		case s.authLimiter.blocked(ip):
			ok = false
		case ok:
			s.authLimiter.success(ip)
		case len(requestTokenCandidates(r)) > 0:
			s.authLimiter.fail(ip)
		}
		// Otherwise: no explicit credential (none at all, or only a stale
		// ocx_session cookie) -- do not count, and do not reset.
	}
	writeJSON(w, http.StatusOK, map[string]bool{
		"authRequired": s.tokenSet,
		"ok":           ok,
	})
}

// handleAuthUnlock exchanges the session token for an HttpOnly cookie. It is
// Origin-checked, per-IP rate limited, and compares the token in constant time.
func (s *Server) handleAuthUnlock(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	ip := clientIP(r)
	if s.authLimiter.blocked(ip) {
		w.Header().Set("Retry-After", strconv.Itoa(int(authFailWindow.Seconds())))
		http.Error(w, "too many requests", http.StatusTooManyRequests)
		return
	}
	var req struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		s.authLimiter.fail(ip)
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if !s.tokenSet {
		// Open dev mode: nothing to unlock, and no cookie is needed.
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}
	if !constantTimeTokenMatch([]string{req.Token}, s.tokenHash) {
		s.authLimiter.fail(ip)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	s.authLimiter.success(ip)
	id := s.sessions.Create()
	if id == "" {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.setSessionCookie(w, r, id)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handlePairMint mints one single-use 8-character headset pairing code. The
// route is wrapped in requireToken, so only an authenticated session (cookie or
// session token -- never the metrics token) reaches it.
func (s *Server) handlePairMint(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	code, err := s.pairCodes.Mint()
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"code":   code,
		"ttlSec": int(pairingCodeTTL.Seconds()),
	})
}

// handleStreamTicket mints one single-use ticket for the next /q72b upgrade.
// The route is wrapped in requireToken. The viewer names the WebTransport host
// it is about to open and is refused when that is not this server, so a crafted
// ?wt= link cannot make a paired headset hand a live ticket to another host.
func (s *Server) handleStreamTicket(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if !s.tokenSet {
		// Open dev mode: /q72b needs no credential.
		writeJSON(w, http.StatusOK, map[string]string{"ticket": ""})
		return
	}
	var req struct {
		Host string `json:"host"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if !s.allowedViewerHost(strings.ToLower(strings.Trim(req.Host, "[]"))) {
		http.Error(w, "stream host is not this server", http.StatusForbidden)
		return
	}
	sessionID := ""
	if c, err := r.Cookie(sessionCookieName); err == nil && s.sessions.Validate(c.Value) {
		sessionID = c.Value
	} else if !constantTimeTokenMatch(requestTokenCandidates(r), s.tokenHash) {
		// The session ended after requireToken: never mint an unbound ticket.
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	ticket, err := s.tickets.Mint(sessionID)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ticket": ticket,
		"ttlSec": int(streamTicketTTL.Seconds()),
	})
}

// handleAuthPair consumes a single-use pairing code and exchanges it for an
// HttpOnly cookie. It has its own tighter per-IP budget (5 failures / 60 s ->
// 429) so a 40-bit code can never be brute-forced.
func (s *Server) handleAuthPair(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	ip := clientIP(r)
	if s.pairLimiter.blocked(ip) {
		w.Header().Set("Retry-After", strconv.Itoa(int(pairFailWindow.Seconds())))
		http.Error(w, "too many requests", http.StatusTooManyRequests)
		return
	}
	var req struct {
		Code string `json:"code"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		s.pairLimiter.fail(ip)
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if !s.pairCodes.Consume(req.Code) {
		s.pairLimiter.fail(ip)
		http.Error(w, "invalid or expired pairing code", http.StatusUnauthorized)
		return
	}
	s.pairLimiter.success(ip)
	id := s.sessions.Create()
	if id == "" {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.setSessionCookie(w, r, id)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleAuthLogout deletes the browser session (if any) and clears the cookie.
func (s *Server) handleAuthLogout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	if c, err := r.Cookie(sessionCookieName); err == nil {
		s.sessions.Delete(c.Value)
	}
	s.clearSessionCookie(w, r)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// originAllowed is the viewer-origin allowlist for WebTransport. It is only
// enforced when token auth or CA TLS is active; otherwise (local dev and the
// existing tests) any origin is accepted for backward compatibility. An empty
// Origin is always allowed so non-browser tests/CLI clients keep working.
func (s *Server) originAllowed(origin string) bool {
	if !s.tokenSet && !s.cert.Load().CATrusted {
		return true
	}
	return s.apiOriginAllowed(origin)
}

// apiOriginAllowed enforces the host and port allowlist even without authentication.
func (s *Server) apiOriginAllowed(origin string) bool {
	origin = strings.TrimSpace(origin)
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return false
	}
	if !s.allowedViewerHost(strings.ToLower(u.Hostname())) {
		return false
	}
	port := u.Port()
	if port == "" {
		// Browsers omit the scheme's default port from Origin, so a viewer
		// served on 80/443 arrives port-less; fall back to that default and
		// let the bound-port comparison below decide. With no listener
		// bound there is nothing to match against, so keep rejecting.
		if s.httpLn == nil {
			return false
		}
		if u.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	if s.httpLn != nil && port != strconv.Itoa(portOf(s.httpLn.Addr())) {
		return false
	}
	return true
}

// allowedViewerHost accepts loopback names/IPs, discovered LAN IPs, and the
// certificate's DNS/IP SANs (the exact hosts a Quest Browser viewer can use).
func (s *Server) allowedViewerHost(host string) bool {
	switch host {
	case "localhost", "127.0.0.1", "::1":
		return true
	}
	for _, ep := range DiscoverLANEndpoints() {
		if strings.EqualFold(ep.IP.String(), host) {
			return true
		}
	}
	if cert := s.cert.Load(); cert != nil && cert.TLSCert.Leaf != nil {
		for _, dns := range cert.TLSCert.Leaf.DNSNames {
			if strings.EqualFold(dns, host) {
				return true
			}
		}
		for _, ip := range cert.TLSCert.Leaf.IPAddresses {
			if strings.EqualFold(ip.String(), host) {
				return true
			}
		}
	}
	return false
}

// checkViewerOrigin reports whether r's Origin header is acceptable for a
// state-changing viewer API. Requests without an Origin (CLI, native tests)
// are always allowed; browser requests must match the viewer allowlist.
func (s *Server) checkViewerOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if strings.TrimSpace(origin) == "" {
		return true
	}
	return s.apiOriginAllowed(origin)
}

// checkOrigin adapts originAllowed to webtransport.Server.CheckOrigin.
func (s *Server) checkOrigin(r *http.Request) bool {
	return s.originAllowed(r.Header.Get("Origin"))
}

// withSecurityHeaders adds hardening headers to API/dashboard/HTML responses
// whenever token auth or CA TLS is active. HSTS is only meaningful (and only
// emitted) when the viewer is actually served over CA HTTPS.
func (s *Server) withSecurityHeaders(next http.Handler) http.Handler {
	if !s.tokenSet && !s.cert.Load().CATrusted {
		return next
	}
	caHTTPS := s.cert.Load().CATrusted
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Cache-Control", "no-store")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Content-Security-Policy", "frame-ancestors 'none'")
		if caHTTPS {
			h.Set("Strict-Transport-Security", "max-age=31536000")
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) handleStatus(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(s.Status())
}

// healthTierMetricCode maps an aggregated health tier to its numeric
// Prometheus code: 0 healthy, 1 degraded, 2 critical. Empty and
// unrecognized tiers normalize exactly like FormatHealthSummary (empty
// healthy, unrecognized degraded) via formatHealthTier.
func healthTierMetricCode(t HealthTier) int {
	switch formatHealthTier(t) {
	case HealthTierCritical:
		return 2
	case HealthTierDegraded:
		return 1
	default:
		return 0
	}
}

// handleStreamHealth serves GET /api/health/stream: the deterministic
// StreamQualityGrade report (EXCELLENT/GOOD/DEGRADED/CRITICAL) computed
// from the live Status snapshot, the latest feedback RTT, and the target
// bitrate via ComputeStreamHealthReportFromStatus. The route is wrapped
// in requireToken exactly like /api/status (session token / Bearer /
// ?token= / ocx_session cookie; the metrics token is rejected; open
// when no token is configured). The report carries only grades, fixed
// reason codes, and sanitized numbers -- never credentials, URLs, or
// filesystem paths -- and is always served Cache-Control: no-store,
// including in open dev mode where withSecurityHeaders is a no-op.
func (s *Server) handleStreamHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	st := s.Status()
	// lastFb/hasLastFb are written under s.mu.Lock on the feedback path;
	// copy the RTT out under the read lock so this handler is race-free
	// against concurrent feedback and session resets.
	s.mu.RLock()
	rttMs := 0.0
	if s.hasLastFb {
		rttMs = s.lastFb.RttMs()
	}
	s.mu.RUnlock()
	writeJSON(w, http.StatusOK, ComputeStreamHealthReportFromStatus(st, rttMs, time.Now().UTC()))
}

// handleMetrics exposes live server, controller, audio, and DRS telemetry in
// standard Prometheus text exposition format (zero external dependencies).
// It also folds the transport HealthSummary (LTR recovery counters, frame
// drop rate, aggregated tier) into the exposition. Every value emitted is a
// counter, rate, or tier code: the endpoint is strictly credential-free and
// never includes tokens, URLs, IPs, or session IDs.
func (s *Server) handleMetrics(w http.ResponseWriter, _ *http.Request) {
	st := s.Status()
	// Tier/drop-rate come from the snapshot's own (recent-window,
	// current-session) summary so this scrape agrees with /api/status;
	// the _total counters below use the lifetime atomics, which stay
	// monotonic across sessions.
	health := st.HealthSummary
	ltrRecoveryTotal := s.ltrRecovery.Load()
	ltrAckTotal := s.ltrAck.Load()
	ltrFallbackTotal := s.ltrFallback.Load()
	tierCode := healthTierMetricCode(health.Tier)
	conn := 0
	if st.Connected {
		conn = 1
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	_, _ = fmt.Fprintf(w,
		"# HELP opencloudxr_connected Whether a WebXR headset is currently connected (0 or 1).\n"+
			"# TYPE opencloudxr_connected gauge\nopencloudxr_connected %d\n"+
			"# HELP opencloudxr_poses_received_total Total 90 Hz headset pose datagrams received.\n"+
			"# TYPE opencloudxr_poses_received_total counter\nopencloudxr_poses_received_total %d\n"+
			"# HELP opencloudxr_inputs_received_total Total 90 Hz Touch v3 / hand input datagrams received.\n"+
			"# TYPE opencloudxr_inputs_received_total counter\nopencloudxr_inputs_received_total %d\n"+
			"# HELP opencloudxr_feedback_packets_total Total 10 Hz OPENCLOUDXR-v1 feedback packets received.\n"+
			"# TYPE opencloudxr_feedback_packets_total counter\nopencloudxr_feedback_packets_total %d\n"+
			"# HELP opencloudxr_frames_sent_total Total HEVC eye frames transmitted over WebTransport.\n"+
			"# TYPE opencloudxr_frames_sent_total counter\nopencloudxr_frames_sent_total{eye=\"0\"} %d\nopencloudxr_frames_sent_total{eye=\"1\"} %d\n"+
			"# HELP opencloudxr_frames_dropped_total Total HEVC eye frames dropped.\n"+
			"# TYPE opencloudxr_frames_dropped_total counter\nopencloudxr_frames_dropped_total{eye=\"0\"} %d\nopencloudxr_frames_dropped_total{eye=\"1\"} %d\n"+
			"# HELP opencloudxr_audio_downlink_packets_total Total 48 kHz Q72A speaker datagrams sent.\n"+
			"# TYPE opencloudxr_audio_downlink_packets_total counter\nopencloudxr_audio_downlink_packets_total %d\n"+
			"# HELP opencloudxr_audio_mic_packets_total Total 48 kHz Q72M microphone datagrams received.\n"+
			"# TYPE opencloudxr_audio_mic_packets_total counter\nopencloudxr_audio_mic_packets_total %d\n"+
			"# HELP opencloudxr_mic_stream_subscribers Current number of live GET /api/mic/stream subscribers.\n"+
			"# TYPE opencloudxr_mic_stream_subscribers gauge\nopencloudxr_mic_stream_subscribers %d\n"+
			"# HELP opencloudxr_mic_stream_dropped_chunks_total Total mic stream chunks dropped because a subscriber channel was full.\n"+
			"# TYPE opencloudxr_mic_stream_dropped_chunks_total counter\nopencloudxr_mic_stream_dropped_chunks_total %d\n"+
			"# HELP opencloudxr_haptics_sent_total Total Q72H controller haptic pulses sent.\n"+
			"# TYPE opencloudxr_haptics_sent_total counter\nopencloudxr_haptics_sent_total %d\n"+
			"# HELP opencloudxr_target_bitrate_bps Current AIMD target bitrate per eye in bits/sec.\n"+
			"# TYPE opencloudxr_target_bitrate_bps gauge\nopencloudxr_target_bitrate_bps %d\n"+
			"# HELP opencloudxr_render_scale_pct Current --url dynamic resolution scale percentage (50..125).\n"+
			"# TYPE opencloudxr_render_scale_pct gauge\nopencloudxr_render_scale_pct %d\n"+
			"# HELP opencloudxr_host_fps Sliding 1s host GPU render FPS in --url mode.\n"+
			"# TYPE opencloudxr_host_fps gauge\nopencloudxr_host_fps %.2f\n"+
			"# HELP opencloudxr_foveation_k Active analytical Mobius foveation strength k.\n"+
			"# TYPE opencloudxr_foveation_k gauge\nopencloudxr_foveation_k %.3f\n"+
			"# HELP opencloudxr_ltr_recoveries_total Total accepted single-eye LTR recoveries.\n"+
			"# TYPE opencloudxr_ltr_recoveries_total counter\nopencloudxr_ltr_recoveries_total %d\n"+
			"# HELP opencloudxr_ltr_acks_total Total viewer Q72L LTR acknowledgements received.\n"+
			"# TYPE opencloudxr_ltr_acks_total counter\nopencloudxr_ltr_acks_total %d\n"+
			"# HELP opencloudxr_ltr_fallbacks_total Total LTR recovery fallbacks to full IDR.\n"+
			"# TYPE opencloudxr_ltr_fallbacks_total counter\nopencloudxr_ltr_fallbacks_total %d\n"+
			"# HELP opencloudxr_frame_drop_rate Recent (~10s, current session) frame drop rate dropped/(sent+dropped) across both eyes; matches healthSummary.frameDropRate.\n"+
			"# TYPE opencloudxr_frame_drop_rate gauge\nopencloudxr_frame_drop_rate %.6f\n"+
			"# HELP opencloudxr_health_tier Aggregated transport health tier (0 healthy, 1 degraded, 2 critical).\n"+
			"# TYPE opencloudxr_health_tier gauge\nopencloudxr_health_tier %d\n",
		conn, st.PosesReceived, st.InputsReceived, st.FeedbackPackets,
		st.FramesSent[0], st.FramesSent[1], st.FramesDropped[0], st.FramesDropped[1],
		st.AudioDownPackets, st.AudioMicPackets, st.MicStreamSubscribers, st.MicStreamDroppedChunks, st.HapticsSent,
		st.TargetBitrateBps, st.RenderScalePct, st.HostFPS, st.FoveationK,
		ltrRecoveryTotal, ltrAckTotal, ltrFallbackTotal,
		health.FrameDropRate, tierCode,
	)
}

func (s *Server) handleSwitchURL(w http.ResponseWriter, r *http.Request) {
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.cfg.OnSwitchURL == nil {
		http.Error(w, "server not running in --url mode", http.StatusBadRequest)
		return
	}
	var req struct {
		URL string `json:"url"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	switched, err := s.cfg.OnSwitchURL(req.URL)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "url": switched})
}

func (s *Server) handleBitrate(w http.ResponseWriter, r *http.Request) {
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Mbps int `json:"mbps"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if req.Mbps < 4 || req.Mbps > 80 {
		http.Error(w, "mbps must be in 4..80", http.StatusBadRequest)
		return
	}
	bps := uint32(req.Mbps) * 1_000_000
	s.applyOperatorBitrate(bps)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "bitrateBps": bps})
}

// handleMic applies the clinician host microphone mute latch for POST
// /api/mic {"muted":bool}. It only flips atomics: the Q72M receive path reads
// them lock-free and the 90 Hz video hot path never touches them.
func (s *Server) handleMic(w http.ResponseWriter, r *http.Request) {
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Muted bool `json:"muted"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	s.SetMicMuted(req.Muted)
	if req.Muted {
		s.SetMicRMS(0)
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "muted": req.Muted})
}

// handleKick disconnects the active headset for POST /api/session/kick. It is
// gated by the session token (never the read-only metrics token) and by the
// viewer Origin allowlist when a browser sends an Origin header. A kick with
// no active session is 409 Conflict, so a double-kick is idempotent-safe.
func (s *Server) handleKick(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	gen, kicked := s.KickSession()
	w.Header().Set("Content-Type", "application/json")
	if !kicked {
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{"kicked": false, "error": "no active session"})
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"kicked": true, "sessGen": gen})
}

func (s *Server) handleTestHaptic(w http.ResponseWriter, r *http.Request) {
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Hand       uint8  `json:"hand"`
		Intensity  uint8  `json:"intensity"`
		DurationMs uint32 `json:"durationMs"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if req.Hand > 1 {
		http.Error(w, "hand must be 0 or 1", http.StatusBadRequest)
		return
	}
	if req.Intensity == 0 {
		req.Intensity = 180
	}
	if req.DurationMs == 0 || req.DurationMs > 2000 {
		req.DurationMs = 60
	}
	seq := uint32(s.hapticsSent.Load() + 1)
	sent := s.SendHaptic(HapticDatagram{
		Hand:       req.Hand,
		Intensity:  req.Intensity,
		Flags:      1,
		DurationMs: req.DurationMs,
		Seq:        seq,
	})
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "sent": sent, "hand": req.Hand})
}

func (s *Server) handleTraceStatus(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if s.cfg.DisableTrace {
		_ = json.NewEncoder(w).Encode(map[string]bool{"disabled": true})
		return
	}
	if s.trace == nil {
		_ = json.NewEncoder(w).Encode(TraceStatus{})
		return
	}
	_ = json.NewEncoder(w).Encode(s.trace.Status())
}

func (s *Server) handleTraceSave(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.trace == nil {
		http.Error(w, "trace recorder unavailable", http.StatusServiceUnavailable)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	var req struct {
		Path string `json:"path"`
	}
	if r.Body != nil {
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil && err != io.EOF {
			http.Error(w, "invalid json", http.StatusBadRequest)
			return
		}
	}
	// The caller may name only a plain file inside the snapshot directory;
	// never a path elsewhere on the host. Validate before touching the
	// filesystem so a rejected request creates no file or directory.
	name := req.Path
	if name != "" {
		suffix := ".jsonl"
		if strings.HasSuffix(name, ".jsonl.gz") {
			suffix = ".jsonl.gz"
		}
		if !strings.HasSuffix(name, ".jsonl") && !strings.HasSuffix(name, ".jsonl.gz") ||
			len(name) <= len(suffix) ||
			name == "." || name == ".." ||
			strings.ContainsAny(name, "/\\") || strings.ContainsRune(name, '\x00') ||
			filepath.IsAbs(name) || filepath.Base(name) != name {
			http.Error(w, "invalid path", http.StatusBadRequest)
			return
		}
	} else {
		name = fmt.Sprintf("motion-trace-%s.jsonl.gz", time.Now().Format("20060102-150405"))
	}
	dir := s.cfg.TraceSnapshotDir
	if dir == "" {
		// Private per-snapshot temp dir (0700): never a predictable path in
		// the shared temp directory.
		tmpDir, err := os.MkdirTemp("", "opencloudxr-traces-*")
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		dir = tmpDir
	} else if err := os.MkdirAll(dir, 0o700); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	outPath := filepath.Join(dir, name)
	if _, err := os.Lstat(outPath); err == nil {
		http.Error(w, "file already exists", http.StatusConflict)
		return
	} else if !os.IsNotExist(err) {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	n, dur, err := s.trace.SaveSnapshot(outPath)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":          true,
		"path":        outPath,
		"samples":     n,
		"durationSec": dur,
	})
}

func (s *Server) handleRenderScale(w http.ResponseWriter, r *http.Request) {
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.cfg.OnRenderScale == nil {
		http.Error(w, "render scale DRS is only available in --url mode", http.StatusBadRequest)
		return
	}
	var req struct {
		ScalePct *int  `json:"scalePct"`
		Auto     *bool `json:"auto"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	setScale := req.ScalePct != nil
	var scale uint16
	if setScale {
		if *req.ScalePct < 50 || *req.ScalePct > 125 {
			http.Error(w, "scalePct must be in 50..125", http.StatusBadRequest)
			return
		}
		scale = uint16(*req.ScalePct)
	}
	if !setScale && req.Auto == nil {
		http.Error(w, "scalePct or auto is required", http.StatusBadRequest)
		return
	}
	// Scale with no auto field is an operator grab: pause a running loop.
	// {auto:false} disables cleanly. {auto:true} resumes. Off stays off.
	autoMode := -1
	switch {
	case req.Auto != nil && *req.Auto:
		autoMode = 1
	case req.Auto != nil && !*req.Auto:
		autoMode = 0
	case setScale && s.autoDRS.Load() == 1:
		autoMode = 2
	}
	if !s.cfg.OnRenderScale(scale, setScale, autoMode) {
		http.Error(w, "render scale update failed", http.StatusBadGateway)
		return
	}
	now := time.Now()
	s.mu.Lock()
	if setScale {
		s.scaleWant = scale
		s.scaleHold = now.Add(1500 * time.Millisecond)
	}
	if autoMode >= 0 {
		s.autoDRSHold = now.Add(1500 * time.Millisecond)
	}
	if autoMode == 1 {
		s.scaleHold = time.Time{} // shim owns the rung; don't freeze the slider
	}
	s.mu.Unlock()
	if setScale {
		s.renderScalePct.Store(uint32(scale))
	}
	if autoMode >= 0 {
		s.autoDRS.Store(uint32(autoMode))
	}
	name := autoDRSName(s.autoDRS.Load())
	w.Header().Set("Content-Type", "application/json")
	resp := map[string]any{
		"ok":       true,
		"auto":     name == "on",
		"autoDRS":  name,
		"scalePct": uint16(s.renderScalePct.Load()),
	}
	_ = json.NewEncoder(w).Encode(resp)
}

func (s *Server) buildHTTPServer() {
	// HTTP/1.1 viewer + status server. When a token is configured, every
	// /api/* route (except /api/auth/status, the loopback-only
	// /api/url-bridge with its own BridgeToken, and the unlock/pair/logout
	// ceremonies which carry their own limiters) is gated with checkToken
	// (401 on failure, checked before any handler/state runs).
	// /, /index.html, /dashboard(.html), static JS/CSS, and /healthz stay
	// open: they are static shells that contain no secrets and no server
	// state, and the browser needs them to render the unlock overlay. Every
	// piece of live data still comes from a gated /api/* route.
	httpMux := http.NewServeMux()
	httpMux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok\n"))
	})
	// Phase 14 auth ceremony. /api/auth/status is deliberately always
	// reachable and returns nothing but two booleans.
	httpMux.HandleFunc("/api/auth/status", s.handleAuthStatus)
	httpMux.HandleFunc("/api/auth/unlock", s.handleAuthUnlock)
	httpMux.HandleFunc("/api/auth/pair", s.handleAuthPair)
	httpMux.HandleFunc("/api/auth/logout", s.handleAuthLogout)
	// Minting requires an authenticated session (cookie or session token);
	// the metrics token is never accepted here.
	httpMux.Handle("/api/pair/mint", s.requireToken(http.HandlerFunc(s.handlePairMint)))
	httpMux.Handle("/api/auth/stream-ticket", s.requireToken(http.HandlerFunc(s.handleStreamTicket)))
	httpMux.Handle("/api/status", s.requireToken(http.HandlerFunc(s.handleStatus)))
	// Stream health grading shares /api/status's exact policy: the
	// session token (or cookie), never the metrics token.
	httpMux.Handle("/api/health/stream", s.requireToken(http.HandlerFunc(s.handleStreamHealth)))
	// /api/metrics uses the dedicated read-only metrics token when set; the
	// session token is NOT accepted there in that case.
	httpMux.Handle("/api/metrics", s.requireMetricsToken(http.HandlerFunc(s.handleMetrics)))
	httpMux.Handle("/api/switch-url", s.requireToken(http.HandlerFunc(s.handleSwitchURL)))
	httpMux.Handle("/api/bitrate", s.requireToken(http.HandlerFunc(s.handleBitrate)))
	httpMux.Handle("/api/mic", s.requireToken(http.HandlerFunc(s.handleMic)))
	// Track 2 mic PCM stream. Deliberately NOT wrapped in requireToken:
	// that middleware writes an "unauthorized" body on 401, but this
	// endpoint must return a bare 401 (empty body) before any PCM byte.
	// handleMicStream gates itself with checkToken (session token /
	// Bearer / ocx_session cookie; metrics token rejected) plus the same
	// authLimiter authorize() uses (bare 429, empty body, when blocked)
	// instead.
	httpMux.HandleFunc("/api/mic/stream", s.handleMicStream)
	httpMux.Handle("/api/session/kick", s.requireToken(http.HandlerFunc(s.handleKick)))
	httpMux.Handle("/api/render-scale", s.requireToken(http.HandlerFunc(s.handleRenderScale)))
	httpMux.Handle("/api/test-haptic", s.requireToken(http.HandlerFunc(s.handleTestHaptic)))
	httpMux.Handle("/api/latency", s.requireToken(http.HandlerFunc(s.handleLatency)))
	httpMux.Handle("/api/trace/status", s.requireToken(http.HandlerFunc(s.handleTraceStatus)))
	httpMux.Handle("/api/trace/save", s.requireToken(http.HandlerFunc(s.handleTraceSave)))
	// The dashboard shell is open so it can render its own unlock form; its
	// data (and the Pair Headset / Logout actions) still require auth.
	httpMux.HandleFunc("/dashboard", func(w http.ResponseWriter, r *http.Request) {
		target := "/dashboard.html"
		if tok := r.URL.Query().Get("token"); tok != "" {
			target += "?token=" + url.QueryEscape(tok)
		}
		http.Redirect(w, r, target, http.StatusFound)
	})
	if s.cfg.URLBridgeHandler != nil {
		// Loopback + BridgeToken only: the host Chromium shim never gets the
		// session Token, so an untrusted --url page cannot reach /q72b,
		// /api/switch-url, or /api/trace/save.
		httpMux.Handle("/api/url-bridge", s.requireBridgeToken(s.cfg.URLBridgeHandler))
	}
	// The dashboard HTML shell is static (no pairing URLs, cert hash, or
	// patient data are embedded); everything it displays is fetched from the
	// gated /api/* routes. Serving it openly lets an unauthenticated browser
	// render the unlock form instead of a bare 401.
	viewerH := viewer.Handler()
	httpMux.Handle("/dashboard.html", viewerH)
	httpMux.Handle("/", viewerH)

	var httpHandler http.Handler = httpMux
	httpHandler = s.withSecurityHeaders(httpHandler)
	if s.tokenSet {
		// Never leak ?token= to third parties via Referer on any HTTP response.
		secured := httpHandler
		httpHandler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Referrer-Policy", "no-referrer")
			secured.ServeHTTP(w, r)
		})
	}

	s.httpSrv = &http.Server{
		Handler:           httpHandler,
		ReadHeaderTimeout: 5 * time.Second,
	}
	if s.cert.Load().CATrusted {
		s.httpSrv.TLSConfig = &tls.Config{
			GetCertificate: s.getCertificate,
			NextProtos:     []string{"http/1.1"},
		}
	}
}
