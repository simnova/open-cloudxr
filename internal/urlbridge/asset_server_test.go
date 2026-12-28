package urlbridge

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/assetcache"
)

// b64OriginSegment renders an origin the way blob URLs carry it:
// base64url without padding. Tests compute it independently of the
// production encoder so the URL-form assertions pin the wire format.
func b64OriginSegment(origin string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(origin))
}

// loopbackAssetURLFor builds a path-preserving blob URL by hand (as a
// browser resolution against a minted blob URL would produce one).
func loopbackAssetURLFor(srv *assetLoopbackServer, origin, origPath string) string {
	return srv.BaseURL() + "/ocx-asset/" + srv.token + "/" + b64OriginSegment(origin) + origPath
}

// seedCachedEntry downloads url into cache (via the origin test server)
// and returns its verified entry.
func seedCachedEntry(t *testing.T, cache *assetcache.Cache, url string) assetcache.Entry {
	t.Helper()
	if _, err := cache.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, hit := cache.GetEntry(url)
	if !hit {
		t.Fatalf("GetEntry(%s) after Download: miss", url)
	}
	return entry
}

func startTestAssetServer(t *testing.T, b *Bridge) *assetLoopbackServer {
	t.Helper()
	srv := b.loopbackAssetServer()
	if srv == nil {
		t.Fatal("loopback asset server did not start")
	}
	return srv
}

func TestLoopbackServerServesBlobHeadersHead(t *testing.T) {
	body := []byte("glb-body-bytes-for-loopback")
	srvOrigin := glbOrigin(t, body, nil)
	cache := openCacheFor(t, srvOrigin.URL)
	url := srvOrigin.URL + "/a.glb"
	entry := seedCachedEntry(t, cache, url)

	b := newBridgeWithCache(t, srvOrigin.URL+"/", cache)
	srv := startTestAssetServer(t, b)

	location, ok := srv.URLForEntry(entry)
	if !ok {
		t.Fatal("URLForEntry refused a verified entry")
	}
	// Path-preserving form: token, base64url origin, original path.
	// The .glb extension is deliberately kept (loaders resolve
	// relatives against response.url; handlePausedRequest's loopback
	// guard keeps the re-matched Fetch pattern from re-pausing it).
	wantLocation := srv.BaseURL() + "/ocx-asset/" + srv.token + "/" + b64OriginSegment(srvOrigin.URL) + "/a.glb"
	if location != wantLocation {
		t.Fatalf("Location = %q, want %q", location, wantLocation)
	}
	if strings.Contains(location, entry.SHA256) {
		t.Fatalf("loopback path is sha-addressed again (relative resolution would break): %q", location)
	}

	// GET with an Origin: echoed ACAO + credentials, replayed headers.
	got, headers, status := fetchLoopback(t, location, map[string]string{"Origin": "https://clinic.example"})
	if status != http.StatusOK {
		t.Fatalf("GET status = %d, want 200", status)
	}
	if string(got) != string(body) {
		t.Fatalf("GET body = %q, want %q", got, body)
	}
	if headers.Get("Content-Type") != "model/gltf-binary" {
		t.Fatalf("Content-Type = %q", headers.Get("Content-Type"))
	}
	if headers.Get("Access-Control-Allow-Origin") != "https://clinic.example" {
		t.Fatalf("ACAO = %q, want echoed Origin", headers.Get("Access-Control-Allow-Origin"))
	}
	if headers.Get("Access-Control-Allow-Credentials") != "true" {
		t.Fatalf("ACAC = %q, want true with echoed specific origin", headers.Get("Access-Control-Allow-Credentials"))
	}
	if headers.Get("Cross-Origin-Resource-Policy") != "cross-origin" {
		t.Fatalf("CORP = %q, want cross-origin", headers.Get("Cross-Origin-Resource-Policy"))
	}
	if headers.Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", headers.Get("Cache-Control"))
	}
	if headers.Get("ETag") != `"v1"` {
		t.Fatalf("ETag = %q, want replayed origin ETag", headers.Get("ETag"))
	}
	if _, ok := headers["Content-Encoding"]; ok {
		t.Fatalf("identity blob carried Content-Encoding %q", headers.Get("Content-Encoding"))
	}
	if got := headers.Get("Content-Length"); got != fmt.Sprint(len(body)) {
		t.Fatalf("Content-Length = %q, want %d", got, len(body))
	}

	// GET without an Origin: the origin's recorded ACAO is replayed.
	_, headers, _ = fetchLoopback(t, location, nil)
	if headers.Get("Access-Control-Allow-Origin") != "https://clinic.example" {
		t.Fatalf("no-Origin ACAO = %q, want stored origin value", headers.Get("Access-Control-Allow-Origin"))
	}

	// HEAD: headers only.
	req, err := http.NewRequest(http.MethodHead, location, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	headBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || len(headBody) != 0 {
		t.Fatalf("HEAD status=%d bodyLen=%d, want 200/0", resp.StatusCode, len(headBody))
	}
	if resp.Header.Get("Content-Length") != fmt.Sprint(len(body)) {
		t.Fatalf("HEAD Content-Length = %q, want %d", resp.Header.Get("Content-Length"), len(body))
	}
}

