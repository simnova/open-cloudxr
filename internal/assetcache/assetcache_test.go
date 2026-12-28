package assetcache

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// assetServer serves bodies[path] with ETag "v1"; when conditional is true it
// honors If-None-Match with a bodiless 304.
func assetServer(t *testing.T, bodies map[string][]byte, conditional bool) (*httptest.Server, *int64, *int64) {
	t.Helper()
	var reqCount, bodyBytes int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt64(&reqCount, 1)
		body, ok := bodies[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Content-Type", "model/gltf-binary")
		if conditional && r.Header.Get("If-None-Match") == `"v1"` {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		atomic.AddInt64(&bodyBytes, int64(len(body)))
		_, _ = w.Write(body)
	}))
	t.Cleanup(srv.Close)
	return srv, &reqCount, &bodyBytes
}

func openTestCache(t *testing.T, origin string) *Cache {
	t.Helper()
	c, err := Open(t.TempDir(), origin, Options{})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	return c
}

func TestStoreLookupRoundtripAndSHA256(t *testing.T) {
	body := []byte("fake-glb-bytes-\x00\x01\x02")
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"

	stored, err := c.Download(context.Background(), url)
	if err != nil || !stored {
		t.Fatalf("Download stored=%v err=%v", stored, err)
	}
	entry, got, hit := c.Get(url)
	if !hit {
		t.Fatal("Get after Download: miss")
	}
	if string(got) != string(body) {
		t.Fatalf("Get body = %q, want %q", got, body)
	}
	sum := sha256.Sum256(body)
	if want := hex.EncodeToString(sum[:]); entry.SHA256 != want {
		t.Fatalf("entry sha256 = %q, want %q", entry.SHA256, want)
	}
	if entry.Bytes != int64(len(body)) || entry.ETag != `"v1"` || entry.ContentType != "model/gltf-binary" {
		t.Fatalf("entry meta wrong: %+v", entry)
	}
	if s := c.Snapshot(); s.DownloadedNew != 1 || s.BytesDownloaded != int64(len(body)) {
		t.Fatalf("stats = %+v, want DownloadedNew=1 BytesDownloaded=%d", s, len(body))
	}
}

