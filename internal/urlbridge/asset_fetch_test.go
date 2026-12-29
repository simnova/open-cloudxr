package urlbridge

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/assetcache"
)

type recordedCall struct {
	method string
	params map[string]any
}

type fakeSender struct {
	mu     sync.Mutex
	calls  []recordedCall
	failOn string // method name to fail with an error
}

func (f *fakeSender) send(method string, params map[string]any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, recordedCall{method: method, params: params})
	if method == f.failOn {
		return context.DeadlineExceeded
	}
	return nil
}

func (f *fakeSender) snapshot() []recordedCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]recordedCall(nil), f.calls...)
}

func (f *fakeSender) methods() []string {
	out := []string{}
	for _, c := range f.snapshot() {
		out = append(out, c.method)
	}
	return out
}

// glbOrigin serves a fixed GLB with validators + CORS headers, honouring
// If-None-Match with 304.
func glbOrigin(t *testing.T, body []byte, present *bool) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if present != nil && !*present {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Content-Type", "model/gltf-binary")
		w.Header().Set("Access-Control-Allow-Origin", "https://clinic.example")
		if r.Header.Get("If-None-Match") == `"v1"` {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		_, _ = w.Write(body)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func openCacheFor(t *testing.T, origin string) *assetcache.Cache {
	t.Helper()
	c, err := assetcache.Open(t.TempDir(), origin, assetcache.Options{})
	if err != nil {
		t.Fatalf("assetcache.Open: %v", err)
	}
	return c
}

func newBridgeWithCache(t *testing.T, target string, cache *assetcache.Cache) *Bridge {
	t.Helper()
	b, err := New(Config{TargetURL: target, AssetCache: cache})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	// Close also shuts down the loopback asset server when started.
	t.Cleanup(func() { _ = b.Close() })
	return b
}

// fetchLoopback issues one request against the loopback asset server
// and returns body, response headers and status.
func fetchLoopback(t *testing.T, rawURL string, headers map[string]string) ([]byte, http.Header, int) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	// Identity only: net/http would otherwise transparently decompress a
	// replayed Content-Encoding: gzip blob and hide the stored bytes.
	req.Header.Set("Accept-Encoding", "identity")
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", rawURL, err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return body, resp.Header, resp.StatusCode
}

func TestChromeArgsUnchangedByAssetCache(t *testing.T) {
	base := Config{EyeWidth: 1792, EyeHeight: 1792, Visible: false}
	withCache := base
	withCache.AssetCache = openCacheFor(t, "https://example.com")
	a := chromeLaunchArgs(base, 9222, "/tmp/profile")
	b := chromeLaunchArgs(withCache, 9222, "/tmp/profile")
	if !reflect.DeepEqual(a, b) {
		t.Fatalf("chrome args differ with asset cache:\n%v\n%v", a, b)
	}
	joined := strings.Join(a, "\n")
	for _, want := range []string{"--remote-debugging-port=9222", "--user-data-dir=/tmp/profile", "--window-size=3584,1792", "--headless=new"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("chrome args missing %q in %v", want, a)
		}
	}
	if a[len(a)-1] != "about:blank" {
		t.Fatalf("last chrome arg = %q, want about:blank", a[len(a)-1])
	}
}

