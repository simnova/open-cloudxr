package assetcache

import (
	"context"
	"io"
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

// Entry-only APIs used by the loopback serving path: streaming
// verification (no whole-body load), sha-indexed lookup and safe blob
// resolution for the loopback asset server.

func TestGetEntryVerifiesAndCountsLikeGet(t *testing.T) {
	body := []byte("entry-only body")
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, hit := c.GetEntry(url)
	if !hit {
		t.Fatal("GetEntry after Download: miss")
	}
	if entry.Bytes != int64(len(body)) || entry.SHA256 == "" {
		t.Fatalf("entry = %+v", entry)
	}
	if s := c.Snapshot(); s.Hits != 1 || s.Misses != 0 {
		t.Fatalf("stats = %+v, want Hits=1 Misses=0 like Get", s)
	}
	if _, hit := c.GetEntry(srv.URL + "/absent.glb"); hit {
		t.Fatal("GetEntry of absent URL: hit, want miss")
	}
	if s := c.Snapshot(); s.Misses != 1 {
		t.Fatalf("Misses = %d, want 1", s.Misses)
	}
}

func TestGetEntryCorruptBlobIsMissAndRemoved(t *testing.T) {
	body := []byte("good bytes here")
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, _, _ := c.Get(url)
	blob := filepath.Join(c.Dir(), entry.File)
	// Same-size tamper: only the sha256 check can catch this.
	tampered := []byte("good bytes HERF")
	if len(tampered) != len(body) {
		t.Fatalf("test bug: tamper len %d != body len %d", len(tampered), len(body))
	}
	if err := os.WriteFile(blob, tampered, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := c.VerifyEntry(entry); err == nil {
		t.Fatal("VerifyEntry accepted a same-size tampered blob")
	}
	if _, hit := c.GetEntry(url); hit {
		t.Fatal("GetEntry of corrupted blob: hit, want miss")
	}
	if c.Len() != 0 {
		t.Fatalf("Len = %d, want 0 (corrupt entry removed)", c.Len())
	}
	if s := c.Snapshot(); s.IntegrityFailures != 1 {
		t.Fatalf("IntegrityFailures = %d, want 1", s.IntegrityFailures)
	}
}

func TestDownloadOnceEntrySingleflightAndSkip(t *testing.T) {
	body := []byte("shared entry body")
	srv, count, _ := assetServer(t, map[string][]byte{"/shared.glb": body}, true)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/shared.glb"

	// Concurrent entry downloads share one origin request (the test
	// origin has no delay, so overlap is not guaranteed; the sequential
	// checks below still pin exactly-one-download semantics).
	var wg sync.WaitGroup
	results := make(chan bool, 4)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, stored, err := c.DownloadOnceEntry(context.Background(), url)
			results <- err == nil && stored
		}()
	}
	wg.Wait()
	close(results)
	for ok := range results {
		if !ok {
			t.Fatal("DownloadOnceEntry: stored=false or error")
		}
	}
	if got := atomic.LoadInt64(count); got != 1 {
		t.Fatalf("origin requests = %d, want exactly 1", got)
	}
	// A later caller is a cache hit with no new origin request.
	entry, stored, err := c.DownloadOnceEntry(context.Background(), url)
	if err != nil || !stored || entry.URL != url {
		t.Fatalf("DownloadOnceEntry (cached) entry=%+v stored=%v err=%v", entry, stored, err)
	}
	if got := atomic.LoadInt64(count); got != 1 {
		t.Fatalf("origin requests after cache hit = %d, want still 1", got)
	}
}

