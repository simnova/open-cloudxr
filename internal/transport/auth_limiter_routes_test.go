// auth_limiter_routes_test.go -- OUT-STREAM-03: the per-IP failed-auth
// limiter (authLimiter) now also covers GET /api/mic/stream and
// GET /api/auth/status, the two routes that previously called checkToken
// directly and allowed unlimited token guesses.
//
//   - /api/mic/stream: failures count, success resets, a blocked IP gets a
//     bare 429 (Retry-After, empty body) before any subscriber slot, and
//     the 401 body stays empty.
//   - /api/auth/status: always 200 with exactly {authRequired, ok}; wrong
//     explicit credentials count, no-credential and stale-cookie-only
//     requests neither count nor reset, and a blocked IP reports ok:false
//     even with the right token.
//   - No token configured: both routes behave as before.
package transport

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	authLimiterRouteToken = "auth-limiter-route-session-token-0123456789"
	authLimiterRouteWrong = "auth-limiter-route-wrong-token-9876543210"
)

// authLimiterRouteRequireNoSecrets fails if a response body leaks either
// the real session token or the wrong token that was presented.
func authLimiterRouteRequireNoSecrets(t *testing.T, body string) {
	t.Helper()
	if strings.Contains(body, authLimiterRouteToken) {
		t.Fatalf("response body leaked the session token: %q", body)
	}
	if strings.Contains(body, authLimiterRouteWrong) {
		t.Fatalf("response body leaked the presented token: %q", body)
	}
}

// authLimiterRouteDo performs one terminating GET (no setup, or setup
// applied to the request) and returns the response and body. Every body is
// checked for token leakage, so all callers get that assertion for free.
func authLimiterRouteDo(t *testing.T, rawURL string, setup func(*http.Request)) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		t.Fatalf("NewRequest %s: %v", rawURL, err)
	}
	if setup != nil {
		setup(req)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", rawURL, err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	authLimiterRouteRequireNoSecrets(t, string(body))
	return resp, string(body)
}

// authLimiterRouteWrongVariant cycles the explicit credential carriers for
// attempt i: X-OpenCloudXR-Token header, Authorization: Bearer, ?token=.
// Rotating them means a limiter that ignored any one carrier would never
// reach the limit in these tests.
func authLimiterRouteWrongVariant(base, path string, i int) (string, func(*http.Request)) {
	switch i % 3 {
	case 0:
		return base + path, func(req *http.Request) {
			req.Header.Set("X-OpenCloudXR-Token", authLimiterRouteWrong)
		}
	case 1:
		return base + path, func(req *http.Request) {
			req.Header.Set("Authorization", "Bearer "+authLimiterRouteWrong)
		}
	default:
		return base + path + "?token=" + authLimiterRouteWrong, nil
	}
}

func authLimiterRouteHeaderToken(token string) func(*http.Request) {
	return func(req *http.Request) {
		req.Header.Set("X-OpenCloudXR-Token", token)
	}
}

func authLimiterRouteBearerToken(token string) func(*http.Request) {
	return func(req *http.Request) {
		req.Header.Set("Authorization", "Bearer "+token)
	}
}

// authLimiterRouteStatus calls /api/auth/status and decodes the reply,
// asserting it stays a 200 with exactly the two known booleans.
func authLimiterRouteStatus(t *testing.T, base string, setup func(*http.Request)) (authRequired, ok bool) {
	t.Helper()
	resp, body := authLimiterRouteDo(t, base+"/api/auth/status", setup)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/auth/status = %d (%q), want 200 (always reachable)", resp.StatusCode, body)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &raw); err != nil {
		t.Fatalf("decode /api/auth/status %q: %v", body, err)
	}
	if len(raw) != 2 {
		t.Fatalf("/api/auth/status keys = %v, want exactly {authRequired, ok} (body %q)", raw, body)
	}
	var st struct {
		AuthRequired bool `json:"authRequired"`
		OK           bool `json:"ok"`
	}
	if err := json.Unmarshal([]byte(body), &st); err != nil {
		t.Fatalf("decode /api/auth/status booleans %q: %v", body, err)
	}
	return st.AuthRequired, st.OK
}

// authLimiterRouteOpenMic opens a successful /api/mic/stream subscription
// (which then streams forever) and returns the response plus a close func
// that cancels the request and closes the body.
func authLimiterRouteOpenMic(t *testing.T, base, bearerToken string) (*http.Response, func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/mic/stream", nil)
	if err != nil {
		cancel()
		t.Fatalf("NewRequest /api/mic/stream: %v", err)
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		cancel()
		t.Fatalf("GET /api/mic/stream: %v", err)
	}
	return resp, func() {
		cancel()
		_ = resp.Body.Close()
	}
}

