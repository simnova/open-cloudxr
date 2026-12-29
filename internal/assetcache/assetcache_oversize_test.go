package assetcache

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func oversizeBody(b byte, n int) []byte {
	return []byte(strings.Repeat(string(b), n))
}

func assertNoPartFiles(t *testing.T, c *Cache) {
	t.Helper()
	parts, err := filepath.Glob(filepath.Join(c.Dir(), "*.part"))
	if err != nil {
		t.Fatal(err)
	}
	if len(parts) != 0 {
		t.Fatalf("leftover .part files: %v", parts)
	}
}

func assertOversizeStatsUnchanged(t *testing.T, before, after Stats) {
	t.Helper()
	if after.DownloadedNew != before.DownloadedNew || after.Updated != before.Updated || after.BytesDownloaded != before.BytesDownloaded {
		t.Fatalf("oversize body counted in stats: before=%+v after=%+v, want DownloadedNew/Updated/BytesDownloaded unchanged", before, after)
	}
}

// Main regression: one over-cap GLB must not wipe the whole cache.
func TestOversizeDownloadOnceLeavesOtherEntries(t *testing.T) {
	bodies := map[string][]byte{
		"/a.glb":   oversizeBody('a', 100),
		"/b.glb":   oversizeBody('b', 100),
		"/c.glb":   oversizeBody('c', 100),
		"/big.glb": oversizeBody('x', 5000),
	}
	srv, _, _ := assetServer(t, bodies, true)
	c, openErr := Open(t.TempDir(), srv.URL, Options{MaxBytes: 1000})
	if openErr != nil {
		t.Fatal(openErr)
	}
	for _, p := range []string{"/a.glb", "/b.glb", "/c.glb"} {
		res, err := c.DownloadOnce(context.Background(), srv.URL+p)
		if err != nil || !res.Stored {
			t.Fatalf("seed DownloadOnce(%s) stored=%v err=%v", p, res.Stored, err)
		}
	}
	if c.Len() != 3 {
		t.Fatalf("seed Len = %d, want 3", c.Len())
	}
	before := c.Snapshot()

	res, err := c.DownloadOnce(context.Background(), srv.URL+"/big.glb")
	if err != nil {
		t.Fatalf("DownloadOnce(oversize) err = %v, want nil (fallback to network)", err)
	}
	if res.Stored {
		t.Fatal("DownloadOnce(oversize) stored=true, want false")
	}
	if res.Body != nil {
		t.Fatalf("DownloadOnce(oversize) Body = %d bytes, want nil", len(res.Body))
	}
	assertOversizeStatsUnchanged(t, before, c.Snapshot())
	if c.Len() != 3 {
		t.Fatalf("Len after oversize = %d, want 3 (other entries must survive)", c.Len())
	}
	if c.TotalBytes() != 300 {
		t.Fatalf("TotalBytes after oversize = %d, want 300", c.TotalBytes())
	}
	if _, ok := c.EntryByURL(srv.URL + "/big.glb"); ok {
		t.Fatal("oversize entry was indexed")
	}
	assertNoPartFiles(t, c)
	for _, p := range []string{"/a.glb", "/b.glb", "/c.glb"} {
		_, got, hit := c.Get(srv.URL + p)
		if !hit || string(got) != string(bodies[p]) {
			t.Fatalf("Get(%s) after oversize hit=%v, want surviving entry", p, hit)
		}
	}
}