func TestRevalidateEntryUnchangedUpdatedAndFallback(t *testing.T) {
	bodyV1 := []byte("version one body")
	bodies := map[string][]byte{"/a.glb": bodyV1}
	srv, _, _ := assetServer(t, bodies, true)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, hit := c.GetEntry(url)
	if !hit {
		t.Fatal("GetEntry: miss")
	}

	// 304 (conditional server): unchanged, same entry, no body returned.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	res, err := c.RevalidateEntry(ctx, url, entry)
	cancel()
	if err != nil || res.Outcome != ServedUnchanged || res.Entry.SHA256 != entry.SHA256 {
		t.Fatalf("304 revalidate = %+v err=%v", res, err)
	}
	if res.Body != nil {
		t.Fatalf("RevalidateEntry returned a body (%d bytes), want nil", len(res.Body))
	}

	// Changed 200 without validators matching (new ETag would be needed;
	// assetServer always sends "v1", so drop conditional handling by
	// using a fresh unconditional server is overkill — instead point
	// RevalidateEntry at a changed body via a new entry with empty ETag
	// so the origin answers 200 with the new bytes).
	bodies["/a.glb"] = []byte("version two body!!")
	entryNoETag := entry
	entryNoETag.ETag = ""
	ctx, cancel = context.WithTimeout(context.Background(), 5*time.Second)
	res, err = c.RevalidateEntry(ctx, url, entryNoETag)
	cancel()
	if err != nil || res.Outcome != ServedUpdated {
		t.Fatalf("changed revalidate = %+v err=%v, want ServedUpdated", res, err)
	}
	if res.Entry.SHA256 == entry.SHA256 {
		t.Fatal("changed revalidate kept the old sha")
	}
	if _, got, hit := c.Get(url); !hit || string(got) != "version two body!!" {
		t.Fatalf("Get after update hit=%v body=%q", hit, got)
	}

	// 404: falls back to network (entry-only variant agrees).
	delete(bodies, "/a.glb")
	ctx, cancel = context.WithTimeout(context.Background(), 5*time.Second)
	res, err = c.RevalidateEntry(ctx, url, res.Entry)
	cancel()
	if err != nil || res.Outcome != FallbackToNetwork {
		t.Fatalf("404 revalidate = %+v err=%v, want FallbackToNetwork", res, err)
	}
}

func TestEntryBySHA256AndBlobPath(t *testing.T) {
	body := []byte("addressable blob")
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	entry := seedViaDownload(t, c, url)

	bySHA, ok := c.EntryBySHA256(entry.SHA256)
	if !ok || bySHA.URL != url || bySHA.SHA256 != entry.SHA256 {
		t.Fatalf("EntryBySHA256 = %+v ok=%v", bySHA, ok)
	}
	// Case-insensitive, and the returned Headers map is a copy.
	if upper, upperOK := c.EntryBySHA256(strings.ToUpper(entry.SHA256)); !upperOK || upper.SHA256 != entry.SHA256 {
		t.Fatalf("EntryBySHA256(upper) = %+v ok=%v", upper, upperOK)
	}
	if _, unknownOK := c.EntryBySHA256(strings.Repeat("0", 64)); unknownOK {
		t.Fatal("EntryBySHA256(unknown): hit, want miss")
	}
	if _, traversalOK := c.EntryBySHA256("../../etc/passwd"); traversalOK {
		t.Fatal("EntryBySHA256(traversal): hit, want miss")
	}

	p, ok := c.BlobPath(entry)
	if !ok {
		t.Fatal("BlobPath(valid entry): not ok")
	}
	if filepath.Dir(p) != c.Dir() {
		t.Fatalf("BlobPath = %q, want inside cache dir %q", p, c.Dir())
	}
	// Traversal and mismatched entries never resolve.
	bad := entry
	bad.File = "../index.json"
	if _, ok := c.BlobPath(bad); ok {
		t.Fatal("BlobPath(traversal File): ok, want reject")
	}
	bad = entry
	bad.SHA256 = strings.Repeat("0", 64)
	if _, ok := c.BlobPath(bad); ok {
		t.Fatal("BlobPath(File != SHA256): ok, want reject")
	}
	bad = entry
	bad.Bytes = entry.Bytes + 1
	if _, ok := c.BlobPath(bad); ok {
		t.Fatal("BlobPath(size mismatch): ok, want reject")
	}
	// Missing file never resolves.
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if _, ok := c.BlobPath(entry); ok {
		t.Fatal("BlobPath(missing file): ok, want reject")
	}
}