func TestFetchEnableParams(t *testing.T) {
	params := fetchEnableParams()
	raw, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		Patterns []struct {
			URLPattern   string `json:"urlPattern"`
			RequestStage string `json:"requestStage"`
		} `json:"patterns"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if len(decoded.Patterns) != len(assetURLPatterns) {
		t.Fatalf("patterns = %d, want %d", len(decoded.Patterns), len(assetURLPatterns))
	}
	wantPatterns := map[string]bool{}
	for _, p := range assetURLPatterns {
		wantPatterns[p] = true
	}
	for _, p := range decoded.Patterns {
		if p.RequestStage != "Request" {
			t.Fatalf("pattern %q stage = %q, want Request", p.URLPattern, p.RequestStage)
		}
		if !wantPatterns[p.URLPattern] {
			t.Fatalf("unexpected pattern %q", p.URLPattern)
		}
	}
}

func TestHandlePausedCacheHitFulfills(t *testing.T) {
	body := []byte("glb-body-bytes")
	srv := glbOrigin(t, body, nil)
	cache := openCacheFor(t, srv.URL)
	url := srv.URL + "/generated-humanoids/mpfb-a.glb"
	// The origin serves any path; store the entry under the page URL.
	if _, err := cache.Download(context.Background(), srv.URL+"/seed.glb"); err != nil {
		t.Fatal(err)
	}
	// Re-seed under the exact URL the page will request by downloading it.
	if _, err := cache.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}

	b := newBridgeWithCache(t, srv.URL+"/", cache)
	sender := &fakeSender{}
	b.handlePausedRequest(context.Background(), pausedRequest{
		RequestID: "req-1",
		URL:       url,
		Method:    "GET",
	}, sender.send)

	calls := sender.snapshot()
	if len(calls) != 1 || calls[0].method != "Fetch.fulfillRequest" {
		t.Fatalf("calls = %v, want single Fetch.fulfillRequest", sender.methods())
	}
	p := calls[0].params
	if p["requestId"] != "req-1" || p["responseCode"] != 302 {
		t.Fatalf("fulfill params = %v, want 302 redirect (no CDP body)", p)
	}
	if _, hasBody := p["body"]; hasBody {
		t.Fatalf("302 fulfill must not carry a body over CDP, params = %v", p)
	}
	headers := fulfillHeaders(t, p)
	location := headers["location"]
	if location == "" {
		t.Fatalf("302 fulfill has no Location: %v", headers)
	}
	if wantPrefix := b.AssetLoopbackBaseURL() + "/ocx-asset/"; !strings.HasPrefix(location, wantPrefix) {
		t.Fatalf("Location = %q, want prefix %q", location, wantPrefix)
	}
	// The blob path preserves the original path (extension included)
	// so page-side relative resolution against response.url works;
	// handlePausedRequest's loopback guard keeps the Fetch patterns
	// from re-pausing it.
	if wantSuffix := "/" + b64OriginSegment(srv.URL) + "/generated-humanoids/mpfb-a.glb"; !strings.HasSuffix(location, wantSuffix) {
		t.Fatalf("Location = %q, want suffix %q (original path preserved)", location, wantSuffix)
	}
	if headers["access-control-allow-origin"] != "https://clinic.example" {
		t.Fatalf("302 ACAO = %q, want origin value preserved", headers["access-control-allow-origin"])
	}
	if headers["cache-control"] != "no-store" {
		t.Fatalf("302 Cache-Control = %q, want no-store", headers["cache-control"])
	}
	// The browser follows the redirect to loopback: the blob streams
	// from disk with the origin's headers replayed.
	got, respHeaders, status := fetchLoopback(t, location, map[string]string{"Origin": "https://clinic.example"})
	if status != http.StatusOK || string(got) != string(body) {
		t.Fatalf("loopback GET status=%d body=%q", status, got)
	}
	if respHeaders.Get("Content-Type") != "model/gltf-binary" {
		t.Fatalf("loopback Content-Type = %q", respHeaders.Get("Content-Type"))
	}
	if respHeaders.Get("Cross-Origin-Resource-Policy") != "cross-origin" {
		t.Fatalf("loopback CORP = %q", respHeaders.Get("Cross-Origin-Resource-Policy"))
	}
	if respHeaders.Get("Cache-Control") != "no-store" {
		t.Fatalf("loopback Cache-Control = %q", respHeaders.Get("Cache-Control"))
	}
}

// countingOrigin serves body for every path after an optional delay and
// counts requests, with GLB headers (ETag, Content-Type, ACAO).
func countingOrigin(t *testing.T, body []byte, delay time.Duration, extra func(w http.ResponseWriter)) (*httptest.Server, *int64) {
	t.Helper()
	var count int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt64(&count, 1)
		if delay > 0 {
			time.Sleep(delay)
		}
		if extra != nil {
			extra(w)
		}
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Content-Type", "model/gltf-binary")
		_, _ = w.Write(body)
	}))
	t.Cleanup(srv.Close)
	return srv, &count
}

func fulfillHeaders(t *testing.T, p map[string]any) map[string]string {
	t.Helper()
	headers := map[string]string{}
	for _, h := range p["responseHeaders"].([]any) {
		hm := h.(map[string]any)
		headers[strings.ToLower(hm["name"].(string))] = hm["value"].(string)
	}
	return headers
}

func TestHandlePausedMissDownloadsOnceAndFulfills(t *testing.T) {
	body := []byte("miss body bytes")
	srv, count := countingOrigin(t, body, 0, func(w http.ResponseWriter) {
		w.Header().Set("Access-Control-Allow-Origin", "https://clinic.example")
	})
	cache := openCacheFor(t, srv.URL)
	b := newBridgeWithCache(t, srv.URL+"/", cache)
	url := srv.URL + "/room.glb"

	sender := &fakeSender{}
	b.handlePausedRequest(context.Background(), pausedRequest{
		RequestID: "req-miss", URL: url, Method: "GET",
	}, sender.send)

	calls := sender.snapshot()
	if len(calls) != 1 || calls[0].method != "Fetch.fulfillRequest" {
		t.Fatalf("calls = %v, want single Fetch.fulfillRequest (no continue, no duplicate download)", sender.methods())
	}
	if got := atomic.LoadInt64(count); got != 1 {
		t.Fatalf("origin requests = %d, want exactly 1 (miss downloaded once via cache)", got)
	}
	p := calls[0].params
	if p["requestId"] != "req-miss" || p["responseCode"] != 302 {
		t.Fatalf("fulfill params = %v, want 302 redirect", p)
	}
	if _, hasBody := p["body"]; hasBody {
		t.Fatalf("miss fulfill must not carry a body over CDP, params = %v", p)
	}
	headers := fulfillHeaders(t, p)
	location := headers["location"]
	if location == "" || !strings.HasPrefix(location, b.AssetLoopbackBaseURL()+"/ocx-asset/") {
		t.Fatalf("Location = %q, want loopback asset URL", location)
	}
	if wantSuffix := "/" + b64OriginSegment(srv.URL) + "/room.glb"; !strings.HasSuffix(location, wantSuffix) {
		t.Fatalf("Location = %q, want suffix %q (original path preserved)", location, wantSuffix)
	}
	if headers["access-control-allow-origin"] != "https://clinic.example" {
		t.Fatalf("302 ACAO = %q, want origin value preserved", headers["access-control-allow-origin"])
	}
	if _, ok := headers["content-encoding"]; ok {
		t.Fatalf("302 must not carry Content-Encoding, got %q", headers["content-encoding"])
	}
	// Following the redirect streams the stored bytes from disk.
	got, respHeaders, status := fetchLoopback(t, location, nil)
	if status != http.StatusOK || string(got) != string(body) {
		t.Fatalf("loopback GET status=%d body=%q", status, got)
	}
	if respHeaders.Get("Content-Type") != "model/gltf-binary" {
		t.Fatalf("loopback Content-Type = %q", respHeaders.Get("Content-Type"))
	}
	if _, ok := respHeaders["Content-Encoding"]; ok {
		t.Fatalf("identity body must not carry Content-Encoding, got %q", respHeaders.Get("Content-Encoding"))
	}
	if s := cache.Snapshot(); s.DownloadedNew != 1 || s.BytesDownloaded != int64(len(body)) {
		t.Fatalf("stats = %+v, want DownloadedNew=1 BytesDownloaded=%d", s, len(body))
	}
	if _, got, hit := cache.Get(url); !hit || string(got) != string(body) {
		t.Fatalf("after miss-fulfill cache hit=%v body=%q", hit, got)
	}
}

func TestHandlePausedMissFailureContinues(t *testing.T) {
	cases := []struct {
		name    string
		makeSrv func(t *testing.T) *httptest.Server
	}{
		{"origin 404", func(t *testing.T) *httptest.Server {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				http.NotFound(w, r)
			}))
			t.Cleanup(srv.Close)
			return srv
		}},
		{"no-store response", func(t *testing.T) *httptest.Server {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				_, _ = w.Write([]byte("do not store"))
			}))
			t.Cleanup(srv.Close)
			return srv
		}},
		{"origin unreachable", func(t *testing.T) *httptest.Server {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
			url := srv.URL
			srv.Close() // now refuses connections
			// Re-wrap so t.Cleanup in counting paths is not needed; the
			// caller reads srv.URL only.
			return &httptest.Server{URL: url}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := tc.makeSrv(t)
			cache := openCacheFor(t, srv.URL)
			b := newBridgeWithCache(t, srv.URL+"/", cache)
			sender := &fakeSender{}
			b.handlePausedRequest(context.Background(), pausedRequest{
				RequestID: "req-fail", URL: srv.URL + "/a.glb", Method: "GET",
			}, sender.send)
			if got := sender.methods(); len(got) != 1 || got[0] != "Fetch.continueRequest" {
				t.Fatalf("calls = %v, want [Fetch.continueRequest] (page loading preserved)", got)
			}
			if cache.Len() != 0 {
				t.Fatalf("cache Len = %d, want 0 (nothing stored on failure)", cache.Len())
			}
		})
	}
}

func TestHandlePausedMissSingleflightDedupes(t *testing.T) {
	body := []byte("shared body")
	// Delay ensures both paused requests overlap the one download.
	srv, count := countingOrigin(t, body, 250*time.Millisecond, nil)
	cache := openCacheFor(t, srv.URL)
	b := newBridgeWithCache(t, srv.URL+"/", cache)
	url := srv.URL + "/shared.glb"

	senders := []*fakeSender{{}, {}}
	var wg sync.WaitGroup
	for i := range senders {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			b.handlePausedRequest(context.Background(), pausedRequest{
				RequestID: string(rune('a' + i)), URL: url, Method: "GET",
			}, senders[i].send)
		}(i)
	}
	wg.Wait()

	if got := atomic.LoadInt64(count); got != 1 {
		t.Fatalf("origin requests = %d, want exactly 1 (singleflight)", got)
	}
	locations := make([]string, 0, len(senders))
	for i, s := range senders {
		calls := s.snapshot()
		if len(calls) != 1 || calls[0].method != "Fetch.fulfillRequest" {
			t.Fatalf("request %d: calls = %v, want single fulfill", i, s.methods())
		}
		if want := string(rune('a' + i)); calls[0].params["requestId"] != want {
			t.Fatalf("request %d: requestId = %v, want %q", i, calls[0].params["requestId"], want)
		}
		if calls[0].params["responseCode"] != 302 {
			t.Fatalf("request %d: responseCode = %v, want 302", i, calls[0].params["responseCode"])
		}
		if _, hasBody := calls[0].params["body"]; hasBody {
			t.Fatalf("request %d: 302 fulfill carries a CDP body", i)
		}
		locations = append(locations, fulfillHeaders(t, calls[0].params)["location"])
	}
	if len(locations) == 2 && locations[0] != locations[1] {
		t.Fatalf("concurrent requests got different loopback locations %v, want one shared blob URL", locations)
	}
	if got, _, status := fetchLoopback(t, locations[0], nil); status != http.StatusOK || string(got) != string(body) {
		t.Fatalf("loopback GET status=%d body=%q, want shared body", status, got)
	}
	if cache.Len() != 1 {
		t.Fatalf("cache Len = %d, want 1", cache.Len())
	}
}

func TestHandlePausedMissFulfillFailureFallsBackToContinue(t *testing.T) {
	body := []byte("fulfill fails on miss")
	srv, _ := countingOrigin(t, body, 0, nil)
	cache := openCacheFor(t, srv.URL)
	b := newBridgeWithCache(t, srv.URL+"/", cache)
	url := srv.URL + "/a.glb"

	sender := &fakeSender{failOn: "Fetch.fulfillRequest"}
	b.handlePausedRequest(context.Background(), pausedRequest{
		RequestID: "req-miss-fail", URL: url, Method: "GET",
	}, sender.send)
	want := []string{"Fetch.fulfillRequest", "Fetch.continueRequest"}
	if got := sender.methods(); !reflect.DeepEqual(got, want) {
		t.Fatalf("calls=%v want %v", got, want)
	}
	// The download itself succeeded and was stored before the fulfill failed.
	if _, got, hit := cache.Get(url); !hit || string(got) != string(body) {
		t.Fatalf("cache after failed fulfill hit=%v body=%q", hit, got)
	}
}

func TestHandlePausedDecisionsContinue(t *testing.T) {
	body := []byte("decision body")
	present := true
	srv := glbOrigin(t, body, &present)
	cache := openCacheFor(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := cache.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	b := newBridgeWithCache(t, srv.URL+"/", cache)

	cases := []struct {
		name string
		req  pausedRequest
	}{
		{"non-GET", pausedRequest{RequestID: "1", URL: url, Method: "POST"}},
		{"range", pausedRequest{RequestID: "2", URL: url, Method: "GET", Headers: map[string]string{"Range": "bytes=0-99"}}},
		{"authorization", pausedRequest{RequestID: "3", URL: url, Method: "GET", Headers: map[string]string{"authorization": "Bearer x"}}},
		{"learner bundle", pausedRequest{RequestID: "4", URL: srv.URL + "/xr-assets/generated/ed/learner-runtime-bundle.v1.json", Method: "GET"}},
		{"api path", pausedRequest{RequestID: "5", URL: srv.URL + "/api/turn.wav", Method: "GET"}},
		{"html", pausedRequest{RequestID: "6", URL: srv.URL + "/index.html", Method: "GET"}},
	}
	for _, tc := range cases {
		sender := &fakeSender{}
		b.handlePausedRequest(context.Background(), tc.req, sender.send)
		if got := sender.methods(); len(got) != 1 || got[0] != "Fetch.continueRequest" {
			t.Fatalf("%s: calls=%v want [Fetch.continueRequest]", tc.name, got)
		}
		if sender.snapshot()[0].params["requestId"] != tc.req.RequestID {
			t.Fatalf("%s: continueRequest wrong requestId %v", tc.name, sender.snapshot()[0].params)
		}
	}

	// Origin disappears (404 on revalidation): must fall back to network,
	// preserving the page's own 404 fallback behaviour.
	present = false
	sender := &fakeSender{}
	b.handlePausedRequest(context.Background(), pausedRequest{RequestID: "7", URL: url, Method: "GET"}, sender.send)
	if got := sender.methods(); len(got) != 1 || got[0] != "Fetch.continueRequest" {
		t.Fatalf("origin 404: calls=%v want [Fetch.continueRequest]", got)
	}
}

func TestHandlePausedFulfillFailureFallsBackToContinue(t *testing.T) {
	body := []byte("fulfill fails")
	srv := glbOrigin(t, body, nil)
	cache := openCacheFor(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := cache.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	b := newBridgeWithCache(t, srv.URL+"/", cache)

	sender := &fakeSender{failOn: "Fetch.fulfillRequest"}
	b.handlePausedRequest(context.Background(), pausedRequest{RequestID: "9", URL: url, Method: "GET"}, sender.send)
	want := []string{"Fetch.fulfillRequest", "Fetch.continueRequest"}
	if got := sender.methods(); !reflect.DeepEqual(got, want) {
		t.Fatalf("calls=%v want %v", got, want)
	}
}

func TestHandlePausedNoCacheContinues(t *testing.T) {
	b := newBridgeWithCache(t, "https://example.com/", nil)
	sender := &fakeSender{}
	b.handlePausedRequest(context.Background(), pausedRequest{
		RequestID: "x", URL: "https://example.com/a.glb", Method: "GET",
	}, sender.send)
	if got := sender.methods(); len(got) != 1 || got[0] != "Fetch.continueRequest" {
		t.Fatalf("calls=%v want [Fetch.continueRequest]", got)
	}
}

func TestBuildRedirectFulfillParamsEchoesOrigin(t *testing.T) {
	// A request Origin is echoed exactly (never "*") and accompanied by
	// ACAC, so a credentialed cross-origin fetch still works after the
	// redirect to loopback. The 302 carries no body, Content-Type or
	// Content-Encoding — those live on the loopback response.
	entry := assetcache.Entry{
		URL:             "http://127.0.0.1:5173/a.glb",
		ContentType:     "model/gltf-binary",
		ContentEncoding: "gzip",
	}
	pr := pausedRequest{
		RequestID: "r",
		Headers:   map[string]string{"Origin": "https://clinic.example", "Cookie": "session=abc"},
	}
	p := buildRedirectFulfillParams(pr, entry, "http://127.0.0.1:43122/ocx-asset/tok/sha")
	if p["requestId"] != "r" || p["responseCode"] != 302 {
		t.Fatalf("redirect params = %v, want requestId r / 302", p)
	}
	if _, hasBody := p["body"]; hasBody {
		t.Fatalf("redirect params carry a CDP body: %v", p)
	}
	headers := fulfillHeaders(t, p)
	if headers["location"] != "http://127.0.0.1:43122/ocx-asset/tok/sha" {
		t.Fatalf("Location = %q", headers["location"])
	}
	if headers["access-control-allow-origin"] != "https://clinic.example" {
		t.Fatalf("ACAO = %q, want echoed Origin", headers["access-control-allow-origin"])
	}
	if headers["access-control-allow-credentials"] != "true" {
		t.Fatalf("ACAC = %q, want true alongside echoed origin", headers["access-control-allow-credentials"])
	}
	if headers["vary"] != "Origin" {
		t.Fatalf("Vary = %q, want Origin", headers["vary"])
	}
	if headers["cache-control"] != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", headers["cache-control"])
	}
	if _, ok := headers["content-encoding"]; ok {
		t.Fatalf("302 must not carry Content-Encoding (loopback response does), got %q", headers["content-encoding"])
	}
	if _, ok := headers["content-type"]; ok {
		t.Fatalf("302 must not carry Content-Type, got %q", headers["content-type"])
	}
}

func TestBuildRedirectFulfillParamsOriginFallbacks(t *testing.T) {
	cases := []struct {
		name      string
		headers   map[string]string
		entryHdrs map[string]string
		wantACAO  string
		wantACAC  string // "" means header absent
	}{
		{
			name:      "stored ACAO preserved without request origin",
			entryHdrs: map[string]string{"Access-Control-Allow-Origin": "https://clinic.example"},
			wantACAO:  "https://clinic.example",
		},
		{
			name:      "stored credentials replayed with stored ACAO",
			entryHdrs: map[string]string{"Access-Control-Allow-Origin": "https://clinic.example", "Access-Control-Allow-Credentials": "true"},
			wantACAO:  "https://clinic.example",
			wantACAC:  "true",
		},
		{
			name:      "star never combined with credentials",
			entryHdrs: map[string]string{"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Credentials": "true"},
			wantACAO:  "*",
		},
		{
			name:     "no origin anywhere defaults to star",
			wantACAO: "*",
		},
		{
			name:     "opaque null origin is not echoed",
			headers:  map[string]string{"Origin": "null"},
			wantACAO: "*",
		},
		{
			name:     "referer origin used when Origin absent",
			headers:  map[string]string{"Referer": "https://page.example/app/index.html"},
			wantACAO: "https://page.example",
			wantACAC: "true",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			entry := assetcache.Entry{URL: "https://cdn.example/a.glb", Headers: tc.entryHdrs}
			pr := pausedRequest{RequestID: "r", Headers: tc.headers}
			p := buildRedirectFulfillParams(pr, entry, "http://127.0.0.1:43122/ocx-asset/tok/sha")
			headers := fulfillHeaders(t, p)
			if headers["access-control-allow-origin"] != tc.wantACAO {
				t.Fatalf("ACAO = %q, want %q", headers["access-control-allow-origin"], tc.wantACAO)
			}
			if got := headers["access-control-allow-credentials"]; got != tc.wantACAC {
				t.Fatalf("ACAC = %q, want %q", got, tc.wantACAC)
			}
			if tc.wantACAO == "*" && headers["access-control-allow-credentials"] == "true" {
				t.Fatal("ACAO * combined with ACAC true is invalid CORS")
			}
		})
	}
}

func TestRevalidateTimeoutIsFiveSeconds(t *testing.T) {
	// A hung origin must not stall a paused asset request for minutes:
	// revalidation is bounded at 5s, after which the verified cached
	// copy is served.
	if revalidateTimeout != 5*time.Second {
		t.Fatalf("revalidateTimeout = %v, want 5s", revalidateTimeout)
	}
	if missDownloadTimeout <= 0 {
		t.Fatalf("missDownloadTimeout = %v, want a positive bound (never pause forever)", missDownloadTimeout)
	}
}

func TestNetworkTrackingTransitions(t *testing.T) {
	b := newBridgeWithCache(t, "https://example.com/", nil)

	willSend := func(id, rawURL string) {
		b.onNetworkWillBeSent(json.RawMessage(`{"requestId":"` + id + `","request":{"url":"` + rawURL + `","method":"GET"}}`))
	}
	finish := func(id string) {
		b.onNetworkFinished(json.RawMessage(`{"requestId":"` + id + `"}`))
	}

	willSend("r1", "http://127.0.0.1:5173/generated-humanoids/a.glb")
	willSend("r1", "http://127.0.0.1:5173/generated-humanoids/a.glb") // redirect re-fire: no double count
	willSend("ws1", "ws://127.0.0.1:8080/api/url-bridge")             // shim socket: ignored
	willSend("d1", "data:image/png;base64,AAAA")                      // ignored

	if p, tot, _ := b.NetworkSnapshot(); p != 1 || tot != 1 {
		t.Fatalf("pending=%d total=%d, want 1/1", p, tot)
	}
	finish("ws1") // unknown id: no-op
	if p, _, _ := b.NetworkSnapshot(); p != 1 {
		t.Fatalf("pending after unknown finish = %d, want 1", p)
	}
	finish("r1")
	if p, tot, last := b.NetworkSnapshot(); p != 0 || tot != 1 || last.IsZero() {
		t.Fatalf("after finish pending=%d total=%d lastZero=%v, want 0/1/false", p, tot, last.IsZero())
	}
}

func TestDispatchGating(t *testing.T) {
	paused := []byte(`{"method":"Fetch.requestPaused","params":{"requestId":"q","request":{"url":"https://example.com/a.glb","method":"GET","headers":{}}}}`)
	willSend := []byte(`{"method":"Network.requestWillBeSent","params":{"requestId":"n1","request":{"url":"https://example.com/a.glb","method":"GET"}}}`)

	// Cache disabled: dispatch is a no-op for asset purposes.
	bNoCache := newBridgeWithCache(t, "https://example.com/", nil)
	bNoCache.dispatchCDPMessage(nil, paused)
	bNoCache.dispatchCDPMessage(nil, willSend)
	if pending, _, _ := bNoCache.NetworkSnapshot(); pending != 0 {
		t.Fatal("tracking active with cache disabled")
	}

	// Cache enabled but Fetch not yet enabled: still gated (Start enables
	// Fetch before navigation, so armed state precedes any event).
	bCache := newBridgeWithCache(t, "https://example.com/", openCacheFor(t, "https://example.com"))
	bCache.dispatchCDPMessage(nil, willSend)
	if pending, _, _ := bCache.NetworkSnapshot(); pending != 0 {
		t.Fatal("tracking active before fetchEnabled")
	}
	bCache.fetchEnabled.Store(true)
	bCache.dispatchCDPMessage(nil, willSend)
	if pending, _, _ := bCache.NetworkSnapshot(); pending != 1 {
		t.Fatalf("pending=%d after armed dispatch, want 1", pending)
	}
	// Command responses (no method) are discarded harmlessly.
	bCache.dispatchCDPMessage(nil, []byte(`{"id":3,"result":{}}`))
	if pending, _, _ := bCache.NetworkSnapshot(); pending != 1 {
		t.Fatal("response message disturbed tracking")
	}
}

// TestWriteLargeTextMessageBeyondReadCap proves the CDP write path handles
// messages larger than wsMaxPayload (16 MiB): writeFrame has no cap, uses
// the 64-bit length form, and concurrent writes are frame-atomic (mutex).
// The peer reads raw frames (ReadMessage's incoming cap is intentionally
// not exercised here — CDP responses/events arriving at the bridge are
// small; the large direction is bridge -> Chromium).
func TestWriteLargeTextMessageBeyondReadCap(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()

	type side struct {
		conn   net.Conn
		client *WSConn
	}
	accepted := make(chan side, 1)
	go func() {
		c, acceptErr := ln.Accept()
		if acceptErr != nil {
			return
		}
		accepted <- side{conn: c, client: &WSConn{conn: c, br: bufio.NewReader(c), isClient: false}}
	}()

	rawConn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rawConn.Close() }()
	cli := &WSConn{conn: rawConn, br: bufio.NewReader(rawConn), isClient: true}
	srvSide := <-accepted
	defer func() { _ = srvSide.conn.Close() }()

	// readRawFrame reads one client frame and returns its unmasked payload.
	readRawFrame := func() []byte {
		var hdr [2]byte
		if _, err := io.ReadFull(srvSide.client.br, hdr[:]); err != nil {
			t.Fatalf("read hdr: %v", err)
		}
		n := uint64(hdr[1] & 0x7F)
		switch n {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(srvSide.client.br, ext[:]); err != nil {
				t.Fatal(err)
			}
			n = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(srvSide.client.br, ext[:]); err != nil {
				t.Fatal(err)
			}
			n = binary.BigEndian.Uint64(ext[:])
		}
		if hdr[1]&0x80 == 0 {
			t.Fatal("client frame not masked")
		}
		var mask [4]byte
		if _, err := io.ReadFull(srvSide.client.br, mask[:]); err != nil {
			t.Fatal(err)
		}
		payload := make([]byte, n)
		if _, err := io.ReadFull(srvSide.client.br, payload); err != nil {
			t.Fatal(err)
		}
		for i := range payload {
			payload[i] ^= mask[i&3]
		}
		return payload
	}

	// One > 16 MiB payload (exercises 64-bit length framing on write).
	big := make([]byte, (17<<20)+777)
	for i := range big {
		big[i] = byte(i * 31)
	}
	writeErr := make(chan error, 1)
	go func() { writeErr <- cli.WriteText(big) }()
	got := readRawFrame()
	if err := <-writeErr; err != nil {
		t.Fatalf("WriteText >16MiB: %v", err)
	}
	if len(got) != len(big) {
		t.Fatalf("payload len = %d, want %d", len(got), len(big))
	}
	wantSum, gotSum := sha256.Sum256(big), sha256.Sum256(got)
	if wantSum != gotSum {
		t.Fatalf("payload sha mismatch: %s != %s", hex.EncodeToString(wantSum[:]), hex.EncodeToString(gotSum[:]))
	}

	// Concurrent writes from many goroutines stay frame-atomic.
	const writers = 8
	var wg sync.WaitGroup
	for w := 0; w < writers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			payload := []byte(strings.Repeat(string(rune('a'+w)), 100_000+w))
			if err := cli.WriteText(payload); err != nil {
				t.Errorf("concurrent WriteText: %v", err)
			}
		}(w)
	}
	seen := map[byte]bool{}
	for w := 0; w < writers; w++ {
		frame := readRawFrame()
		if len(frame) == 0 {
			t.Fatal("empty frame")
		}
		c := frame[0]
		for _, bts := range frame {
			if bts != c {
				t.Fatalf("frame for %q contains mixed bytes (interleaved write?)", c)
			}
		}
		seen[c] = true
	}
	wg.Wait()
	if len(seen) != writers {
		t.Fatalf("decoded %d distinct frames, want %d", len(seen), writers)
	}
}
