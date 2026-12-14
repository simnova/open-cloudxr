// phase14_auth_unlock_test.go -- Phase 14: zero-URL-leak cookie auth and
// single-use 8-character headset pairing codes.
package transport

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"
)

const (
	phase14SessionToken = "phase14-session-token-abcdef"
	phase14MetricsToken = "phase14-metrics-token-fedcba"
)

// phase14Do performs one request with optional token, cookie, and Origin.
func phase14Do(t *testing.T, client *http.Client, method, rawURL, token, cookie, origin, body string) (*http.Response, string) {
	t.Helper()
	var rdr io.Reader
	if body != "" {
		rdr = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, rawURL, rdr)
	if err != nil {
		t.Fatalf("NewRequest %s %s: %v", method, rawURL, err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("X-OpenCloudXR-Token", token)
	}
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, rawURL, err)
	}
	b, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp, string(b)
}

// phase14SessionCookie extracts the ocx_session Set-Cookie from a response.
func phase14SessionCookie(t *testing.T, resp *http.Response) *http.Cookie {
	t.Helper()
	for _, c := range resp.Cookies() {
		if c.Name == sessionCookieName {
			return c
		}
	}
	t.Fatalf("response has no %s cookie (Set-Cookie=%q)", sessionCookieName, resp.Header.Get("Set-Cookie"))
	return nil
}

func phase14CookieHeader(c *http.Cookie) string { return c.Name + "=" + c.Value }

func phase14Unlock(t *testing.T, client *http.Client, base, token string) *http.Cookie {
	t.Helper()
	resp, body := phase14Do(t, client, http.MethodPost, base+"/api/auth/unlock", "", "", "", `{"token":"`+token+`"}`)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/auth/unlock = %d (%s), want 200", resp.StatusCode, body)
	}
	return phase14SessionCookie(t, resp)
}

func TestPhase14_AuthStatus(t *testing.T) {
	t.Run("open dev mode", func(t *testing.T) {
		srv := startPhase6Server(t, ServerConfig{})
		resp, body := phase14Do(t, http.DefaultClient, http.MethodGet, "http://"+srv.HTTPAddr()+"/api/auth/status", "", "", "", "")
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("/api/auth/status = %d, want 200", resp.StatusCode)
		}
		var st struct {
			AuthRequired bool `json:"authRequired"`
			OK           bool `json:"ok"`
		}
		if err := json.Unmarshal([]byte(body), &st); err != nil {
			t.Fatalf("decode %q: %v", body, err)
		}
		if st.AuthRequired || !st.OK {
			t.Fatalf("open mode status = %+v, want authRequired=false ok=true", st)
		}
	})

	t.Run("token mode", func(t *testing.T) {
		srv := startPhase6Server(t, ServerConfig{Token: phase14SessionToken})
		base := "http://" + srv.HTTPAddr()
		decode := func(body string) (bool, bool) {
			t.Helper()
			var st struct {
				AuthRequired bool `json:"authRequired"`
				OK           bool `json:"ok"`
			}
			if err := json.Unmarshal([]byte(body), &st); err != nil {
				t.Fatalf("decode %q: %v", body, err)
			}
			return st.AuthRequired, st.OK
		}

		resp, body := phase14Do(t, http.DefaultClient, http.MethodGet, base+"/api/auth/status", "", "", "", "")
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("/api/auth/status = %d, want 200", resp.StatusCode)
		}
		if req, ok := decode(body); !req || ok {
			t.Fatalf("anonymous status = authRequired=%v ok=%v, want true/false", req, ok)
		}

		_, body = phase14Do(t, http.DefaultClient, http.MethodGet, base+"/api/auth/status", phase14SessionToken, "", "", "")
		if req, ok := decode(body); !req || !ok {
			t.Fatalf("token status = authRequired=%v ok=%v, want true/true", req, ok)
		}

		c := phase14Unlock(t, http.DefaultClient, base, phase14SessionToken)
		_, body = phase14Do(t, http.DefaultClient, http.MethodGet, base+"/api/auth/status", "", phase14CookieHeader(c), "", "")
		if req, ok := decode(body); !req || !ok {
			t.Fatalf("cookie status = authRequired=%v ok=%v, want true/true", req, ok)
		}
	})
}