func TestOpenBlob(t *testing.T) {
	body := []byte("openblob confined body")
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	c := openTestCache(t, srv.URL)
	entry := seedViaDownload(t, c, srv.URL+"/a.glb")

	// A valid entry opens and reads back byte-for-byte.
	f, ok := c.OpenBlob(entry)
	if !ok || f == nil {
		t.Fatal("OpenBlob(valid entry): not ok, want open file")
	}
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || fi.Size() != entry.Bytes {
		t.Fatalf("OpenBlob(valid entry) Stat = %+v err=%v, want regular file of %d bytes", fi, err, entry.Bytes)
	}
	got, err := io.ReadAll(f)
	if cerr := f.Close(); err != nil || cerr != nil {
		t.Fatalf("OpenBlob(valid entry) read err=%v close err=%v", err, cerr)
	}
	if string(got) != string(body) {
		t.Fatalf("OpenBlob(valid entry) body = %q, want %q", got, body)
	}

	// Name, name/sha and size validation reject without opening.
	bads := []struct {
		name   string
		mutate func(*Entry)
	}{
		{"non-hex name", func(e *Entry) { e.File = strings.Repeat("z", 64) }},
		{"traversal name", func(e *Entry) { e.File = "../index.json" }},
		{"sha mismatch", func(e *Entry) { e.SHA256 = strings.Repeat("0", 64) }},
		{"file mismatch", func(e *Entry) { e.File = strings.Repeat("0", 64) }},
		{"size mismatch", func(e *Entry) { e.Bytes++ }},
	}
	for _, tc := range bads {
		bad := entry
		tc.mutate(&bad)
		if f, ok := c.OpenBlob(bad); ok {
			_ = f.Close()
			t.Fatalf("OpenBlob(%s): ok, want reject", tc.name)
		} else if f != nil {
			t.Fatalf("OpenBlob(%s): file = %v on reject, want nil", tc.name, f)
		}
	}

	// A symlink inside the cache dir pointing outside it is not
	// followed, even when the outside target has exactly the right
	// size (os.OpenInRoot refuses escaping symlinks).
	outside := filepath.Join(t.TempDir(), "outside.bin")
	if err := os.WriteFile(outside, body, 0o600); err != nil {
		t.Fatal(err)
	}
	blob := filepath.Join(c.Dir(), entry.File)
	if err := os.Remove(blob); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, blob); err != nil {
		t.Skipf("symlink unavailable in this environment: %v", err)
	}
	if f, ok := c.OpenBlob(entry); ok {
		_ = f.Close()
		t.Fatal("OpenBlob(symlink to outside cache dir): ok, want reject (symlink not followed)")
	}
}

func TestEntryByURLExactKeyIncludingQuery(t *testing.T) {
	body := []byte("query keyed body")
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb?v=2"
	entry := seedViaDownload(t, c, url)

	// The index key is the full stored URL string: the exact URL
	// (query included) hits; the same path without the query, or with
	// a different one, misses. This is the lookup the loopback asset
	// server performs on its reconstructed URL.
	byURL, ok := c.EntryByURL(url)
	if !ok || byURL.URL != url || byURL.SHA256 != entry.SHA256 {
		t.Fatalf("EntryByURL(exact) = %+v ok=%v", byURL, ok)
	}
	if _, ok := c.EntryByURL(srv.URL + "/a.glb"); ok {
		t.Fatal("EntryByURL(no query): hit, want miss (keys are exact)")
	}
	if _, ok := c.EntryByURL(srv.URL + "/a.glb?v=3"); ok {
		t.Fatal("EntryByURL(other query): hit, want miss")
	}
	if _, ok := c.EntryByURL(""); ok {
		t.Fatal("EntryByURL(empty): hit, want miss")
	}
	// No hit/miss stats side effects (unlike Get/GetEntry).
	if s := c.Snapshot(); s.Hits != 1 || s.Misses != 0 {
		t.Fatalf("stats after EntryByURL = %+v, want unchanged (seed GetEntry only)", s)
	}
}