func TestLoopbackServerRange(t *testing.T) {
	body := []byte("0123456789abcdef")
	srvOrigin := glbOrigin(t, body, nil)
	cache := openCacheFor(t, srvOrigin.URL)
	entry := seedCachedEntry(t, cache, srvOrigin.URL+"/a.glb")

	b := newBridgeWithCache(t, srvOrigin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	location, ok := srv.URLForEntry(entry)
	if !ok {
		t.Fatal("URLForEntry refused")
	}

	req, err := http.NewRequest(http.MethodGet, location, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Range", "bytes=2-5")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("Range status = %d, want 206", resp.StatusCode)
	}
	if string(got) != "2345" {
		t.Fatalf("Range body = %q, want %q", got, "2345")
	}
	if want := fmt.Sprintf("bytes 2-5/%d", len(body)); resp.Header.Get("Content-Range") != want {
		t.Fatalf("Content-Range = %q, want %q", resp.Header.Get("Content-Range"), want)
	}
	if resp.Header.Get("Accept-Ranges") != "bytes" {
		t.Fatalf("Accept-Ranges = %q, want bytes", resp.Header.Get("Accept-Ranges"))
	}
}

// The live bug: a loader does new URL(response.url) on the manifest
// fetch, then resolves "tiers/approach.glb" against it. The blob URL
// must preserve the manifest's directory layout (and query), so the
// resolution lands on the tier's blob URL — and when that tier was
// never prefetched, the loopback server downloads it once through the
// cache and serves it.
func TestLoopbackBlobURLRelativeResolutionAndFollowUpDownload(t *testing.T) {
	body := []byte("tier and manifest bytes")
	srvOrigin, count := countingOrigin(t, body, 0, func(w http.ResponseWriter) {
		w.Header().Set("Access-Control-Allow-Origin", "https://clinic.example")
	})
	cache := openCacheFor(t, srvOrigin.URL)
	manifestURL := srvOrigin.URL + "/generated-humanoids/lod/mpfb-clinical-nurse-adult/manifest.json?x=1"
	entry := seedCachedEntry(t, cache, manifestURL)

	b := newBridgeWithCache(t, srvOrigin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	location, ok := srv.URLForEntry(entry)
	if !ok {
		t.Fatal("URLForEntry refused a verified manifest entry")
	}
	wantLocation := srv.BaseURL() + "/ocx-asset/" + srv.token + "/" + b64OriginSegment(srvOrigin.URL) +
		"/generated-humanoids/lod/mpfb-clinical-nurse-adult/manifest.json?x=1"
	if location != wantLocation {
		t.Fatalf("blob URL = %q, want %q", location, wantLocation)
	}

	// The minted blob URL itself serves the indexed entry (lookup by
	// the reconstructed URL, query included) with no origin request.
	atomic.StoreInt64(count, 0)
	got, _, status := fetchLoopback(t, location, nil)
	if status != http.StatusOK || string(got) != string(body) {
		t.Fatalf("manifest blob GET status=%d body=%q", status, got)
	}
	if n := atomic.LoadInt64(count); n != 0 {
		t.Fatalf("origin requests for indexed blob = %d, want 0", n)
	}

	// Simulate the page: new URL("tiers/approach.glb", response.url).
	blobURL, err := url.Parse(location)
	if err != nil {
		t.Fatal(err)
	}
	rel, err := url.Parse("tiers/approach.glb")
	if err != nil {
		t.Fatal(err)
	}
	tierBlobURL := blobURL.ResolveReference(rel).String()
	wantTierBlob := srv.BaseURL() + "/ocx-asset/" + srv.token + "/" + b64OriginSegment(srvOrigin.URL) +
		"/generated-humanoids/lod/mpfb-clinical-nurse-adult/tiers/approach.glb"
	if tierBlobURL != wantTierBlob {
		t.Fatalf("relative resolution = %q, want %q", tierBlobURL, wantTierBlob)
	}

	// The tier is not in the cache yet: the follow-up request downloads
	// it exactly once through the cache and serves the verified bytes.
	got, _, status = fetchLoopback(t, tierBlobURL, nil)
	if status != http.StatusOK || string(got) != string(body) {
		t.Fatalf("tier follow-up GET status=%d body=%q", status, got)
	}
	if n := atomic.LoadInt64(count); n != 1 {
		t.Fatalf("origin requests for follow-up miss = %d, want exactly 1", n)
	}
	tierOriginal := srvOrigin.URL + "/generated-humanoids/lod/mpfb-clinical-nurse-adult/tiers/approach.glb"
	if _, hit := cache.GetEntry(tierOriginal); !hit {
		t.Fatalf("tier not cached under reconstructed URL %q after follow-up", tierOriginal)
	}
	// A second follow-up is served from the cache with no new download.
	got, _, status = fetchLoopback(t, tierBlobURL, nil)
	if status != http.StatusOK || string(got) != string(body) {
		t.Fatalf("second tier GET status=%d body=%q", status, got)
	}
	if n := atomic.LoadInt64(count); n != 1 {
		t.Fatalf("origin requests after second follow-up = %d, want still 1", n)
	}
}

func TestLoopbackFollowUpNonCacheableRedirectsToOrigin(t *testing.T) {
	body := []byte("follow-up body")
	srvOrigin, count := countingOrigin(t, body, 0, nil)
	cache := openCacheFor(t, srvOrigin.URL)
	seedCachedEntry(t, cache, srvOrigin.URL+"/generated-humanoids/lod/clinician/manifest.json")

	b := newBridgeWithCache(t, srvOrigin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	atomic.StoreInt64(count, 0)

	// /api/ and .html siblings are never cacheable: the server must
	// not download them, and must bounce GET/HEAD back to the origin
	// URL (reconstructed from the token + origin segment) so the
	// browser loads them normally.
	cases := []struct {
		name       string
		origPath   string
		wantOrigin string
	}{
		{"api glb", "/api/private.glb?v=3", srvOrigin.URL + "/api/private.glb?v=3"},
		{"html sibling", "/generated-humanoids/lod/clinician/page.html", srvOrigin.URL + "/generated-humanoids/lod/clinician/page.html"},
	}
	for _, tc := range cases {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			rec := httptest.NewRecorder()
			srv.serveHTTP(rec, httptest.NewRequest(method, loopbackAssetURLFor(srv, srvOrigin.URL, tc.origPath), nil))
			if rec.Code != http.StatusFound {
				t.Fatalf("%s %s: status = %d, want 302 to origin", tc.name, method, rec.Code)
			}
			if loc := rec.Header().Get("Location"); loc != tc.wantOrigin {
				t.Fatalf("%s %s: Location = %q, want %q", tc.name, method, loc, tc.wantOrigin)
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("%s %s: Cache-Control = %q, want no-store", tc.name, method, cc)
			}
		}
	}
	if n := atomic.LoadInt64(count); n != 0 {
		t.Fatalf("origin requests for non-cacheable follow-ups = %d, want 0", n)
	}
	if cache.Len() != 1 {
		t.Fatalf("cache Len = %d, want 1 (only the seeded manifest)", cache.Len())
	}
}

func TestLoopbackFollowUpDownloadFailureRedirectsToOrigin(t *testing.T) {
	body := []byte("manifest only")
	var tierRequests int64
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/manifest.json") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(body)
			return
		}
		atomic.AddInt64(&tierRequests, 1)
		http.NotFound(w, r)
	}))
	t.Cleanup(origin.Close)

	cache := openCacheFor(t, origin.URL)
	seedCachedEntry(t, cache, origin.URL+"/generated-humanoids/lod/clinician/manifest.json")

	b := newBridgeWithCache(t, origin.URL+"/", cache)
	srv := startTestAssetServer(t, b)

	rec := httptest.NewRecorder()
	tierPath := "/generated-humanoids/lod/clinician/tiers/approach.glb"
	srv.serveHTTP(rec, httptest.NewRequest(http.MethodGet, loopbackAssetURLFor(srv, origin.URL, tierPath), nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("status = %d, want 302 to origin after failed download", rec.Code)
	}
	if loc := rec.Header().Get("Location"); loc != origin.URL+tierPath {
		t.Fatalf("Location = %q, want %q", loc, origin.URL+tierPath)
	}
	if n := atomic.LoadInt64(&tierRequests); n != 1 {
		t.Fatalf("origin tier requests = %d, want 1 (one cache download attempt)", n)
	}
	if cache.Len() != 1 {
		t.Fatalf("cache Len = %d, want 1 (failed tier not stored)", cache.Len())
	}
}