func TestOversizeDownloadAndDownloadOnceEntryLeaveOthers(t *testing.T) {
	bodies := map[string][]byte{
		"/a.glb":   oversizeBody('a', 100),
		"/b.glb":   oversizeBody('b', 100),
		"/big.glb": oversizeBody('x', 5000),
	}
	srv, _, _ := assetServer(t, bodies, true)
	c, openErr := Open(t.TempDir(), srv.URL, Options{MaxBytes: 1000})
	if openErr != nil {
		t.Fatal(openErr)
	}
	for _, p := range []string{"/a.glb", "/b.glb"} {
		stored, err := c.Download(context.Background(), srv.URL+p)
		if err != nil || !stored {
			t.Fatalf("seed Download(%s) stored=%v err=%v", p, stored, err)
		}
	}
	before := c.Snapshot()

	stored, err := c.Download(context.Background(), srv.URL+"/big.glb")
	if err != nil || stored {
		t.Fatalf("Download(oversize) stored=%v err=%v, want false/nil", stored, err)
	}
	assertOversizeStatsUnchanged(t, before, c.Snapshot())
	if c.Len() != 2 {
		t.Fatalf("Len after Download(oversize) = %d, want 2", c.Len())
	}

	entry, stored, err := c.DownloadOnceEntry(context.Background(), srv.URL+"/big.glb")
	if err != nil || stored {
		t.Fatalf("DownloadOnceEntry(oversize) stored=%v err=%v entry=%+v, want false/nil", stored, err, entry)
	}
	assertOversizeStatsUnchanged(t, before, c.Snapshot())
	if c.Len() != 2 {
		t.Fatalf("Len after DownloadOnceEntry(oversize) = %d, want 2", c.Len())
	}
	assertNoPartFiles(t, c)
	for _, p := range []string{"/a.glb", "/b.glb"} {
		if _, _, hit := c.Get(srv.URL + p); !hit {
			t.Fatalf("Get(%s) after oversize attempts: miss, want hit", p)
		}
	}
}

func TestOversizeDownloadExistingURLPreservesCachedEntry(t *testing.T) {
	bodies := map[string][]byte{
		"/a.glb": oversizeBody('a', 100),
		"/b.glb": oversizeBody('b', 100),
	}
	srv, _, _ := assetServer(t, bodies, true)
	c, openErr := Open(t.TempDir(), srv.URL, Options{MaxBytes: 1000})
	if openErr != nil {
		t.Fatal(openErr)
	}
	for _, p := range []string{"/a.glb", "/b.glb"} {
		if stored, err := c.Download(context.Background(), srv.URL+p); err != nil || !stored {
			t.Fatalf("seed Download(%s) stored=%v err=%v", p, stored, err)
		}
	}
	// Origin now serves an over-cap replacement for an already-cached URL.
	bodies["/a.glb"] = oversizeBody('x', 5000)
	before := c.Snapshot()

	stored, err := c.Download(context.Background(), srv.URL+"/a.glb")
	if err != nil || stored {
		t.Fatalf("Download(oversize replacement) stored=%v err=%v, want false/nil", stored, err)
	}
	assertOversizeStatsUnchanged(t, before, c.Snapshot())
	if c.Len() != 2 {
		t.Fatalf("Len = %d, want 2", c.Len())
	}
	assertNoPartFiles(t, c)
	if _, got, hit := c.Get(srv.URL + "/a.glb"); !hit || string(got) != string(oversizeBody('a', 100)) {
		t.Fatalf("cached /a.glb after oversize Download hit=%v body=%q, want original entry preserved", hit, got)
	}
}

func TestOversizeChunkedBodySkipped(t *testing.T) {
	// Flush early so the response is chunked (no Content-Length): the
	// streaming cap, not a header check, must reject the big body.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Content-Type", "model/gltf-binary")
		flusher, _ := w.(http.Flusher)
		if r.URL.Path == "/big.glb" {
			_, _ = w.Write(oversizeBody('x', 100))
			if flusher != nil {
				flusher.Flush()
			}
			for i := 0; i < 49; i++ {
				_, _ = w.Write(oversizeBody('x', 100))
			}
			return
		}
		_, _ = w.Write(oversizeBody('a', 100))
	}))
	defer srv.Close()

	c, openErr := Open(t.TempDir(), srv.URL, Options{MaxBytes: 1000})
	if openErr != nil {
		t.Fatal(openErr)
	}
	if stored, err := c.Download(context.Background(), srv.URL+"/a.glb"); err != nil || !stored {
		t.Fatalf("seed Download stored=%v err=%v", stored, err)
	}
	before := c.Snapshot()

	stored, err := c.Download(context.Background(), srv.URL+"/big.glb")
	if err != nil || stored {
		t.Fatalf("Download(chunked oversize) stored=%v err=%v, want false/nil", stored, err)
	}
	assertOversizeStatsUnchanged(t, before, c.Snapshot())
	if c.Len() != 1 {
		t.Fatalf("Len after chunked oversize = %d, want 1", c.Len())
	}
	assertNoPartFiles(t, c)
	if _, _, hit := c.Get(srv.URL + "/a.glb"); !hit {
		t.Fatal("seeded /a.glb evicted by chunked oversize body")
	}

	res, err := c.DownloadOnce(context.Background(), srv.URL+"/big.glb")
	if err != nil || res.Stored {
		t.Fatalf("DownloadOnce(chunked oversize) stored=%v err=%v, want false/nil", res.Stored, err)
	}
	assertOversizeStatsUnchanged(t, before, c.Snapshot())
	if c.Len() != 1 {
		t.Fatalf("Len after DownloadOnce(chunked oversize) = %d, want 1", c.Len())
	}
	assertNoPartFiles(t, c)
}