func TestPhase14_UnlockCookieFlags(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: phase14SessionToken})
	base := "http://" + srv.HTTPAddr()

	// Wrong token: 401 and no session cookie.
	resp, _ := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/unlock", "", "", "", `{"token":"wrong"}`)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bad unlock = %d, want 401", resp.StatusCode)
	}
	if len(resp.Cookies()) != 0 {
		t.Fatalf("bad unlock set cookies: %v", resp.Cookies())
	}

	// Foreign Origin is rejected before the token check.
	resp, _ = phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/unlock", "", "", "https://evil.example", `{"token":"`+phase14SessionToken+`"}`)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("foreign-origin unlock = %d, want 403", resp.StatusCode)
	}

	// Correct token: hardened host-only cookie.
	resp, body := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/unlock", "", "", "", `{"token":"`+phase14SessionToken+`"}`)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("unlock = %d (%s), want 200", resp.StatusCode, body)
	}
	c := phase14SessionCookie(t, resp)
	if c.Path != "/" {
		t.Fatalf("cookie Path = %q, want /", c.Path)
	}
	if c.MaxAge != 28800 {
		t.Fatalf("cookie MaxAge = %d, want 28800", c.MaxAge)
	}
	if !c.HttpOnly {
		t.Fatal("cookie must be HttpOnly")
	}
	if c.SameSite != http.SameSiteStrictMode {
		t.Fatalf("cookie SameSite = %v, want Strict", c.SameSite)
	}
	if c.Secure {
		t.Fatal("cookie must not be Secure over plain HTTP")
	}
	if c.Domain != "" {
		t.Fatalf("cookie Domain = %q, want host-only (empty)", c.Domain)
	}
	raw := resp.Header.Get("Set-Cookie")
	if strings.Contains(strings.ToLower(raw), "domain=") || strings.Contains(raw, "Secure") {
		t.Fatalf("Set-Cookie = %q, want no Domain and no Secure over HTTP", raw)
	}
	if len(c.Value) != 64 {
		t.Fatalf("session id length = %d, want 64 hex chars", len(c.Value))
	}

	// The cookie alone authorizes a gated route.
	resp, _ = phase14Do(t, http.DefaultClient, http.MethodGet, base+"/api/status", "", phase14CookieHeader(c), "", "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/status with cookie = %d, want 200", resp.StatusCode)
	}
}

func TestPhase14_UnlockCookieSecureOnTLS(t *testing.T) {
	certPath, keyPath := writeTempPEMCertKey(t)
	srv := startPhase6Server(t, ServerConfig{
		Token:    phase14SessionToken,
		CertFile: certPath,
		KeyFile:  keyPath,
	})
	client := &http.Client{Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // hermetic loopback test cert
	}}
	resp, body := phase14Do(t, client, http.MethodPost, "https://"+srv.HTTPAddr()+"/api/auth/unlock", "", "", "", `{"token":"`+phase14SessionToken+`"}`)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("HTTPS unlock = %d (%s), want 200", resp.StatusCode, body)
	}
	c := phase14SessionCookie(t, resp)
	if !c.Secure {
		t.Fatal("cookie must be Secure when the request arrived over TLS")
	}
	if !strings.Contains(resp.Header.Get("Set-Cookie"), "Secure") {
		t.Fatalf("Set-Cookie = %q, want Secure", resp.Header.Get("Set-Cookie"))
	}
}