func TestLoopbackRejectsTraversalAndBadOrigin(t *testing.T) {
	body := []byte("must not be served")
	srvOrigin, count := countingOrigin(t, body, 0, nil)
	cache := openCacheFor(t, srvOrigin.URL)
	b := newBridgeWithCache(t, srvOrigin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	validB64 := b64OriginSegment(srvOrigin.URL)
	prefix := "/ocx-asset/" + srv.token + "/"
	badPaths := []string{
		prefix + validB64 + "/generated-humanoids/../secret.glb",
		prefix + validB64 + "/generated-humanoids/%2e%2e/secret.glb",
		prefix + validB64 + "/%2e%2e%2fsecret.glb",
		prefix + validB64 + "/generated-humanoids/./x.glb",
		prefix + validB64 + "/generated-humanoids//x.glb",
		prefix + "!!!not-base64!!!/a.glb",
		prefix + validB64 + "=/a.glb", // padded encoding: form is no-padding
		prefix + b64OriginSegment("ftp://127.0.0.1:21") + "/a.glb",
		prefix + b64OriginSegment("http://user@127.0.0.1:1234") + "/a.glb",
		prefix + b64OriginSegment(srvOrigin.URL+"/evil") + "/a.glb",
		prefix + b64OriginSegment("javascript://evil.example") + "/a.glb",
		prefix + b64OriginSegment("http://") + "/a.glb",
	}
	for _, p := range badPaths {
		rec := httptest.NewRecorder()
		srv.serveHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != http.StatusNotFound {
			t.Errorf("path %q: status = %d, want 404", p, rec.Code)
		}
		if loc := rec.Header().Get("Location"); loc != "" {
			t.Errorf("path %q: unexpected redirect to %q, want none", p, loc)
		}
	}
	if n := atomic.LoadInt64(count); n != 0 {
		t.Fatalf("origin requests for rejected paths = %d, want 0", n)
	}
}

func TestLoopbackServerReplaysContentEncoding(t *testing.T) {
	// A gzip-encoded origin body is stored byte-for-byte (with its
	// Content-Encoding recorded) and must replay gzipped from loopback
	// — the encoding header moved from the CDP fulfilment to HTTP.
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := gw.Write([]byte("gzipped glb payload")); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	gzBody := buf.Bytes()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "model/gltf-binary")
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		_, _ = w.Write(gzBody)
	}))
	t.Cleanup(origin.Close)

	cache := openCacheFor(t, origin.URL)
	entry := seedCachedEntry(t, cache, origin.URL+"/a.glb")
	if entry.ContentEncoding != "gzip" {
		t.Fatalf("entry ContentEncoding = %q, want gzip recorded", entry.ContentEncoding)
	}

	b := newBridgeWithCache(t, origin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	location, ok := srv.URLForEntry(entry)
	if !ok {
		t.Fatal("URLForEntry refused")
	}
	got, headers, status := fetchLoopback(t, location, nil)
	if status != http.StatusOK || !bytes.Equal(got, gzBody) {
		t.Fatalf("loopback gzip GET status=%d bodyLen=%d, want stored gzipped bytes", status, len(got))
	}
	if headers.Get("Content-Encoding") != "gzip" {
		t.Fatalf("loopback Content-Encoding = %q, want gzip", headers.Get("Content-Encoding"))
	}
}