func TestExactlyMaxBytesStored(t *testing.T) {
	body := oversizeBody('e', 1000)
	srv, _, _ := assetServer(t, map[string][]byte{"/exact.glb": body}, true)
	c, openErr := Open(t.TempDir(), srv.URL, Options{MaxBytes: 1000})
	if openErr != nil {
		t.Fatal(openErr)
	}
	res, err := c.DownloadOnce(context.Background(), srv.URL+"/exact.glb")
	if err != nil || !res.Stored || string(res.Body) != string(body) {
		t.Fatalf("DownloadOnce(exactly MaxBytes) stored=%v err=%v bodyLen=%d, want stored", res.Stored, err, len(res.Body))
	}
	if c.Len() != 1 || c.TotalBytes() != 1000 {
		t.Fatalf("Len=%d TotalBytes=%d, want 1/1000", c.Len(), c.TotalBytes())
	}
	if s := c.Snapshot(); s.DownloadedNew != 1 || s.BytesDownloaded != 1000 {
		t.Fatalf("stats = %+v, want DownloadedNew=1 BytesDownloaded=1000", s)
	}
	if _, got, hit := c.Get(srv.URL + "/exact.glb"); !hit || string(got) != string(body) {
		t.Fatalf("Get(exact) hit=%v, want hit", hit)
	}
}

func TestRevalidateGrownPastCapFallsBackAndDropsOnlyThatEntry(t *testing.T) {
	bodies := map[string][]byte{
		"/a.glb": oversizeBody('a', 100),
		"/b.glb": oversizeBody('b', 100),
	}
	// conditional=false: the origin always answers 200 with the current body.
	srv, _, _ := assetServer(t, bodies, false)
	c, openErr := Open(t.TempDir(), srv.URL, Options{MaxBytes: 1000})
	if openErr != nil {
		t.Fatal(openErr)
	}
	for _, p := range []string{"/a.glb", "/b.glb"} {
		if stored, err := c.Download(context.Background(), srv.URL+p); err != nil || !stored {
			t.Fatalf("seed Download(%s) stored=%v err=%v", p, stored, err)
		}
	}
	entryA, cachedA, hit := c.Get(srv.URL + "/a.glb")
	if !hit {
		t.Fatal("Get(/a.glb) miss after seed")
	}
	blobA := filepath.Join(c.Dir(), entryA.File)
	before := c.Snapshot()

	bodies["/a.glb"] = oversizeBody('x', 5000)
	res, err := c.Revalidate(context.Background(), srv.URL+"/a.glb", entryA, cachedA)
	if err != nil {
		t.Fatalf("Revalidate(oversize) err = %v, want nil", err)
	}
	if res.Outcome != FallbackToNetwork {
		t.Fatalf("Revalidate(oversize) outcome = %v, want FallbackToNetwork", res.Outcome)
	}
	assertOversizeStatsUnchanged(t, before, c.Snapshot())
	if c.Snapshot().Revalidated != before.Revalidated {
		t.Fatalf("Revalidated changed on oversize revalidate: before=%+v after=%+v", before, c.Snapshot())
	}
	if _, ok := c.EntryByURL(srv.URL + "/a.glb"); ok {
		t.Fatal("stale /a.glb entry still indexed after oversize revalidation")
	}
	if c.Len() != 1 {
		t.Fatalf("Len = %d, want 1 (only /b.glb survives)", c.Len())
	}
	if _, err := os.Stat(blobA); !os.IsNotExist(err) {
		t.Fatalf("dropped /a.glb blob stat err = %v, want not-exist (unreferenced)", err)
	}
	assertNoPartFiles(t, c)
	if _, got, hit := c.Get(srv.URL + "/b.glb"); !hit || string(got) != string(bodies["/b.glb"]) {
		t.Fatalf("Get(/b.glb) hit=%v, want surviving entry", hit)
	}
}

