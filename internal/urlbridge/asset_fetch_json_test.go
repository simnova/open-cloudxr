package urlbridge

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simnova/open-cloudxr/internal/assetcache"
)

// jsonOrigin serves a fixed JSON body with validators + CORS headers,
// honouring If-None-Match with 304.
func jsonOrigin(t *testing.T, body []byte, contentType, contentEncoding string) (*httptest.Server, *int64) {
	t.Helper()
	var count int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt64(&count, 1)
		w.Header().Set("ETag", `"json-v1"`)
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		w.Header().Set("Access-Control-Allow-Origin", "https://clinic.example")
		w.Header().Set("Access-Control-Allow-Credentials", "true")
		w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD")
		w.Header().Set("Access-Control-Expose-Headers", "ETag")
		if contentEncoding != "" {
			w.Header().Set("Content-Encoding", contentEncoding)
		}
		if r.Header.Get("If-None-Match") == `"json-v1"` {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		_, _ = w.Write(body)
	}))
	t.Cleanup(srv.Close)
	return srv, &count
}

func decodeFulfillBody(t *testing.T, p map[string]any) []byte {
	t.Helper()
	encoded, ok := p["body"].(string)
	if !ok {
		t.Fatalf("fulfill params carry no string body: %v", p)
	}
	body, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatalf("body is not base64: %v", err)
	}
	return body
}

func TestIsJSONEntry(t *testing.T) {
	cases := []struct {
		name  string
		url   string
		entry assetcache.Entry
		want  bool
	}{
		{"generated-humanoids json path", "http://127.0.0.1:5173/generated-humanoids/lod/x/manifest.json",
			assetcache.Entry{ContentType: "application/json"}, true},
		{"json path with query", "http://127.0.0.1:5173/generated-humanoids/lod/x/manifest.json?v=2",
			assetcache.Entry{ContentType: "application/json"}, true},
		{"uppercase json extension", "http://127.0.0.1:5173/generated-humanoids/lod/x/MANIFEST.JSON",
			assetcache.Entry{}, true},
		{"json content type with charset", "http://127.0.0.1:5173/a.glb",
			assetcache.Entry{ContentType: "application/json; charset=utf-8"}, true},
		{"vendor +json media type", "http://127.0.0.1:5173/a.glb",
			assetcache.Entry{ContentType: "application/vnd.api+json"}, true},
		{"glb binary content type", "http://127.0.0.1:5173/a.glb",
			assetcache.Entry{ContentType: "model/gltf-binary"}, false},
		{"bin without content type", "http://127.0.0.1:5173/a.bin",
			assetcache.Entry{}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isJSONEntry(tc.url, tc.entry); got != tc.want {
				t.Fatalf("isJSONEntry(%q, %+v) = %v, want %v", tc.url, tc.entry, got, tc.want)
			}
		})
	}
}