func TestLoopbackServerUnknownTokenAndSHA404(t *testing.T) {
	body := []byte("secret-ish blob")
	srvOrigin := glbOrigin(t, body, nil)
	cache := openCacheFor(t, srvOrigin.URL)
	entry := seedCachedEntry(t, cache, srvOrigin.URL+"/a.glb")

	b := newBridgeWithCache(t, srvOrigin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	location, ok := srv.URLForEntry(entry)
	if !ok {
		t.Fatal("URLForEntry refused")
	}

	// Wrong token, right everything else: 404 (token is the secret),
	// in both the path-preserving and the legacy sha form.
	wrongToken := srv.BaseURL() + "/ocx-asset/" + strings.Repeat("0", 64) + "/" + b64OriginSegment(srvOrigin.URL) + "/a.glb"
	if _, _, status := fetchLoopback(t, wrongToken, nil); status != http.StatusNotFound {
		t.Fatalf("wrong-token status = %d, want 404", status)
	}
	wrongTokenLegacy := srv.BaseURL() + "/ocx-asset/" + strings.Repeat("0", 64) + "/" + entry.SHA256
	if _, _, status := fetchLoopback(t, wrongTokenLegacy, nil); status != http.StatusNotFound {
		t.Fatalf("wrong-token (legacy) status = %d, want 404", status)
	}
	// Right token, unknown sha (legacy form): 404. (New-form unknown
	// URLs are follow-up misses, covered by their own tests.)
	unknownSHA := srv.BaseURL() + "/ocx-asset/" + srv.token + "/" + strings.Repeat("0", 64)
	if _, _, status := fetchLoopback(t, unknownSHA, nil); status != http.StatusNotFound {
		t.Fatalf("unknown-sha status = %d, want 404", status)
	}
	// Malformed paths never reach the filesystem.
	badPaths := []string{
		"/ocx-asset/" + srv.token,
		"/ocx-asset/" + srv.token + "/" + entry.SHA256 + "/extra",
		"/ocx-asset/" + srv.token + "/not-hex",
		"/ocx-asset/" + srv.token + "/../index.json",
		"/ocx-asset/",
		"/other/" + srv.token + "/" + entry.SHA256,
		"/",
	}
	for _, p := range badPaths {
		rec := httptest.NewRecorder()
		srv.serveHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != http.StatusNotFound {
			t.Errorf("path %q: status = %d, want 404", p, rec.Code)
		}
	}
	// Unsupported method on a valid blob URL: 405.
	rec := httptest.NewRecorder()
	srv.serveHTTP(rec, httptest.NewRequest(http.MethodPost, location, nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST status = %d, want 405", rec.Code)
	}
	if allow := rec.Header().Get("Allow"); !strings.Contains(allow, "GET") {
		t.Fatalf("405 Allow = %q, want GET listed", allow)
	}
	// CORS preflight on a valid blob URL: 204 with echoed origin.
	req := httptest.NewRequest(http.MethodOptions, location, nil)
	req.Header.Set("Origin", "https://clinic.example")
	req.Header.Set("Access-Control-Request-Headers", "X-Custom")
	rec = httptest.NewRecorder()
	srv.serveHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("OPTIONS status = %d, want 204", rec.Code)
	}
	if rec.Header().Get("Access-Control-Allow-Origin") != "https://clinic.example" {
		t.Fatalf("OPTIONS ACAO = %q, want echoed origin", rec.Header().Get("Access-Control-Allow-Origin"))
	}
	if rec.Header().Get("Access-Control-Allow-Headers") != "X-Custom" {
		t.Fatalf("OPTIONS ACAH = %q, want echoed request headers", rec.Header().Get("Access-Control-Allow-Headers"))
	}
}

func TestLoopbackServerTokenShapeAndUniqueness(t *testing.T) {
	cache1 := openCacheFor(t, "https://example.com")
	cache2 := openCacheFor(t, "https://example.com")
	b1 := newBridgeWithCache(t, "https://example.com/", cache1)
	b2 := newBridgeWithCache(t, "https://example.com/", cache2)
	s1 := startTestAssetServer(t, b1)
	s2 := startTestAssetServer(t, b2)

	for _, s := range []*assetLoopbackServer{s1, s2} {
		if !isSHA256Hex(s.token) {
			t.Fatalf("token %q is not 64 hex chars (256-bit)", s.token)
		}
		if !strings.HasPrefix(s.BaseURL(), "http://127.0.0.1:") {
			t.Fatalf("BaseURL = %q, want loopback http", s.BaseURL())
		}
	}
	if s1.token == s2.token {
		t.Fatal("two servers share a token; tokens must be per-run random")
	}
	if s1.BaseURL() == s2.BaseURL() {
		t.Fatal("two servers share a port; both must bind ephemeral ports")
	}

	// A closed server refuses to issue URLs (callers continueRequest).
	s1.Close()
	if _, ok := s1.URLForEntry(assetcache.Entry{SHA256: strings.Repeat("a", 64)}); ok {
		t.Fatal("closed server issued a URL, want refusal")
	}
	s1.Close() // idempotent
}

func TestHandlePausedServerShutdownContinues(t *testing.T) {
	body := []byte("shutdown body")
	srvOrigin := glbOrigin(t, body, nil)
	cache := openCacheFor(t, srvOrigin.URL)
	url := srvOrigin.URL + "/a.glb"
	seedCachedEntry(t, cache, url)

	b := newBridgeWithCache(t, srvOrigin.URL+"/", cache)
	startTestAssetServer(t, b)
	b.shutdownAssetServer()
	if got := b.AssetLoopbackBaseURL(); got != "" {
		t.Fatalf("AssetLoopbackBaseURL after shutdown = %q, want empty (no resurrection)", got)
	}

	sender := &fakeSender{}
	b.handlePausedRequest(context.Background(), pausedRequest{
		RequestID: "req-closed", URL: url, Method: "GET",
	}, sender.send)
	if got := sender.methods(); len(got) != 1 || got[0] != "Fetch.continueRequest" {
		t.Fatalf("calls = %v, want [Fetch.continueRequest] with server down", got)
	}
}

func TestHandlePausedLoopbackURLContinues(t *testing.T) {
	// Even with a cacheable-looking extension, a request aimed at our
	// own loopback server must never be intercepted again (no redirect
	// loop, no caching of our own blob URLs). The blob path keeps the
	// original .glb extension and query, so the Fetch patterns match
	// it — the base-prefix guard (query included) must continue it.
	cache := openCacheFor(t, "https://example.com")
	b := newBridgeWithCache(t, "https://example.com/", cache)
	srv := startTestAssetServer(t, b)

	urls := []string{
		srv.BaseURL() + "/ocx-asset/" + srv.token + "/" + strings.Repeat("a", 64) + ".glb",
		loopbackAssetURLFor(srv, "http://127.0.0.1:41882", "/generated-humanoids/lod/x/tiers/approach.glb"),
		loopbackAssetURLFor(srv, "http://127.0.0.1:41882", "/generated-humanoids/lod/x/tiers/approach.glb?v=2"),
	}
	for _, u := range urls {
		sender := &fakeSender{}
		b.handlePausedRequest(context.Background(), pausedRequest{
			RequestID: "req-loop",
			URL:       u,
			Method:    "GET",
		}, sender.send)
		if got := sender.methods(); len(got) != 1 || got[0] != "Fetch.continueRequest" {
			t.Fatalf("url %q: calls = %v, want [Fetch.continueRequest] for loopback URL", u, got)
		}
	}
}

// mutableGLBOriginState is a switchable origin for loopback freshness
// tests: body/ETag can change between seed and follow-up, the asset can
// disappear (404), and "down" drops the connection without answering
// (an unreachable origin for the cache client, without closing the
// test server). It honours If-None-Match with a bodiless 304.
type mutableGLBOriginState struct {
	mu          sync.Mutex
	body        []byte
	etag        string
	found       bool
	down        atomic.Bool
	requests    int64
	notModified int64
	conditional int64
}

func (m *mutableGLBOriginState) set(body []byte, etag string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.body = body
	m.etag = etag
	m.found = true
}

func (m *mutableGLBOriginState) setFound(found bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.found = found
}

func (m *mutableGLBOriginState) resetCounts() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.requests, m.notModified, m.conditional = 0, 0, 0
}