func TestRevalidateEntryGrownPastCapSharedBlobSurvives(t *testing.T) {
	shared := oversizeBody('s', 100)
	bodies := map[string][]byte{
		"/a.glb":     shared,
		"/alias.glb": shared, // identical bytes: same content-addressed blob
	}
	srv, _, _ := assetServer(t, bodies, false)
	c, openErr := Open(t.TempDir(), srv.URL, Options{MaxBytes: 1000})
	if openErr != nil {
		t.Fatal(openErr)
	}
	for _, p := range []string{"/a.glb", "/alias.glb"} {
		if stored, err := c.Download(context.Background(), srv.URL+p); err != nil || !stored {
			t.Fatalf("seed Download(%s) stored=%v err=%v", p, stored, err)
		}
	}
	entryA, hit := c.GetEntry(srv.URL + "/a.glb")
	if !hit {
		t.Fatal("GetEntry(/a.glb) miss after seed")
	}
	aliasEntry, ok := c.EntryByURL(srv.URL + "/alias.glb")
	if !ok || aliasEntry.File != entryA.File {
		t.Fatalf("seed alias entry = %+v ok=%v, want same blob as /a.glb %+v", aliasEntry, ok, entryA)
	}
	before := c.Snapshot()

	bodies["/a.glb"] = oversizeBody('x', 5000)
	res, err := c.RevalidateEntry(context.Background(), srv.URL+"/a.glb", entryA)
	if err != nil {
		t.Fatalf("RevalidateEntry(oversize) err = %v, want nil", err)
	}
	if res.Outcome != FallbackToNetwork {
		t.Fatalf("RevalidateEntry(oversize) outcome = %v, want FallbackToNetwork", res.Outcome)
	}
	assertOversizeStatsUnchanged(t, before, c.Snapshot())
	if _, ok := c.EntryByURL(srv.URL + "/a.glb"); ok {
		t.Fatal("stale /a.glb entry still indexed")
	}
	if c.Len() != 1 {
		t.Fatalf("Len = %d, want 1 (alias survives)", c.Len())
	}
	if _, err := os.Stat(filepath.Join(c.Dir(), aliasEntry.File)); err != nil {
		t.Fatalf("shared blob removed while alias still references it: %v", err)
	}
	assertNoPartFiles(t, c)
	if _, got, hit := c.Get(srv.URL + "/alias.glb"); !hit || string(got) != string(shared) {
		t.Fatalf("Get(/alias.glb) hit=%v, want shared blob still served", hit)
	}
}

func TestNormalLRUEvictionUnchangedForInCapBodies(t *testing.T) {
	bodies := map[string][]byte{
		"/a.glb": oversizeBody('a', 100),
		"/b.glb": oversizeBody('b', 100),
		"/c.glb": oversizeBody('c', 100),
	}
	srv, _, _ := assetServer(t, bodies, true)
	c, openErr := Open(t.TempDir(), srv.URL, Options{MaxBytes: 250}) // fits two 100B blobs
	if openErr != nil {
		t.Fatal(openErr)
	}
	for _, p := range []string{"/a.glb", "/b.glb"} {
		if stored, err := c.Download(context.Background(), srv.URL+p); err != nil || !stored {
			t.Fatalf("seed Download(%s) stored=%v err=%v", p, stored, err)
		}
	}
	// Touch /a.glb so /b.glb becomes LRU, then store /c.glb.
	if _, _, hit := c.Get(srv.URL + "/a.glb"); !hit {
		t.Fatal("touch Get(/a.glb) miss")
	}
	time.Sleep(2 * time.Millisecond)
	if stored, err := c.Download(context.Background(), srv.URL+"/c.glb"); err != nil || !stored {
		t.Fatalf("Download(/c.glb) stored=%v err=%v", stored, err)
	}
	if _, _, hit := c.Get(srv.URL + "/b.glb"); hit {
		t.Fatal("/b.glb (LRU) should have been evicted for in-cap /c.glb")
	}
	if _, _, hit := c.Get(srv.URL + "/a.glb"); !hit {
		t.Fatal("/a.glb (recently used) should still be cached")
	}
	if _, _, hit := c.Get(srv.URL + "/c.glb"); !hit {
		t.Fatal("/c.glb should be cached")
	}
	if c.TotalBytes() > 250 {
		t.Fatalf("TotalBytes = %d exceeds cap 250", c.TotalBytes())
	}
}