// A JSON hit must be fulfilled inline (200 + base64 body, no Location)
// so the browser keeps the original response.url: loaders resolving
// root-relative paths against it (the smoke4 full-tier swap) then stay
// on the origin instead of the loopback server.
func TestHandlePausedJSONHitFulfillsWithBody(t *testing.T) {
	body := []byte(`{"assetPath":"/generated-humanoids/mpfb-clinical-nurse-adult.glb","tiers":{"approach":"tiers/approach.glb"}}`)
	srv, count := jsonOrigin(t, body, "application/json; charset=utf-8", "")
	cache := openCacheFor(t, srv.URL)
	url := srv.URL + "/generated-humanoids/lod/mpfb-clinical-nurse-adult/manifest.json"
	if _, err := cache.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, hit := cache.GetEntry(url)
	if !hit || entry.ContentType != "application/json; charset=utf-8" {
		t.Fatalf("seeded entry = %+v hit=%v, want stored JSON content type", entry, hit)
	}
	atomic.StoreInt64(count, 0)

	b := newBridgeWithCache(t, srv.URL+"/", cache)
	sender := &fakeSender{}
	b.handlePausedRequest(context.Background(), pausedRequest{
		RequestID: "req-json-hit",
		URL:       url,
		Method:    "GET",
		Headers:   map[string]string{"Origin": "https://page.example"},
	}, sender.send)

	calls := sender.snapshot()
	if len(calls) != 1 || calls[0].method != "Fetch.fulfillRequest" {
		t.Fatalf("calls = %v, want single Fetch.fulfillRequest", sender.methods())
	}
	p := calls[0].params
	if p["requestId"] != "req-json-hit" || p["responseCode"] != 200 {
		t.Fatalf("fulfill params = %v, want 200 inline body (no redirect, so response.url is unchanged)", p)
	}
	if got := decodeFulfillBody(t, p); !bytes.Equal(got, body) {
		t.Fatalf("fulfilled body = %q, want %q", got, body)
	}
	headers := fulfillHeaders(t, p)
	if _, ok := headers["location"]; ok {
		t.Fatalf("JSON fulfill carries a Location (redirect would rewrite response.url): %v", headers)
	}
	if headers["content-type"] != "application/json; charset=utf-8" {
		t.Fatalf("Content-Type = %q, want origin value", headers["content-type"])
	}
	if headers["access-control-allow-origin"] != "https://page.example" {
		t.Fatalf("ACAO = %q, want echoed request Origin", headers["access-control-allow-origin"])
	}
	if headers["access-control-allow-credentials"] != "true" {
		t.Fatalf("ACAC = %q, want true alongside the echoed specific origin", headers["access-control-allow-credentials"])
	}
	if headers["vary"] != "Origin" {
		t.Fatalf("Vary = %q, want Origin", headers["vary"])
	}
	if headers["cache-control"] != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", headers["cache-control"])
	}
	if headers["etag"] != `"json-v1"` {
		t.Fatalf("ETag = %q, want replayed origin ETag", headers["etag"])
	}
	if headers["access-control-allow-methods"] != "GET, HEAD" || headers["access-control-expose-headers"] != "ETag" {
		t.Fatalf("recorded CORS allowlist not replayed: %v", headers)
	}
	if _, ok := headers["content-encoding"]; ok {
		t.Fatalf("identity body must carry no Content-Encoding, got %q", headers["content-encoding"])
	}
	if got := atomic.LoadInt64(count); got != 1 {
		t.Fatalf("origin requests = %d, want 1 (the conditional revalidation)", got)
	}

	// Without a request Origin the recorded grant is replayed.
	sender2 := &fakeSender{}
	b.handlePausedRequest(context.Background(), pausedRequest{
		RequestID: "req-json-hit-2", URL: url, Method: "GET",
	}, sender2.send)
	calls2 := sender2.snapshot()
	if len(calls2) != 1 || calls2[0].method != "Fetch.fulfillRequest" || calls2[0].params["responseCode"] != 200 {
		t.Fatalf("second hit calls = %v, want single 200 fulfill", sender2.methods())
	}
	headers2 := fulfillHeaders(t, calls2[0].params)
	if headers2["access-control-allow-origin"] != "https://clinic.example" || headers2["access-control-allow-credentials"] != "true" {
		t.Fatalf("stored CORS grant not replayed: %v", headers2)
	}
}

// A JSON miss downloads exactly once through the cache, then fulfils
// inline with the verified body (never a redirect).
func TestHandlePausedJSONMissDownloadsOnceAndFulfillsBody(t *testing.T) {
	body := []byte(`{"skin":"high","index":"skin-high/index.json"}`)
	srv, count := jsonOrigin(t, body, "application/json", "")
	cache := openCacheFor(t, srv.URL)
	b := newBridgeWithCache(t, srv.URL+"/", cache)
	url := srv.URL + "/generated-humanoids/skin-high/mpfb-x/manifest.json"

	sender := &fakeSender{}
	b.handlePausedRequest(context.Background(), pausedRequest{
		RequestID: "req-json-miss",
		URL:       url,
		Method:    "GET",
		Headers:   map[string]string{"Origin": "https://page.example"},
	}, sender.send)

	calls := sender.snapshot()
	if len(calls) != 1 || calls[0].method != "Fetch.fulfillRequest" {
		t.Fatalf("calls = %v, want single Fetch.fulfillRequest", sender.methods())
	}
	p := calls[0].params
	if p["responseCode"] != 200 {
		t.Fatalf("fulfill = %v, want 200 inline body on a JSON miss", p)
	}
	if got := decodeFulfillBody(t, p); !bytes.Equal(got, body) {
		t.Fatalf("fulfilled body = %q, want %q", got, body)
	}
	headers := fulfillHeaders(t, p)
	if _, ok := headers["location"]; ok {
		t.Fatalf("JSON miss fulfil carries a Location: %v", headers)
	}
	if headers["content-type"] != "application/json" || headers["access-control-allow-origin"] != "https://page.example" {
		t.Fatalf("headers = %v, want origin Content-Type and echoed ACAO", headers)
	}
	if got := atomic.LoadInt64(count); got != 1 {
		t.Fatalf("origin requests = %d, want exactly 1 (miss downloaded once via cache)", got)
	}
	if s := cache.Snapshot(); s.DownloadedNew != 1 {
		t.Fatalf("DownloadedNew = %d, want 1", s.DownloadedNew)
	}
	if _, got, hit := cache.Get(url); !hit || !bytes.Equal(got, body) {
		t.Fatalf("after miss-fulfill cache hit=%v body=%q", hit, got)
	}
}