func (m *mutableGLBOriginState) counts() (requests, notModified, conditional int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.requests, m.notModified, m.conditional
}

func mutableGLBOrigin(t *testing.T, body []byte, etag string) (*httptest.Server, *mutableGLBOriginState) {
	t.Helper()
	st := &mutableGLBOriginState{body: body, etag: etag, found: true}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		st.mu.Lock()
		st.requests++
		down := st.down.Load()
		found, errTag, curBody := st.found, st.etag, st.body
		if r.Header.Get("If-None-Match") != "" {
			st.conditional++
		}
		st.mu.Unlock()
		if down {
			// Unreachable origin: drop the connection mid-request.
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, herr := hj.Hijack(); herr == nil {
					_ = conn.Close()
				}
			}
			return
		}
		if !found {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("ETag", errTag)
		w.Header().Set("Content-Type", "model/gltf-binary")
		w.Header().Set("Access-Control-Allow-Origin", "https://clinic.example")
		if errTag != "" && r.Header.Get("If-None-Match") == errTag {
			st.mu.Lock()
			st.notModified++
			st.mu.Unlock()
			w.WriteHeader(http.StatusNotModified)
			return
		}
		_, _ = w.Write(curBody)
	}))
	t.Cleanup(srv.Close)
	return srv, st
}