func authLimiterRouteWaitSubs(t *testing.T, srv *Server, want int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if got := srv.MicStreamSubscribers(); got == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("MicStreamSubscribers() = %d, want %d", srv.MicStreamSubscribers(), want)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// TestAuthLimiterMicStreamWrongTokensTripLimit: repeated wrong tokens on
// /api/mic/stream count against authLimiter (mixing header, Bearer,
// ?token= and no credential at all -- a protected route counts all of
// them, like authorize()), trip it at the limit, and the block is then
// visible on /api/status. A blocked mic request is a bare 429 with
// Retry-After and an empty body, taken before any subscriber slot.
func TestAuthLimiterMicStreamWrongTokensTripLimit(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: authLimiterRouteToken})
	base := "http://" + srv.HTTPAddr()
	wantRetry := strconv.Itoa(int(authFailWindow.Seconds()))

	for i := 0; i < authFailLimit; i++ {
		var rawURL string
		var setup func(*http.Request)
		switch i % 4 {
		case 0:
			rawURL, setup = authLimiterRouteWrongVariant(base, "/api/mic/stream", 0)
		case 1:
			rawURL, setup = authLimiterRouteWrongVariant(base, "/api/mic/stream", 1)
		case 2:
			rawURL, setup = authLimiterRouteWrongVariant(base, "/api/mic/stream", 2)
		default:
			rawURL, setup = base+"/api/mic/stream", nil // no credential at all
		}
		resp, body := authLimiterRouteDo(t, rawURL, setup)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("wrong-token mic attempt %d = %d (%q), want 401", i+1, resp.StatusCode, body)
		}
		if body != "" {
			t.Fatalf("wrong-token mic attempt %d body = %q, want empty", i+1, body)
		}
		if got := srv.MicStreamSubscribers(); got != 0 {
			t.Fatalf("failed mic auth took a subscriber slot: %d subscribers", got)
		}
	}

	// Over the limit now: even the right token is refused, with a bare
	// 429 before any subscriber slot is taken.
	resp, body := authLimiterRouteDo(t, base+"/api/mic/stream", authLimiterRouteBearerToken(authLimiterRouteToken))
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("blocked mic stream = %d (%q), want 429", resp.StatusCode, body)
	}
	if got := resp.Header.Get("Retry-After"); got != wantRetry {
		t.Fatalf("blocked mic Retry-After = %q, want %q", got, wantRetry)
	}
	if body != "" {
		t.Fatalf("blocked mic body = %q, want empty", body)
	}
	if got := srv.MicStreamSubscribers(); got != 0 {
		t.Fatalf("blocked mic took a subscriber slot: %d subscribers", got)
	}

	// The block is visible on /api/status (shared limiter), which stays
	// the authorize() 429 for the right token too.
	resp, body = authLimiterRouteDo(t, base+"/api/status", authLimiterRouteHeaderToken(authLimiterRouteToken))
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("/api/status after mic trip = %d (%q), want 429", resp.StatusCode, body)
	}
	if got := resp.Header.Get("Retry-After"); got != wantRetry {
		t.Fatalf("/api/status Retry-After = %q, want %q", got, wantRetry)
	}
}

// TestAuthLimiterMicStreamSuccessResetsAndValidWorks: a valid token under
// the limit still streams, and the success resets the failure count just
// like authorize() -- limit-1 failures, one success, then limit-1 more
// failures must not block.
func TestAuthLimiterMicStreamSuccessResetsAndValidWorks(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: authLimiterRouteToken})
	base := "http://" + srv.HTTPAddr()

	wrongMic := func() {
		t.Helper()
		resp, body := authLimiterRouteDo(t, base+"/api/mic/stream", authLimiterRouteHeaderToken(authLimiterRouteWrong))
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("wrong-token mic = %d (%q), want 401", resp.StatusCode, body)
		}
		if body != "" {
			t.Fatalf("wrong-token mic body = %q, want empty", body)
		}
	}
	validMic := func() {
		t.Helper()
		resp, closeStream := authLimiterRouteOpenMic(t, base, authLimiterRouteToken)
		if resp.StatusCode != http.StatusOK {
			closeStream()
			t.Fatalf("valid-token mic under limit = %d, want 200", resp.StatusCode)
		}
		closeStream()
		authLimiterRouteWaitSubs(t, srv, 0)
	}

	for i := 0; i < authFailLimit-1; i++ {
		wrongMic()
	}
	validMic() // resets the count
	for i := 0; i < authFailLimit-1; i++ {
		wrongMic() // would be 429s from the 2nd on if the reset had not happened
	}
	validMic()
}