// Stored bodies are normally identity (the cache client sends no gzip
// Accept-Encoding), but when an origin does send an encoding the
// stored bytes carry it: the inline fulfilment must replay the stored
// Content-Encoding with the encoded bytes verbatim.
func TestHandlePausedJSONGzipBodyReplaysContentEncoding(t *testing.T) {
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := gw.Write([]byte(`{"gzipped":true}`)); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	gzBody := buf.Bytes()

	srv, _ := jsonOrigin(t, gzBody, "application/json", "gzip")
	cache := openCacheFor(t, srv.URL)
	b := newBridgeWithCache(t, srv.URL+"/", cache)
	url := srv.URL + "/generated-humanoids/strand-hair.json"

	sender := &fakeSender{}
	b.handlePausedRequest(context.Background(), pausedRequest{
		RequestID: "req-json-gzip", URL: url, Method: "GET",
	}, sender.send)
	calls := sender.snapshot()
	if len(calls) != 1 || calls[0].params["responseCode"] != 200 {
		t.Fatalf("calls = %v, want single 200 fulfill", sender.methods())
	}
	if got := decodeFulfillBody(t, calls[0].params); !bytes.Equal(got, gzBody) {
		t.Fatalf("fulfilled body = %d bytes, want the stored gzipped bytes verbatim", len(got))
	}
	headers := fulfillHeaders(t, calls[0].params)
	if headers["content-encoding"] != "gzip" {
		t.Fatalf("Content-Encoding = %q, want replayed gzip", headers["content-encoding"])
	}
	if headers["content-type"] != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", headers["content-type"])
	}
}

// A JSON body past jsonBodyFulfillMaxBytes must not be pushed over CDP:
// it falls back to the 302-to-loopback path, which streams it from disk.
func TestHandlePausedLargeJSONFallsBackToRedirect(t *testing.T) {
	body := bytes.Repeat([]byte("a"), int(jsonBodyFulfillMaxBytes)+1)
	srv, _ := jsonOrigin(t, body, "application/json", "")
	cache := openCacheFor(t, srv.URL)
	b := newBridgeWithCache(t, srv.URL+"/", cache)
	url := srv.URL + "/generated-humanoids/lod/clinician/manifest.json"
	entry := seedCachedEntry(t, cache, url)
	if entry.Bytes <= jsonBodyFulfillMaxBytes {
		t.Fatalf("test bug: seeded entry bytes = %d, want > cap %d", entry.Bytes, jsonBodyFulfillMaxBytes)
	}

	sender := &fakeSender{}
	b.handlePausedRequest(context.Background(), pausedRequest{
		RequestID: "req-json-large", URL: url, Method: "GET",
	}, sender.send)
	calls := sender.snapshot()
	if len(calls) != 1 || calls[0].method != "Fetch.fulfillRequest" {
		t.Fatalf("calls = %v, want single Fetch.fulfillRequest", sender.methods())
	}
	p := calls[0].params
	if p["responseCode"] != 302 {
		t.Fatalf("large JSON fulfill = %v, want 302 fallback to loopback (no oversized CDP body)", p)
	}
	if _, hasBody := p["body"]; hasBody {
		t.Fatalf("large JSON redirect carries a CDP body, params keys = %v", p)
	}
	headers := fulfillHeaders(t, p)
	location := headers["location"]
	if wantPrefix := b.AssetLoopbackBaseURL() + "/ocx-asset/"; !strings.HasPrefix(location, wantPrefix) {
		t.Fatalf("Location = %q, want prefix %q", location, wantPrefix)
	}
	if wantSuffix := "/" + b64OriginSegment(srv.URL) + "/generated-humanoids/lod/clinician/manifest.json"; !strings.HasSuffix(location, wantSuffix) {
		t.Fatalf("Location = %q, want suffix %q", location, wantSuffix)
	}
	got, respHeaders, status := fetchLoopback(t, location, nil)
	if status != http.StatusOK || !bytes.Equal(got, body) {
		t.Fatalf("loopback GET status=%d bodyLen=%d, want the full large JSON streamed from disk", status, len(got))
	}
	if ct := respHeaders.Get("Content-Type"); ct != "application/json" {
		t.Fatalf("loopback Content-Type = %q, want application/json", ct)
	}
}