// makeIndexedHitStale shrinks the server's freshness window and waits
// past it, so a just-seeded entry counts as stale (store, verification
// and revalidation stamps all older than the window). The window stays
// small for the rest of the test: an immediate follow-up after a fresh
// revalidation is still inside it.
func makeIndexedHitStale(srv *assetLoopbackServer) {
	srv.freshnessWindow = 150 * time.Millisecond
	time.Sleep(300 * time.Millisecond)
}

func tamperBlobSameSize(t *testing.T, cache *assetcache.Cache, entry assetcache.Entry, tampered []byte) {
	t.Helper()
	if len(tampered) != int(entry.Bytes) {
		t.Fatalf("test bug: tamper len %d != entry bytes %d", len(tampered), entry.Bytes)
	}
	blob := filepath.Join(cache.Dir(), entry.File)
	if err := os.WriteFile(blob, tampered, 0o600); err != nil {
		t.Fatal(err)
	}
}

// A stale indexed follow-up (the relative-request path that bypasses
// the paused handler) must pick up a changed origin body instead of
// serving the cached tier forever.
func TestLoopbackStaleFollowUpUpdatedAfterOriginChange(t *testing.T) {
	bodyV1 := []byte("approach tier v1 bytes")
	bodyV2 := []byte("approach tier v2 longer bytes")
	origin, st := mutableGLBOrigin(t, bodyV1, `"v1"`)
	cache := openCacheFor(t, origin.URL)
	tierURL := origin.URL + "/generated-humanoids/lod/x/tiers/approach.glb"
	entry := seedCachedEntry(t, cache, tierURL)

	b := newBridgeWithCache(t, origin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	// The follow-up blob URL a loader computes from the manifest's
	// redirected response.url (see the relative-resolution test).
	followUp := loopbackAssetURLFor(srv, origin.URL, "/generated-humanoids/lod/x/tiers/approach.glb")

	makeIndexedHitStale(srv)
	st.set(bodyV2, `"v2"`)
	st.resetCounts()

	got, headers, status := fetchLoopback(t, followUp, nil)
	if status != http.StatusOK || string(got) != string(bodyV2) {
		t.Fatalf("stale follow-up GET status=%d body=%q, want updated v2 bytes", status, got)
	}
	if headers.Get("ETag") != `"v2"` {
		t.Fatalf("ETag = %q, want updated origin ETag", headers.Get("ETag"))
	}
	if reqs, _, _ := st.counts(); reqs != 1 {
		t.Fatalf("origin requests = %d, want 1 (the revalidation)", reqs)
	}
	sumV2 := sha256.Sum256(bodyV2)
	if want := hex.EncodeToString(sumV2[:]); entry.SHA256 == want {
		t.Fatal("test bug: v1 and v2 share a sha")
	} else if updated, ok := cache.EntryByURL(tierURL); !ok || updated.SHA256 != want {
		t.Fatalf("cached entry after update = %+v ok=%v, want sha %s", updated, ok, want)
	}
	if _, hit := cache.GetEntry(tierURL); !hit {
		t.Fatal("updated entry no longer verifies")
	}
}

func TestLoopbackStaleHitUnchanged304Served(t *testing.T) {
	body := []byte("unchanged tier bytes")
	origin, st := mutableGLBOrigin(t, body, `"v1"`)
	cache := openCacheFor(t, origin.URL)
	url := origin.URL + "/a.glb"
	entry := seedCachedEntry(t, cache, url)

	b := newBridgeWithCache(t, origin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	location, ok := srv.URLForEntry(entry)
	if !ok {
		t.Fatal("URLForEntry refused")
	}
	makeIndexedHitStale(srv)
	st.resetCounts()

	got, _, status := fetchLoopback(t, location, nil)
	if status != http.StatusOK || string(got) != string(body) {
		t.Fatalf("stale unchanged GET status=%d body=%q", status, got)
	}
	reqs, notModified, conditional := st.counts()
	if reqs != 1 || conditional != 1 || notModified != 1 {
		t.Fatalf("origin requests=%d conditional=%d 304s=%d, want 1/1/1 (conditional GET answered 304)", reqs, conditional, notModified)
	}
	if updated, ok := cache.EntryByURL(url); !ok || updated.SHA256 != entry.SHA256 {
		t.Fatalf("entry changed on 304: %+v ok=%v", updated, ok)
	}
	if s := cache.Snapshot(); s.Revalidated != 1 {
		t.Fatalf("Revalidated = %d, want 1", s.Revalidated)
	}

	// HEAD takes the same stale-hit path: let the window lapse again,
	// then a HEAD must revalidate (304) before answering headers-only.
	time.Sleep(300 * time.Millisecond)
	st.resetCounts()
	req, err := http.NewRequest(http.MethodHead, location, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	headBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || len(headBody) != 0 {
		t.Fatalf("stale HEAD status=%d bodyLen=%d, want 200/0", resp.StatusCode, len(headBody))
	}
	if resp.Header.Get("Content-Length") != fmt.Sprint(len(body)) {
		t.Fatalf("HEAD Content-Length = %q, want %d", resp.Header.Get("Content-Length"), len(body))
	}
	if reqs, notModified, _ := st.counts(); reqs != 1 || notModified != 1 {
		t.Fatalf("HEAD origin requests=%d 304s=%d, want 1/1 (HEAD revalidated)", reqs, notModified)
	}
}

func TestLoopbackStaleHitUnreachableOriginServesCached(t *testing.T) {
	body := []byte("cached despite outage")
	origin, st := mutableGLBOrigin(t, body, `"v1"`)
	cache := openCacheFor(t, origin.URL)
	url := origin.URL + "/a.glb"
	entry := seedCachedEntry(t, cache, url)

	b := newBridgeWithCache(t, origin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	location, ok := srv.URLForEntry(entry)
	if !ok {
		t.Fatal("URLForEntry refused")
	}
	makeIndexedHitStale(srv)
	st.down.Store(true)
	st.resetCounts()

	got, _, status := fetchLoopback(t, location, nil)
	if status != http.StatusOK || string(got) != string(body) {
		t.Fatalf("unreachable-origin GET status=%d body=%q, want verified cached copy", status, got)
	}
	if reqs, _, _ := st.counts(); reqs < 1 {
		t.Fatalf("origin requests = %d, want at least 1 revalidation attempt", reqs)
	}
}

func TestLoopbackStaleHitOrigin404RedirectsToOrigin(t *testing.T) {
	body := []byte("about to vanish")
	origin, st := mutableGLBOrigin(t, body, `"v1"`)
	cache := openCacheFor(t, origin.URL)
	url := origin.URL + "/a.glb"
	entry := seedCachedEntry(t, cache, url)

	b := newBridgeWithCache(t, origin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	location, ok := srv.URLForEntry(entry)
	if !ok {
		t.Fatal("URLForEntry refused")
	}
	makeIndexedHitStale(srv)
	st.setFound(false)
	st.resetCounts()

	rec := httptest.NewRecorder()
	srv.serveHTTP(rec, httptest.NewRequest(http.MethodGet, location, nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("status = %d, want 302 to origin on origin 404", rec.Code)
	}
	if loc := rec.Header().Get("Location"); loc != url {
		t.Fatalf("Location = %q, want origin URL %q", loc, url)
	}
	if reqs, _, _ := st.counts(); reqs != 1 {
		t.Fatalf("origin requests = %d, want 1 (the revalidation that saw 404)", reqs)
	}
}

// Inside the freshness window the loopback server must not duplicate
// work the paused handler (or the original store) just did: no origin
// request and no revalidation. The second phase simulates the paused
// handler's just-completed revalidation by calling RevalidateEntry
// directly, then asserting the immediate loopback follow-up — the
// browser's redirect target — adds no further origin traffic.
func TestLoopbackFreshnessWindowSkipsRevalidation(t *testing.T) {
	body := []byte("fresh tier bytes")
	origin, st := mutableGLBOrigin(t, body, `"v1"`)
	cache := openCacheFor(t, origin.URL)
	url := origin.URL + "/a.glb"
	entry := seedCachedEntry(t, cache, url)

	b := newBridgeWithCache(t, origin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	location, ok := srv.URLForEntry(entry)
	if !ok {
		t.Fatal("URLForEntry refused")
	}

	// Just stored: both stamps fresh under the production window.
	st.resetCounts()
	for i := 0; i < 2; i++ {
		got, _, status := fetchLoopback(t, location, nil)
		if status != http.StatusOK || string(got) != string(body) {
			t.Fatalf("fresh GET %d status=%d body=%q", i, status, got)
		}
	}
	if reqs, _, _ := st.counts(); reqs != 0 {
		t.Fatalf("origin requests for fresh hits = %d, want 0", reqs)
	}

	// Make the store stale, revalidate once (the paused-hit path), then
	// the immediate loopback follow-up must skip revalidation entirely.
	makeIndexedHitStale(srv)
	st.resetCounts()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	res, err := cache.RevalidateEntry(ctx, url, entry)
	cancel()
	if err != nil || res.Outcome != assetcache.ServedUnchanged {
		t.Fatalf("manual revalidate = %+v err=%v, want ServedUnchanged", res, err)
	}
	if reqs, _, _ := st.counts(); reqs != 1 {
		t.Fatalf("origin requests for manual revalidate = %d, want 1", reqs)
	}
	st.resetCounts()
	got, _, status := fetchLoopback(t, location, nil)
	if status != http.StatusOK || string(got) != string(body) {
		t.Fatalf("post-revalidate follow-up status=%d body=%q", status, got)
	}
	if reqs, _, _ := st.counts(); reqs != 0 {
		t.Fatalf("origin requests after just-revalidated follow-up = %d, want 0 (freshness window)", reqs)
	}
}

// A same-size corrupt blob must never be served from the loopback
// server once the entry is stale: verification fails, the entry is
// dropped, and the follow-up miss path re-obtains the origin bytes.
func TestLoopbackStaleCorruptBlobNotServed(t *testing.T) {
	body := []byte("good bytes here!")
	origin, st := mutableGLBOrigin(t, body, `"v1"`)
	cache := openCacheFor(t, origin.URL)
	url := origin.URL + "/a.glb"
	entry := seedCachedEntry(t, cache, url)

	b := newBridgeWithCache(t, origin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	location, ok := srv.URLForEntry(entry)
	if !ok {
		t.Fatal("URLForEntry refused")
	}
	makeIndexedHitStale(srv)
	tampered := []byte("good bytes HERE!")
	tamperBlobSameSize(t, cache, entry, tampered)
	st.resetCounts()

	got, _, status := fetchLoopback(t, location, nil)
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200 with re-obtained origin bytes", status)
	}
	if string(got) == string(tampered) {
		t.Fatal("corrupt blob was served")
	}
	if string(got) != string(body) {
		t.Fatalf("body = %q, want clean origin bytes %q", got, body)
	}
	if reqs, _, _ := st.counts(); reqs != 1 {
		t.Fatalf("origin requests = %d, want 1 (miss re-download after corrupt drop)", reqs)
	}
	if s := cache.Snapshot(); s.IntegrityFailures != 1 {
		t.Fatalf("IntegrityFailures = %d, want 1", s.IntegrityFailures)
	}
	if err := cache.VerifyEntry(entry); err != nil {
		t.Fatalf("re-obtained blob does not verify: %v", err)
	}
}

// Legacy sha form: healthy serves (verified when stale), corrupt is a
// 404 with the entry dropped — never the tampered bytes.
func TestLoopbackLegacySHAVerifiesWhenStale(t *testing.T) {
	body := []byte("legacy blob bytes")
	origin, st := mutableGLBOrigin(t, body, `"v1"`)
	cache := openCacheFor(t, origin.URL)
	url := origin.URL + "/a.glb"
	entry := seedCachedEntry(t, cache, url)

	b := newBridgeWithCache(t, origin.URL+"/", cache)
	srv := startTestAssetServer(t, b)
	legacy := srv.BaseURL() + "/ocx-asset/" + srv.token + "/" + entry.SHA256

	st.resetCounts()
	got, _, status := fetchLoopback(t, legacy, nil)
	if status != http.StatusOK || string(got) != string(body) {
		t.Fatalf("legacy fresh GET status=%d body=%q", status, got)
	}
	if reqs, _, _ := st.counts(); reqs != 0 {
		t.Fatalf("origin requests for fresh legacy = %d, want 0", reqs)
	}

	makeIndexedHitStale(srv)
	tamperBlobSameSize(t, cache, entry, []byte("legacy blob BYTES"))
	rec := httptest.NewRecorder()
	srv.serveHTTP(rec, httptest.NewRequest(http.MethodGet, legacy, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("legacy corrupt GET status = %d, want 404", rec.Code)
	}
	if _, ok := cache.EntryBySHA256(entry.SHA256); ok {
		t.Fatal("corrupt legacy entry still indexed, want dropped")
	}
	if s := cache.Snapshot(); s.IntegrityFailures != 1 {
		t.Fatalf("IntegrityFailures = %d, want 1", s.IntegrityFailures)
	}
}

func TestAssetCacheOffHasNoLoopbackServer(t *testing.T) {
	b := newBridgeWithCache(t, "https://example.com/", nil)
	if srv := b.loopbackAssetServer(); srv != nil {
		t.Fatal("loopback server started with asset cache disabled")
	}
	if got := b.AssetLoopbackBaseURL(); got != "" {
		t.Fatalf("AssetLoopbackBaseURL with cache off = %q, want empty", got)
	}
}