// TestAuthLimiterAuthStatusWrongExplicitTokensTripLimit: wrong explicit
// credentials on /api/auth/status (rotating header / Bearer / ?token=)
// count against authLimiter; the route itself stays a reachable 200 with
// exactly the two booleans, a blocked IP reports ok:false even with the
// right token, and the block is then visible on /api/status.
func TestAuthLimiterAuthStatusWrongExplicitTokensTripLimit(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: authLimiterRouteToken})
	base := "http://" + srv.HTTPAddr()

	for i := 0; i < authFailLimit; i++ {
		rawURL, setup := authLimiterRouteWrongVariant(base, "/api/auth/status", i)
		// wrongVariant builds base+path(+query); issue it directly so the
		// ?token= carrier lands on this route.
		resp, body := authLimiterRouteDo(t, rawURL, setup)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("wrong-token auth/status attempt %d = %d (%q), want 200", i+1, resp.StatusCode, body)
		}
		var raw map[string]json.RawMessage
		if err := json.Unmarshal([]byte(body), &raw); err != nil || len(raw) != 2 {
			t.Fatalf("wrong-token auth/status attempt %d body = %q (keys %v, err %v), want exactly two booleans", i+1, body, raw, err)
		}
		var st struct {
			AuthRequired bool `json:"authRequired"`
			OK           bool `json:"ok"`
		}
		if err := json.Unmarshal([]byte(body), &st); err != nil {
			t.Fatalf("decode auth/status attempt %d %q: %v", i+1, body, err)
		}
		if !st.AuthRequired || st.OK {
			t.Fatalf("wrong-token auth/status attempt %d = %+v, want authRequired=true ok=false", i+1, st)
		}
	}

	// Blocked now: the right token still gets 200, but ok:false -- via
	// every carrier.
	for name, setup := range map[string]func(*http.Request){
		"header": authLimiterRouteHeaderToken(authLimiterRouteToken),
		"bearer": authLimiterRouteBearerToken(authLimiterRouteToken),
	} {
		if req, ok := authLimiterRouteStatus(t, base, setup); !req || ok {
			t.Fatalf("blocked auth/status via %s = authRequired=%v ok=%v, want true/false", name, req, ok)
		}
	}
	if req, ok := func() (bool, bool) {
		resp, body := authLimiterRouteDo(t, base+"/api/auth/status?token="+authLimiterRouteToken, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("blocked auth/status via ?token= = %d (%q), want 200", resp.StatusCode, body)
		}
		var st struct {
			AuthRequired bool `json:"authRequired"`
			OK           bool `json:"ok"`
		}
		if err := json.Unmarshal([]byte(body), &st); err != nil {
			t.Fatalf("decode blocked auth/status %q: %v", body, err)
		}
		return st.AuthRequired, st.OK
	}(); !req || ok {
		t.Fatalf("blocked auth/status via ?token= = authRequired=%v ok=%v, want true/false", req, ok)
	}

	// The block is visible on /api/status, and on /api/mic/stream (bare
	// 429, empty body) -- one shared limiter across routes.
	resp, _ := authLimiterRouteDo(t, base+"/api/status", authLimiterRouteHeaderToken(authLimiterRouteToken))
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("/api/status after auth/status trip = %d, want 429", resp.StatusCode)
	}
	resp, body := authLimiterRouteDo(t, base+"/api/mic/stream", authLimiterRouteBearerToken(authLimiterRouteToken))
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("mic stream after auth/status trip = %d (%q), want 429", resp.StatusCode, body)
	}
	if body != "" {
		t.Fatalf("blocked mic body = %q, want empty", body)
	}
}

// TestAuthLimiterAuthStatusNoCredentialAndStaleCookieDoNotTrip: many
// no-credential and stale-cookie-only status calls (normal page loads)
// never trip the limiter, and a valid token still works afterwards on
// every route.
func TestAuthLimiterAuthStatusNoCredentialAndStaleCookieDoNotTrip(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: authLimiterRouteToken})
	base := "http://" + srv.HTTPAddr()

	staleCookie := func(req *http.Request) {
		req.Header.Set("Cookie", sessionCookieName+"=stale-deadbeef-not-a-live-session")
	}
	for i := 0; i < authFailLimit+5; i++ {
		if req, ok := authLimiterRouteStatus(t, base, nil); !req || ok {
			t.Fatalf("no-credential auth/status %d = authRequired=%v ok=%v, want true/false", i+1, req, ok)
		}
	}
	for i := 0; i < authFailLimit+5; i++ {
		if req, ok := authLimiterRouteStatus(t, base, staleCookie); !req || ok {
			t.Fatalf("stale-cookie auth/status %d = authRequired=%v ok=%v, want true/false", i+1, req, ok)
		}
	}

	// Not locked out: the valid token works on /api/auth/status,
	// /api/status and /api/mic/stream.
	if req, ok := authLimiterRouteStatus(t, base, authLimiterRouteHeaderToken(authLimiterRouteToken)); !req || !ok {
		t.Fatalf("valid-token auth/status = authRequired=%v ok=%v, want true/true", req, ok)
	}
	resp, _ := authLimiterRouteDo(t, base+"/api/status", authLimiterRouteHeaderToken(authLimiterRouteToken))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/status with valid token after no-cred/stale calls = %d, want 200", resp.StatusCode)
	}
	streamResp, closeStream := authLimiterRouteOpenMic(t, base, authLimiterRouteToken)
	if streamResp.StatusCode != http.StatusOK {
		closeStream()
		t.Fatalf("mic stream with valid token after no-cred/stale calls = %d, want 200", streamResp.StatusCode)
	}
	closeStream()
	authLimiterRouteWaitSubs(t, srv, 0)
}