// Non-JSON assets keep the redirect form (large GLBs must never travel
// over CDP): 302 with a loopback Location and no body.
func TestHandlePausedNonJSONStillRedirects(t *testing.T) {
	body := []byte("glb bytes that stay off CDP")
	srv, count := countingOrigin(t, body, 0, func(w http.ResponseWriter) {
		w.Header().Set("Access-Control-Allow-Origin", "https://clinic.example")
	})
	cache := openCacheFor(t, srv.URL)
	b := newBridgeWithCache(t, srv.URL+"/", cache)
	url := srv.URL + "/generated-humanoids/mpfb-a.glb"

	sender := &fakeSender{}
	b.handlePausedRequest(context.Background(), pausedRequest{
		RequestID: "req-glb", URL: url, Method: "GET",
	}, sender.send)
	calls := sender.snapshot()
	if len(calls) != 1 || calls[0].method != "Fetch.fulfillRequest" {
		t.Fatalf("calls = %v, want single Fetch.fulfillRequest", sender.methods())
	}
	p := calls[0].params
	if p["responseCode"] != 302 {
		t.Fatalf("GLB fulfill = %v, want 302 redirect", p)
	}
	if _, hasBody := p["body"]; hasBody {
		t.Fatalf("GLB fulfill carries a CDP body: %v", p)
	}
	headers := fulfillHeaders(t, p)
	if location := headers["location"]; !strings.HasPrefix(location, b.AssetLoopbackBaseURL()+"/ocx-asset/") {
		t.Fatalf("Location = %q, want loopback asset URL", location)
	}
	if got := atomic.LoadInt64(count); got != 1 {
		t.Fatalf("origin requests = %d, want exactly 1 (miss downloaded once)", got)
	}
}

func TestBuildBodyFulfillParamsCredentialsRule(t *testing.T) {
	entry := assetcache.Entry{
		URL:         "http://127.0.0.1:5173/generated-humanoids/x/manifest.json",
		ContentType: "application/json",
		Headers: map[string]string{
			"Access-Control-Allow-Origin":      "*",
			"Access-Control-Allow-Credentials": "true",
		},
	}
	// "*" is never combined with credentials.
	p := buildBodyFulfillParams(pausedRequest{RequestID: "r"}, entry, []byte(`{}`))
	if p["responseCode"] != 200 {
		t.Fatalf("params = %v, want 200", p)
	}
	if got := decodeFulfillBody(t, p); string(got) != `{}` {
		t.Fatalf("body = %q, want {}", got)
	}
	headers := fulfillHeaders(t, p)
	if headers["access-control-allow-origin"] != "*" {
		t.Fatalf("ACAO = %q, want *", headers["access-control-allow-origin"])
	}
	if _, ok := headers["access-control-allow-credentials"]; ok {
		t.Fatalf("ACAC present alongside ACAO *, headers = %v", headers)
	}
	if headers["cache-control"] != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", headers["cache-control"])
	}

	// A specific request Origin is echoed with credentials.
	pr := pausedRequest{RequestID: "r2", Headers: map[string]string{"Origin": "https://page.example"}}
	headers = fulfillHeaders(t, buildBodyFulfillParams(pr, entry, []byte(`{}`)))
	if headers["access-control-allow-origin"] != "https://page.example" || headers["access-control-allow-credentials"] != "true" {
		t.Fatalf("echoed-origin headers = %v, want ACAO page.example + ACAC true", headers)
	}
}