func TestValidityStampsVerifiedAndRevalidated(t *testing.T) {
	body := []byte("stamped body bytes")
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	entry := seedViaDownload(t, c, url)

	// Store sets both stamps: just-stored is verified and revalidated.
	if !c.RecentlyVerified(url, entry.SHA256, time.Minute) {
		t.Fatal("RecentlyVerified after store = false, want true")
	}
	if !c.RecentlyRevalidated(url, entry.SHA256, time.Minute) {
		t.Fatal("RecentlyRevalidated after store = false, want true")
	}
	// A stamp for a different blob, and a non-positive window, never count.
	if c.RecentlyVerified(url, strings.Repeat("0", 64), time.Minute) {
		t.Fatal("RecentlyVerified for foreign sha = true, want false")
	}
	if c.RecentlyVerified(url, entry.SHA256, 0) || c.RecentlyRevalidated(url, entry.SHA256, -time.Second) {
		t.Fatal("non-positive window reported fresh, want false")
	}

	// Backdate only the revalidation stamp: verified stays fresh on its
	// own clock, revalidation freshness follows its own stamp.
	c.mu.Lock()
	stamp := c.validated[url]
	stamp.revalidatedAt = time.Now().Add(-time.Hour)
	c.validated[url] = stamp
	c.mu.Unlock()
	if !c.RecentlyVerified(url, entry.SHA256, time.Minute) {
		t.Fatal("RecentlyVerified after revalidated backdate = false, want true")
	}
	if c.RecentlyRevalidated(url, entry.SHA256, time.Minute) {
		t.Fatal("RecentlyRevalidated(backdated) = true, want false within 1m")
	}
	if !c.RecentlyRevalidated(url, entry.SHA256, 2*time.Hour) {
		t.Fatal("RecentlyRevalidated(backdated) = false, want true within 2h")
	}

	// A 304 revalidation refreshes only the revalidated stamp.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	res, err := c.RevalidateEntry(ctx, url, entry)
	cancel()
	if err != nil || res.Outcome != ServedUnchanged {
		t.Fatalf("RevalidateEntry = %+v err=%v, want ServedUnchanged", res, err)
	}
	if !c.RecentlyRevalidated(url, entry.SHA256, time.Minute) {
		t.Fatal("RecentlyRevalidated after 304 = false, want true")
	}

	// VerifiedEntry refreshes the verified stamp on success...
	c.mu.Lock()
	stamp = c.validated[url]
	stamp.verifiedAt = time.Now().Add(-time.Hour)
	c.validated[url] = stamp
	c.mu.Unlock()
	if c.RecentlyVerified(url, entry.SHA256, time.Minute) {
		t.Fatal("RecentlyVerified(backdated) = true, want false")
	}
	if _, ok := c.VerifiedEntry(url); !ok {
		t.Fatal("VerifiedEntry healthy blob: miss, want hit")
	}
	if !c.RecentlyVerified(url, entry.SHA256, time.Minute) {
		t.Fatal("RecentlyVerified after VerifiedEntry = false, want true")
	}

	// ...and a corrupt blob is deleted together with its stamps.
	blob := filepath.Join(c.Dir(), entry.File)
	tampered := []byte("stamped body BYTES")
	if len(tampered) != len(body) {
		t.Fatalf("test bug: tamper len %d != body len %d", len(tampered), len(body))
	}
	if err := os.WriteFile(blob, tampered, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, ok := c.VerifiedEntry(url); ok {
		t.Fatal("VerifiedEntry corrupt blob: hit, want miss")
	}
	if c.Len() != 0 {
		t.Fatalf("Len = %d, want 0 (corrupt entry removed)", c.Len())
	}
	if c.RecentlyVerified(url, entry.SHA256, time.Hour) || c.RecentlyRevalidated(url, entry.SHA256, time.Hour) {
		t.Fatal("stamps survived corrupt-entry deletion, want gone")
	}
}

func TestRevalidateEntryConcurrentCoalesces(t *testing.T) {
	body := []byte("coalesced revalidation")
	var requests int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt64(&requests, 1)
		time.Sleep(250 * time.Millisecond) // hold open so callers overlap
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Content-Type", "model/gltf-binary")
		if r.Header.Get("If-None-Match") == `"v1"` {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		_, _ = w.Write(body)
	}))
	t.Cleanup(srv.Close)
	c := openTestCache(t, srv.URL)
	url := srv.URL + "/a.glb"
	entry := seedViaDownload(t, c, url)
	atomic.StoreInt64(&requests, 0)

	const callers = 4
	results := make([]RevalidateResult, callers)
	errs := make([]error, callers)
	var wg sync.WaitGroup
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			results[i], errs[i] = c.RevalidateEntry(ctx, url, entry)
		}(i)
	}
	wg.Wait()

	if got := atomic.LoadInt64(&requests); got != 1 {
		t.Fatalf("origin requests = %d, want exactly 1 (coalesced)", got)
	}
	for i := range results {
		if errs[i] != nil || results[i].Outcome != ServedUnchanged || results[i].Entry.SHA256 != entry.SHA256 {
			t.Fatalf("caller %d: outcome=%v err=%v entry=%+v, want shared ServedUnchanged", i, results[i].Outcome, errs[i], results[i].Entry)
		}
	}
	if s := c.Snapshot(); s.Revalidated != 1 {
		t.Fatalf("Revalidated = %d, want 1 (leader only)", s.Revalidated)
	}
}

func seedViaDownload(t *testing.T, c *Cache, url string) Entry {
	t.Helper()
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	entry, hit := c.GetEntry(url)
	if !hit {
		t.Fatalf("GetEntry(%s): miss after Download", url)
	}
	return entry
}