func TestPhase14_PairMint(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{
		Token:        phase14SessionToken,
		MetricsToken: phase14MetricsToken,
	})
	base := "http://" + srv.HTTPAddr()
	codeRE := regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$`)

	// Anonymous -> 401.
	resp, _ := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/pair/mint", "", "", "", "{}")
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("anonymous mint = %d, want 401", resp.StatusCode)
	}
	// The read-only metrics token must never mint codes.
	resp, _ = phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/pair/mint", phase14MetricsToken, "", "", "{}")
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("metrics-token mint = %d, want 401", resp.StatusCode)
	}
	// Session token -> a real 8-character code with a 120 s TTL.
	resp, body := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/pair/mint", phase14SessionToken, "", "", "{}")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("session-token mint = %d (%s), want 200", resp.StatusCode, body)
	}
	var mint struct {
		Code   string `json:"code"`
		TTLSec int    `json:"ttlSec"`
	}
	if err := json.Unmarshal([]byte(body), &mint); err != nil {
		t.Fatalf("decode mint %q: %v", body, err)
	}
	if !codeRE.MatchString(mint.Code) {
		t.Fatalf("minted code = %q, want XXXX-XXXX Crockford base32", mint.Code)
	}
	if mint.TTLSec != 120 {
		t.Fatalf("ttlSec = %d, want 120", mint.TTLSec)
	}
	// A browser session cookie mints too.
	c := phase14Unlock(t, http.DefaultClient, base, phase14SessionToken)
	resp, _ = phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/pair/mint", "", phase14CookieHeader(c), "", "{}")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("cookie mint = %d, want 200", resp.StatusCode)
	}
}

func TestPhase14_PairConsumesSingleUseCode(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: phase14SessionToken})
	base := "http://" + srv.HTTPAddr()

	_, body := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/pair/mint", phase14SessionToken, "", "", "{}")
	var mint struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal([]byte(body), &mint); err != nil {
		t.Fatalf("decode mint %q: %v", body, err)
	}

	// Pairing needs no prior credential -- the code IS the credential.
	resp, pairBody := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/pair", "", "", "", `{"code":"`+mint.Code+`"}`)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("pair = %d (%s), want 200", resp.StatusCode, pairBody)
	}
	c := phase14SessionCookie(t, resp)
	if c.MaxAge != 28800 || !c.HttpOnly || c.SameSite != http.SameSiteStrictMode {
		t.Fatalf("pair cookie = %+v, want hardened 8 h HttpOnly Strict", c)
	}

	// The fresh cookie authorizes a gated route.
	resp, _ = phase14Do(t, http.DefaultClient, http.MethodGet, base+"/api/status", "", phase14CookieHeader(c), "", "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/status with pair cookie = %d, want 200", resp.StatusCode)
	}

	// Replay of the same code is rejected.
	resp, _ = phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/pair", "", "", "", `{"code":"`+mint.Code+`"}`)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed code = %d, want 401", resp.StatusCode)
	}
}

func TestPhase14_PairRejectsExpiredCode(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: phase14SessionToken})
	base := "http://" + srv.HTTPAddr()

	srv.pairCodes.mu.Lock()
	srv.pairCodes.codes[normalizePairingCode("AAAA-BBBB")] = time.Now().Add(-time.Second)
	srv.pairCodes.mu.Unlock()

	resp, _ := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/pair", "", "", "", `{"code":"AAAA-BBBB"}`)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expired code = %d, want 401", resp.StatusCode)
	}
}

func TestPhase14_PairRateLimit(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: phase14SessionToken})
	base := "http://" + srv.HTTPAddr()

	for i := 0; i < pairFailLimit; i++ {
		resp, _ := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/pair", "", "", "", `{"code":"0000-0000"}`)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("attempt %d = %d, want 401", i+1, resp.StatusCode)
		}
	}
	resp, _ := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/pair", "", "", "", `{"code":"0000-0000"}`)
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("post-limit attempt = %d, want 429", resp.StatusCode)
	}
	if got := resp.Header.Get("Retry-After"); got != "60" {
		t.Fatalf("Retry-After = %q, want 60", got)
	}
}

// TestPhase14_CookieOnlyWebTransportAndLogout proves a real /q72b handshake
// succeeds with ONLY the ocx_session cookie, a bogus cookie is rejected with
// 401 before Upgrade, and logout invalidates the cookie for both /api/status
// and /q72b.
func TestPhase14_CookieOnlyWebTransportAndLogout(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{
		Token:        phase14SessionToken,
		DisableTrace: true,
	})
	base := "http://" + srv.HTTPAddr()
	c := phase14Unlock(t, http.DefaultClient, base, phase14SessionToken)
	cookie := phase14CookieHeader(c)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	tr := &webtransport.Transport{
		TLSClientConfig: &tls.Config{
			InsecureSkipVerify: true, //nolint:gosec // hermetic loopback test cert
			NextProtos:         []string{"h3"},
		},
	}
	defer func() { _ = tr.Close() }()
	wtURL := "https://" + srv.WTAddr() + "/q72b"

	hdr := http.Header{}
	hdr.Set("Cookie", cookie)
	_, sess, err := tr.Dial(ctx, wtURL, hdr)
	if err != nil {
		t.Fatalf("cookie-only WebTransport Dial: %v", err)
	}
	defer func() { _ = sess.CloseWithError(0, "done") }()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !srv.Connected() {
		time.Sleep(5 * time.Millisecond)
	}
	if !srv.Connected() {
		t.Fatal("cookie-only handshake never registered a session")
	}

	// A bogus cookie is rejected with 401 before Upgrade.
	badHdr := http.Header{}
	badHdr.Set("Cookie", sessionCookieName+"=deadbeef")
	badResp, badSess, err := tr.Dial(ctx, wtURL, badHdr)
	if err == nil {
		_ = badSess.CloseWithError(0, "unexpected")
		t.Fatal("bogus cookie handshake succeeded")
	}
	if badResp == nil || badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bogus cookie response = %v, want 401", badResp)
	}

	// Logout deletes the session and expires the cookie.
	resp, body := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/logout", "", cookie, "", "{}")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("logout = %d (%s), want 200", resp.StatusCode, body)
	}
	raw := resp.Header.Get("Set-Cookie")
	if !strings.Contains(raw, sessionCookieName+"=;") || !strings.Contains(raw, "Max-Age=0") {
		t.Fatalf("logout Set-Cookie = %q, want an expired empty cookie", raw)
	}

	// The old cookie is dead for HTTP and for the WebTransport upgrade.
	resp, _ = phase14Do(t, http.DefaultClient, http.MethodGet, base+"/api/status", "", cookie, "", "")
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("/api/status after logout = %d, want 401", resp.StatusCode)
	}
	afterResp, afterSess, err := tr.Dial(ctx, wtURL, hdr)
	if err == nil {
		_ = afterSess.CloseWithError(0, "unexpected")
		t.Fatal("WebTransport handshake with a logged-out cookie succeeded")
	}
	if afterResp == nil || afterResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("logged-out cookie response = %v, want 401", afterResp)
	}
}