// TestAuthLimiterAuthStatusNoCredentialOrStaleCookieDoNotReset: page-load
// style status calls must not launder earlier failures either -- after
// limit-1 wrong explicit attempts and a batch of no-credential /
// stale-cookie calls, one more wrong explicit attempt trips the limit.
func TestAuthLimiterAuthStatusNoCredentialOrStaleCookieDoNotReset(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: authLimiterRouteToken})
	base := "http://" + srv.HTTPAddr()

	for i := 0; i < authFailLimit-1; i++ {
		if req, ok := authLimiterRouteStatus(t, base, authLimiterRouteHeaderToken(authLimiterRouteWrong)); !req || ok {
			t.Fatalf("wrong-token auth/status %d = authRequired=%v ok=%v, want true/false", i+1, req, ok)
		}
	}
	staleCookie := func(req *http.Request) {
		req.Header.Set("Cookie", sessionCookieName+"=stale-deadbeef-not-a-live-session")
	}
	for i := 0; i < authFailLimit+3; i++ {
		setup := staleCookie
		if i%2 == 0 {
			setup = nil // no credential at all
		}
		if req, ok := authLimiterRouteStatus(t, base, setup); !req || ok {
			t.Fatalf("page-load auth/status %d = authRequired=%v ok=%v, want true/false", i+1, req, ok)
		}
	}

	// This is failure number authFailLimit iff nothing above counted or
	// reset. It must trip the limiter...
	if req, ok := authLimiterRouteStatus(t, base, authLimiterRouteBearerToken(authLimiterRouteWrong)); !req || ok {
		t.Fatalf("final wrong-token auth/status = authRequired=%v ok=%v, want true/false", req, ok)
	}
	// ...so the right token is now refused on /api/status.
	resp, _ := authLimiterRouteDo(t, base+"/api/status", authLimiterRouteHeaderToken(authLimiterRouteToken))
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("/api/status after limit-1 wrong + page loads + 1 wrong = %d, want 429 (page loads must not reset)", resp.StatusCode)
	}
}

// TestAuthLimiterNoTokenConfiguredBehavesAsToday: with no session token
// configured, wrong explicit tokens on /api/auth/status still report
// ok:true (authRequired:false), /api/mic/stream still streams, and no
// amount of wrong-token traffic trips anything.
func TestAuthLimiterNoTokenConfiguredBehavesAsToday(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{})
	base := "http://" + srv.HTTPAddr()

	for i := 0; i < authFailLimit+2; i++ {
		rawURL, setup := authLimiterRouteWrongVariant(base, "/api/auth/status", i)
		resp, body := authLimiterRouteDo(t, rawURL, setup)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("open-mode auth/status attempt %d = %d (%q), want 200", i+1, resp.StatusCode, body)
		}
		var st struct {
			AuthRequired bool `json:"authRequired"`
			OK           bool `json:"ok"`
		}
		if err := json.Unmarshal([]byte(body), &st); err != nil {
			t.Fatalf("decode open-mode auth/status %q: %v", body, err)
		}
		if st.AuthRequired || !st.OK {
			t.Fatalf("open-mode auth/status attempt %d = %+v, want authRequired=false ok=true", i+1, st)
		}
	}
	if req, ok := authLimiterRouteStatus(t, base, nil); req || !ok {
		t.Fatalf("open-mode no-credential auth/status = authRequired=%v ok=%v, want false/true", req, ok)
	}

	// Mic stream in open mode: a (meaningless) wrong token, and no token
	// at all, both stream as before.
	for _, tok := range []string{authLimiterRouteWrong, ""} {
		resp, closeStream := authLimiterRouteOpenMic(t, base, tok)
		if resp.StatusCode != http.StatusOK {
			closeStream()
			t.Fatalf("open-mode mic stream (token %q) = %d, want 200", tok, resp.StatusCode)
		}
		closeStream()
		authLimiterRouteWaitSubs(t, srv, 0)
	}

	resp, _ := authLimiterRouteDo(t, base+"/api/status", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("open-mode /api/status = %d, want 200", resp.StatusCode)
	}
}