func TestCorruptFileIsMissAndRemoved(t *testing.T) {
	body := []byte("good bytes")
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, _, _ := c.Get(url)
	blob := filepath.Join(c.Dir(), entry.File)
	if err := os.WriteFile(blob, []byte("tampered!!"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, hit := c.Get(url); hit {
		t.Fatal("Get of corrupted blob: hit, want miss")
	}
	if c.Len() != 0 {
		t.Fatalf("Len = %d, want 0 (entry removed)", c.Len())
	}
	if _, err := os.Stat(blob); !os.IsNotExist(err) {
		t.Fatalf("corrupt blob still on disk, stat err = %v", err)
	}
	if s := c.Snapshot(); s.IntegrityFailures != 1 {
		t.Fatalf("IntegrityFailures = %d, want 1", s.IntegrityFailures)
	}
}

func TestLeftoverPartRemovedOnOpen(t *testing.T) {
	root := t.TempDir()
	origin := "http://127.0.0.1:9999"
	name, dirErr := OriginDirName(origin)
	if dirErr != nil {
		t.Fatal(dirErr)
	}
	dir := filepath.Join(root, name)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	part := filepath.Join(dir, "dl-123.part")
	if err := os.WriteFile(part, []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	orphan := filepath.Join(dir, strings.Repeat("ab", 32))
	if err := os.WriteFile(orphan, []byte("orphan"), 0o600); err != nil {
		t.Fatal(err)
	}
	keep := filepath.Join(dir, "user-notes.txt")
	if err := os.WriteFile(keep, []byte("keep me"), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := Open(root, origin, Options{})
	if err != nil {
		t.Fatal(err)
	}
	_ = c
	if _, err := os.Stat(part); !os.IsNotExist(err) {
		t.Fatalf("leftover .part not removed (err=%v)", err)
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("orphan blob not swept (err=%v)", err)
	}
	if _, err := os.Stat(keep); err != nil {
		t.Fatalf("unrelated file wrongly removed: %v", err)
	}
}

type errReader struct{ sent int }

func (e *errReader) Read(p []byte) (int, error) {
	if e.sent >= 4 {
		return 0, errors.New("boom")
	}
	n := copy(p, []byte("partial-data")[:4])
	e.sent += n
	return n, nil
}

func TestInterruptedWriteLeavesNoEntry(t *testing.T) {
	c := openTestCache(t, "http://127.0.0.1:9998")
	if _, _, _, err := c.streamToPart(&errReader{}); err == nil {
		t.Fatal("streamToPart with failing reader: want error")
	}
	if c.Len() != 0 {
		t.Fatalf("Len = %d, want 0", c.Len())
	}
	parts, _ := filepath.Glob(filepath.Join(c.Dir(), "*.part"))
	if len(parts) != 0 {
		t.Fatalf("leftover .part files: %v", parts)
	}

	// Interrupted HTTP download (server closes mid-body) also commits nothing.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "1000")
		_, _ = w.Write([]byte("short"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
	}))
	defer srv.Close()
	stored, err := c.Download(context.Background(), srv.URL+"/big.glb")
	// A transport-level error or a non-stored result are both acceptable;
	// the invariant is: no committed entry, no leftover parts.
	if stored {
		t.Fatalf("interrupted Download stored=true (err=%v)", err)
	}
	if c.Len() != 0 {
		t.Fatalf("Len after interrupted download = %d, want 0", c.Len())
	}
	parts, _ = filepath.Glob(filepath.Join(c.Dir(), "*.part"))
	if len(parts) != 0 {
		t.Fatalf("leftover .part files after interrupted download: %v", parts)
	}
}

func TestRevalidate304KeepsEntryAndSkipsBody(t *testing.T) {
	body := []byte("stable glb bytes")
	srv, requests, served := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	*served = 0
	*requests = 0

	entry, cached, hit := c.Get(url)
	if !hit {
		t.Fatal("Get miss")
	}
	res, err := c.Revalidate(context.Background(), url, entry, cached)
	if err != nil {
		t.Fatal(err)
	}
	if res.Outcome != ServedUnchanged || string(res.Body) != string(body) {
		t.Fatalf("Revalidate outcome=%v body=%q", res.Outcome, res.Body)
	}
	if *requests != 1 || *served != 0 {
		t.Fatalf("revalidation requests=%d bodyBytes=%d, want 1 request 0 body bytes", *requests, *served)
	}
	if s := c.Snapshot(); s.Revalidated != 1 || s.Updated != 0 {
		t.Fatalf("stats = %+v, want Revalidated=1 Updated=0", s)
	}
}

func TestRevalidateChanged200Replaces(t *testing.T) {
	bodies := map[string][]byte{"/a.glb": []byte("version-one")}
	srv, _, _ := assetServer(t, bodies, false) // conditional=false: still validates via ETag flow? see below
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, cached, _ := c.Get(url)

	bodies["/a.glb"] = []byte("version-two-longer")
	res, err := c.Revalidate(context.Background(), url, entry, cached)
	if err != nil {
		t.Fatal(err)
	}
	if res.Outcome != ServedUpdated || string(res.Body) != "version-two-longer" {
		t.Fatalf("Revalidate outcome=%v body=%q", res.Outcome, res.Body)
	}
	if _, again, hit := c.Get(url); !hit || string(again) != "version-two-longer" {
		t.Fatalf("Get after update hit=%v body=%q", hit, again)
	}
	if s := c.Snapshot(); s.Updated != 1 {
		t.Fatalf("Updated = %d, want 1", s.Updated)
	}
}

func TestRevalidateIdentical200DoesNotRewriteBlob(t *testing.T) {
	body := []byte("same bytes forever")
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, false) // origin ignores conditionals
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, cached, _ := c.Get(url)
	blob := filepath.Join(c.Dir(), entry.File)
	before, err := os.Stat(blob)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)

	res, err := c.Revalidate(context.Background(), url, entry, cached)
	if err != nil {
		t.Fatal(err)
	}
	if res.Outcome != ServedUnchanged {
		t.Fatalf("outcome=%v, want ServedUnchanged", res.Outcome)
	}
	after, err := os.Stat(blob)
	if err != nil {
		t.Fatal(err)
	}
	if !after.ModTime().Equal(before.ModTime()) {
		t.Fatalf("blob rewritten on identical 200 (mtime %v -> %v)", before.ModTime(), after.ModTime())
	}
	if s := c.Snapshot(); s.Revalidated != 1 || s.Updated != 0 {
		t.Fatalf("stats = %+v, want Revalidated=1 Updated=0", s)
	}
}

func TestRevalidateOriginUnreachableServesCached(t *testing.T) {
	body := []byte("cached despite outage")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"v1"`)
		_, _ = w.Write(body)
	}))
	url := srv.URL + "/a.glb"
	c := openTestCache(t, srv.URL)
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, cached, hit := c.Get(url)
	if !hit {
		t.Fatal("Get miss")
	}
	srv.Close() // origin now unreachable (connection refused)

	res, err := c.Revalidate(context.Background(), url, entry, cached)
	if err != nil {
		t.Fatal(err)
	}
	if res.Outcome != ServedCachedOriginUnreachable || string(res.Body) != string(body) {
		t.Fatalf("outcome=%v body=%q, want cached copy served", res.Outcome, res.Body)
	}
}

func TestRevalidateOrigin404FallsBack(t *testing.T) {
	bodies := map[string][]byte{"/a.glb": []byte("was here")}
	srv, _, _ := assetServer(t, bodies, false)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, cached, _ := c.Get(url)
	delete(bodies, "/a.glb") // origin now 404s

	res, err := c.Revalidate(context.Background(), url, entry, cached)
	if err != nil {
		t.Fatal(err)
	}
	if res.Outcome != FallbackToNetwork {
		t.Fatalf("outcome=%v, want FallbackToNetwork", res.Outcome)
	}
}

func TestLRUEvictionRespectsCap(t *testing.T) {
	mk := func(b byte) []byte { return []byte(strings.Repeat(string(b), 100)) }
	bodies := map[string][]byte{
		"/a.glb": mk('a'), "/b.glb": mk('b'), "/c.glb": mk('c'), "/d.glb": mk('d'),
	}
	srv, _, _ := assetServer(t, bodies, true)
	c, err := Open(t.TempDir(), srv.URL, Options{MaxBytes: 250}) // fits two 100B blobs
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"/a.glb", "/b.glb"} {
		if _, err := c.Download(context.Background(), srv.URL+p); err != nil {
			t.Fatal(err)
		}
	}
	// Touch /a.glb so /b.glb becomes the least recently used.
	if _, _, hit := c.Get(srv.URL + "/a.glb"); !hit {
		t.Fatal("touch Get miss")
	}
	time.Sleep(2 * time.Millisecond)
	if _, err := c.Download(context.Background(), srv.URL+"/c.glb"); err != nil {
		t.Fatal(err)
	}
	// Storing /c.glb (300B > 250B cap) must evict LRU /b.glb, not the
	// just-touched /a.glb.
	if _, _, hit := c.Get(srv.URL + "/b.glb"); hit {
		t.Fatal("/b.glb should have been evicted (LRU) when /c.glb was stored")
	}
	if _, _, hit := c.Get(srv.URL + "/a.glb"); !hit {
		t.Fatal("/a.glb (recently used) should still be cached")
	}
	// /a.glb was just touched again, then /c.glb is older; storing /d.glb
	// evicts the oldest of {/a,/c} by last use (/c.glb's store time).
	time.Sleep(2 * time.Millisecond)
	if _, err := c.Download(context.Background(), srv.URL+"/d.glb"); err != nil {
		t.Fatal(err)
	}
	if total := c.TotalBytes(); total > 250 {
		t.Fatalf("TotalBytes = %d exceeds cap 250", total)
	}
	if _, _, hit := c.Get(srv.URL + "/d.glb"); !hit {
		t.Fatal("/d.glb (just stored) should be cached")
	}
	if _, _, hit := c.Get(srv.URL + "/b.glb"); hit {
		t.Fatal("/b.glb should stay evicted")
	}
}

func TestNonCacheableURLsRejected(t *testing.T) {
	cases := []struct {
		url  string
		want bool
	}{
		{"http://127.0.0.1:5173/generated-humanoids/mpfb-x.glb", true},
		{"http://127.0.0.1:5173/generated-humanoids/lod/mpfb-x/tiers/room.glb", true},
		{"http://127.0.0.1:5173/generated-humanoids/lod/index.json", true},
		{"http://127.0.0.1:5173/generated-humanoids/skin-high/mpfb-x/manifest.json", true},
		{"http://127.0.0.1:5173/generated-humanoids/strand-hair.json", true},
		{"http://127.0.0.1:5173/generated-humanoids/mpfb-x.cxrhair", true},
		{"http://127.0.0.1:5173/xr-assets/environment/room.glb?v=2", true},
		{"https://cdn.example.com/a/b.PNG", true},
		{"http://127.0.0.1:5173/xr-assets/generated/ed/learner-runtime-bundle.v1.json", false},
		{"http://127.0.0.1:5173/api/session/bundle", false},
		{"http://127.0.0.1:5173/api/assets/x.glb", false},
		{"http://127.0.0.1:5173/index.html", false},
		{"http://127.0.0.1:5173/page.htm", false},
		{"http://127.0.0.1:5173/audio/turn-1.wav", false},
		{"http://127.0.0.1:5173/audio/turn-1.mp3", false},
		{"http://127.0.0.1:5173/audio/turn-1.ogg", false},
		{"http://127.0.0.1:5173/generated-humanoids/notes.json", true}, // provenance-style JSON under the allowed tree
		{"http://127.0.0.1:5173/somewhere-else/manifest.json", false},
		{"http://127.0.0.1:5173/app.js", false},
		{"http://127.0.0.1:5173/style.css", false},
		{"http://user:pass@127.0.0.1:5173/a.glb", false},
		{"file:///tmp/a.glb", false},
		{"data:model/gltf-binary;base64,AAAA", false},
		{"ws://127.0.0.1:5173/a.glb", false},
		{"", false},
		{"http://127.0.0.1:5173/", false},
		{"http://127.0.0.1:5173/model.onnx", false},
	}
	for _, tc := range cases {
		if got := CacheableURL(tc.url); got != tc.want {
			t.Errorf("CacheableURL(%q) = %v, want %v", tc.url, got, tc.want)
		}
	}
}

func TestIndexSurvivesReopen(t *testing.T) {
	body := []byte("persist me")
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	root := t.TempDir()
	url := srv.URL + "/a.glb"
	c1, err := Open(root, srv.URL, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = c1.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}

	c2, err := Open(root, srv.URL, Options{})
	if err != nil {
		t.Fatal(err)
	}
	entry, got, hit := c2.Get(url)
	if !hit || string(got) != string(body) {
		t.Fatalf("after reopen hit=%v body=%q", hit, got)
	}
	if entry.ETag != `"v1"` {
		t.Fatalf("etag after reopen = %q", entry.ETag)
	}
}

func TestCorruptIndexStartsEmpty(t *testing.T) {
	root := t.TempDir()
	origin := "http://127.0.0.1:9997"
	name, _ := OriginDirName(origin)
	dir := filepath.Join(root, name)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.json"), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := Open(root, origin, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if c.Len() != 0 {
		t.Fatalf("Len = %d, want 0", c.Len())
	}
	corrupt, _ := filepath.Glob(filepath.Join(dir, "index.json.corrupt-*"))
	if len(corrupt) != 1 {
		t.Fatalf("corrupt index backups = %v, want exactly 1", corrupt)
	}
}

func TestPerOriginSeparationAndCanonicalPorts(t *testing.T) {
	body := []byte("origin scoped")
	srv1, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	srv2, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	root := t.TempDir()
	c1, err := Open(root, srv1.URL, Options{})
	if err != nil {
		t.Fatal(err)
	}
	c2, err := Open(root, srv2.URL, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if c1.Dir() == c2.Dir() {
		t.Fatalf("different origins share dir %s", c1.Dir())
	}
	if _, err = c1.Download(context.Background(), srv1.URL+"/a.glb"); err != nil {
		t.Fatal(err)
	}
	if _, _, hit := c2.Get(srv1.URL + "/a.glb"); hit {
		t.Fatal("origin 2 cache served origin 1 entry")
	}

	// Explicit default port canonicalizes to the same origin dir.
	n1, err := OriginDirName("https://example.com/app")
	if err != nil {
		t.Fatal(err)
	}
	n2, err := OriginDirName("https://EXAMPLE.com:443/other")
	if err != nil {
		t.Fatal(err)
	}
	if n1 != n2 {
		t.Fatalf("canonical origin dirs differ: %s vs %s", n1, n2)
	}
	n3, _ := OriginDirName("https://example.com:8443/app")
	if n3 == n1 {
		t.Fatal("different port maps to same origin dir")
	}
}

func TestUncacheableResponsesNotStored(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cookie.glb":
			w.Header().Set("Set-Cookie", "session=abc")
			_, _ = w.Write([]byte("with cookie"))
		case "/nostore.glb":
			w.Header().Set("Cache-Control", "no-store")
			_, _ = w.Write([]byte("no store"))
		case "/error.glb":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte("boom"))
		default:
			_, _ = w.Write([]byte("fine"))
		}
	}))
	defer srv.Close()
	c := openTestCache(t, srv.URL)
	for _, p := range []string{"/cookie.glb", "/nostore.glb", "/error.glb"} {
		stored, err := c.Download(context.Background(), srv.URL+p)
		if err != nil {
			t.Fatalf("%s Download err=%v", p, err)
		}
		if stored {
			t.Fatalf("%s stored, want rejected", p)
		}
		if _, _, hit := c.Get(srv.URL + p); hit {
			t.Fatalf("%s served from cache, want miss", p)
		}
	}
	if c.Len() != 0 {
		t.Fatalf("Len = %d, want 0", c.Len())
	}
}

func TestContentEncodingStoredExactly(t *testing.T) {
	// Origin serves a gzip body as-is; the cache must store those exact
	// bytes and record Content-Encoding for replay (no transparent
	// decompression by the Go transport).
	var gzBuf bytes.Buffer
	gzw := gzip.NewWriter(&gzBuf)
	plain := []byte("hello glb hello glb hello glb")
	if _, err := gzw.Write(plain); err != nil {
		t.Fatal(err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatal(err)
	}
	gzipped := gzBuf.Bytes()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Content-Type", "model/gltf-binary")
		_, _ = w.Write(gzipped)
	}))
	defer srv.Close()
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, got, hit := c.Get(url)
	if !hit {
		t.Fatal("Get miss")
	}
	if entry.ContentEncoding != "gzip" {
		t.Fatalf("ContentEncoding = %q, want gzip", entry.ContentEncoding)
	}
	if string(got) != string(gzipped) {
		t.Fatalf("stored body decompressed/altered: got %d bytes, want exact %d gzipped bytes", len(got), len(gzipped))
	}
}

func TestDownloadExistingCountsUpdated(t *testing.T) {
	body := []byte("v1")
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, false)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	for i := 0; i < 2; i++ {
		if _, err := c.Download(context.Background(), url); err != nil {
			t.Fatal(err)
		}
	}
	s := c.Snapshot()
	if s.DownloadedNew != 1 || s.Updated != 1 {
		t.Fatalf("stats=%+v want DownloadedNew=1 Updated=1", s)
	}
}

func TestDownloadOnceStoresReturnsAndSkipsSecondOriginRequest(t *testing.T) {
	body := []byte("download-once body")
	srv, requests, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"

	res, err := c.DownloadOnce(context.Background(), url)
	if err != nil || !res.Stored || string(res.Body) != string(body) {
		t.Fatalf("DownloadOnce stored=%v err=%v body=%q", res.Stored, err, res.Body)
	}
	sum := sha256.Sum256(body)
	if want := hex.EncodeToString(sum[:]); res.Entry.SHA256 != want {
		t.Fatalf("entry sha256 = %q, want %q", res.Entry.SHA256, want)
	}
	// Second call is served from the verified cache: no new origin GET.
	res2, err := c.DownloadOnce(context.Background(), url)
	if err != nil || !res2.Stored || string(res2.Body) != string(body) {
		t.Fatalf("second DownloadOnce stored=%v err=%v body=%q", res2.Stored, err, res2.Body)
	}
	if got := atomic.LoadInt64(requests); got != 1 {
		t.Fatalf("origin requests = %d, want 1", got)
	}
	if s := c.Snapshot(); s.DownloadedNew != 1 {
		t.Fatalf("stats = %+v, want DownloadedNew=1", s)
	}
}

func TestDownloadOnceConcurrentSingleflight(t *testing.T) {
	body := []byte("one shared download")
	var requests int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt64(&requests, 1)
		time.Sleep(200 * time.Millisecond) // hold the download open so callers overlap
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Content-Type", "model/gltf-binary")
		_, _ = w.Write(body)
	}))
	defer srv.Close()
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"

	const callers = 4
	results := make([]DownloadResult, callers)
	errs := make([]error, callers)
	var wg sync.WaitGroup
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = c.DownloadOnce(context.Background(), url)
		}(i)
	}
	wg.Wait()

	if got := atomic.LoadInt64(&requests); got != 1 {
		t.Fatalf("origin requests = %d, want exactly 1 (singleflight)", got)
	}
	for i := range results {
		if errs[i] != nil || !results[i].Stored || string(results[i].Body) != string(body) {
			t.Fatalf("caller %d: stored=%v err=%v body=%q", i, results[i].Stored, errs[i], results[i].Body)
		}
		if results[i].Entry.SHA256 != results[0].Entry.SHA256 {
			t.Fatalf("caller %d entry sha %q != caller 0 %q", i, results[i].Entry.SHA256, results[0].Entry.SHA256)
		}
	}
	if c.Len() != 1 {
		t.Fatalf("Len = %d, want 1", c.Len())
	}
}

func TestDownloadOnceNotCacheableAndUnreachable(t *testing.T) {
	// 404: not stored, no error (caller falls back to normal loading).
	srv404 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	defer srv404.Close()
	c404 := openTestCache(t, srv404.URL)
	res, err := c404.DownloadOnce(context.Background(), srv404.URL+"/a.glb")
	if err != nil || res.Stored {
		t.Fatalf("404 DownloadOnce stored=%v err=%v, want false/nil", res.Stored, err)
	}
	if c404.Len() != 0 {
		t.Fatalf("Len = %d, want 0", c404.Len())
	}

	// Unreachable origin: error (caller falls back to normal loading).
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": []byte("x")}, false)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	srv.Close()
	res, err = c.DownloadOnce(context.Background(), url)
	if err == nil || res.Stored {
		t.Fatalf("unreachable DownloadOnce stored=%v err=%v, want error", res.Stored, err)
	}
}

func TestDownloadSendsNoGzipAcceptEncoding(t *testing.T) {
	// The default cache transport has DisableCompression, so it must not
	// ask for gzip: the origin answers identity and the stored body is
	// identity-encoded with no Content-Encoding recorded for replay.
	var mu sync.Mutex
	var acceptEncoding string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		acceptEncoding = r.Header.Get("Accept-Encoding")
		mu.Unlock()
		w.Header().Set("Content-Type", "model/gltf-binary")
		_, _ = w.Write([]byte("identity body"))
	}))
	defer srv.Close()
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	res, err := c.DownloadOnce(context.Background(), url)
	if err != nil || !res.Stored {
		t.Fatalf("DownloadOnce stored=%v err=%v", res.Stored, err)
	}
	mu.Lock()
	ae := acceptEncoding
	mu.Unlock()
	if strings.Contains(ae, "gzip") {
		t.Fatalf("cache download sent Accept-Encoding %q, want no gzip (identity)", ae)
	}
	if res.Entry.ContentEncoding != "" {
		t.Fatalf("ContentEncoding = %q, want identity (empty)", res.Entry.ContentEncoding)
	}
	if string(res.Body) != "identity body" {
		t.Fatalf("body = %q", res.Body)
	}
}

func TestRevalidateHungOriginServesCachedOnTimeout(t *testing.T) {
	body := []byte("cached copy")
	var hang atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hang.Load() {
			<-r.Context().Done() // hung origin: never responds
			return
		}
		w.Header().Set("ETag", `"v1"`)
		_, _ = w.Write(body)
	}))
	defer srv.Close()
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, cached, hit := c.Get(url)
	if !hit {
		t.Fatal("Get miss")
	}
	hang.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	res, err := c.Revalidate(ctx, url, entry, cached)
	if err != nil {
		t.Fatal(err)
	}
	if res.Outcome != ServedCachedOriginUnreachable || string(res.Body) != string(body) {
		t.Fatalf("outcome=%v body=%q, want verified cached copy served", res.Outcome, res.Body)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("hung revalidation took %v, want bounded by ctx timeout", elapsed)
	}
}
