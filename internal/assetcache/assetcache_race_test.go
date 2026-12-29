package assetcache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Concurrent Put/Get/Stat/Open exercise for the asset cache, meant to run
// under `go test -race`: many goroutines hammer one Cache instance with
// overlapping keys (a single hot URL every worker writes and reads) and
// distinct per-worker keys, mixing DownloadOnce (put), Get/GetEntry
// (verified reads), OpenBlob/VerifyEntry (streaming reads), EntryByURL /
// EntryBySHA256 / Len / TotalBytes / Snapshot (stat-style reads) and
// RevalidateEntry. Invariants: every hit returns exactly the origin body
// for that URL, no integrity failure is ever recorded, no *.part/*.tmp
// file leaks, and a reopened cache verifies every surviving entry.

func raceBody(seed string, size int) []byte {
	var b strings.Builder
	for b.Len() < size {
		b.WriteString(seed)
	}
	return []byte(b.String()[:size])
}

func raceExpected(srvURL string, bodies map[string][]byte) map[string][]byte {
	expected := make(map[string][]byte, len(bodies))
	for p, body := range bodies {
		expected[srvURL+p] = body
	}
	return expected
}

func assertNoLeakedTempFiles(t *testing.T, c *Cache) {
	t.Helper()
	entries, err := os.ReadDir(c.Dir())
	if err != nil {
		t.Fatalf("ReadDir cache dir: %v", err)
	}
	for _, en := range entries {
		name := en.Name()
		if strings.HasSuffix(name, ".part") || strings.HasSuffix(name, ".tmp") {
			t.Errorf("leaked temp file %q in cache dir", name)
		}
	}
}

// assertAllEntriesVerify is a quiescent-state check: every entry still in
// the index must stream-verify and Get back exactly the expected body.
func assertAllEntriesVerify(t *testing.T, c *Cache, expected map[string][]byte) {
	t.Helper()
	for url, want := range expected {
		entry, ok := c.EntryByURL(url)
		if !ok {
			continue
		}
		if err := c.VerifyEntry(entry); err != nil {
			t.Errorf("VerifyEntry(%q): %v", url, err)
		}
		if _, got, hit := c.Get(url); !hit || string(got) != string(want) {
			t.Errorf("Get(%q) hit=%v body=%q, want %q", url, hit, got, want)
		}
	}
}

func TestConcurrentPutGetStatOpenBlobRace(t *testing.T) {
	const (
		workers    = 8
		iterations = 20
	)
	bodies := map[string][]byte{"/hot.glb": raceBody("hot-", 200)}
	distinct := make([]string, 4)
	for i := range distinct {
		p := fmt.Sprintf("/k%d.glb", i)
		distinct[i] = p
		bodies[p] = raceBody(fmt.Sprintf("key-%d-", i), 200)
	}
	srv, _, _ := assetServer(t, bodies, true)
	c := openTestCache(t, srv.URL)
	expected := raceExpected(srv.URL, bodies)
	hotURL := srv.URL + "/hot.glb"

	errCh := make(chan error, workers*iterations*2)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			<-start
			ownPath := distinct[w%len(distinct)]
			ownURL := srv.URL + ownPath
			ctx := context.Background()
			// Put both the shared hot key and this worker's own key
			// before any asserted reads: with the default (large) cap
			// nothing is evicted, so reads of these keys must hit.
			for _, u := range []string{hotURL, ownURL} {
				res, err := c.DownloadOnce(ctx, u)
				if err != nil || !res.Stored {
					errCh <- fmt.Errorf("worker %d DownloadOnce(%q) stored=%v err=%v", w, u, res.Stored, err)
					return
				}
				if string(res.Body) != string(expected[u]) {
					errCh <- fmt.Errorf("worker %d DownloadOnce(%q) body mismatch", w, u)
					return
				}
			}
			for i := 0; i < iterations; i++ {
				url := ownURL
				if i%2 == 0 {
					url = hotURL
				}
				want := expected[url]
				switch i % 5 {
				case 0: // Get (verified read + LastUsed persist)
					_, got, hit := c.Get(url)
					if !hit || string(got) != string(want) {
						errCh <- fmt.Errorf("worker %d iter %d Get(%q) hit=%v body=%q", w, i, url, hit, got)
					}
				case 1: // GetEntry + streaming verify + OpenBlob read
					entry, hit := c.GetEntry(url)
					if !hit {
						errCh <- fmt.Errorf("worker %d iter %d GetEntry(%q) miss", w, i, url)
						continue
					}
					if err := c.VerifyEntry(entry); err != nil {
						errCh <- fmt.Errorf("worker %d iter %d VerifyEntry(%q): %v", w, i, url, err)
					}
					f, ok := c.OpenBlob(entry)
					if !ok {
						errCh <- fmt.Errorf("worker %d iter %d OpenBlob(%q) not ok", w, i, url)
						continue
					}
					got, rerr := io.ReadAll(f)
					_ = f.Close()
					if rerr != nil || string(got) != string(want) {
						errCh <- fmt.Errorf("worker %d iter %d OpenBlob(%q) read err=%v body=%q", w, i, url, rerr, got)
					}
				case 2: // Stat-style indexed lookups
					sum := sha256.Sum256(want)
					sha := hex.EncodeToString(sum[:])
					entry, ok := c.EntryByURL(url)
					if !ok || entry.SHA256 != sha || entry.Bytes != int64(len(want)) {
						errCh <- fmt.Errorf("worker %d iter %d EntryByURL(%q) = %+v ok=%v", w, i, url, entry, ok)
					}
					bySHA, ok := c.EntryBySHA256(sha)
					if !ok || bySHA.URL != url {
						errCh <- fmt.Errorf("worker %d iter %d EntryBySHA256(%q) = %+v ok=%v", w, i, sha, bySHA, ok)
					}
				case 3: // Stat-style counters
					_ = c.Len()
					if tb := c.TotalBytes(); tb < 0 {
						errCh <- fmt.Errorf("worker %d iter %d TotalBytes=%d", w, i, tb)
					}
					_ = c.Snapshot()
					if _, ok := c.VerifiedEntry(url); !ok {
						errCh <- fmt.Errorf("worker %d iter %d VerifiedEntry(%q) miss", w, i, url)
					}
				case 4: // Concurrent revalidation (singleflighted, 304)
					entry, hit := c.GetEntry(url)
					if !hit {
						errCh <- fmt.Errorf("worker %d iter %d GetEntry for revalidate(%q) miss", w, i, url)
						continue
					}
					rctx, cancel := context.WithTimeout(ctx, 5*time.Second)
					res, err := c.RevalidateEntry(rctx, url, entry)
					cancel()
					if err != nil || res.Outcome != ServedUnchanged || res.Entry.SHA256 != entry.SHA256 {
						errCh <- fmt.Errorf("worker %d iter %d RevalidateEntry(%q) = %+v err=%v", w, i, url, res, err)
					}
				}
			}
		}(w)
	}
	close(start)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Error(err)
	}
	if t.Failed() {
		return // keep the failure readable; state checks below would cascade
	}

	// Quiescent state: every key present exactly once, no corruption, no
	// leaked temp files, and a reopen verifies the persisted index.
	var wantBytes int64
	for _, body := range bodies {
		wantBytes += int64(len(body))
	}
	if c.Len() != len(bodies) || c.TotalBytes() != wantBytes {
		t.Fatalf("after concurrent phase Len=%d TotalBytes=%d, want %d/%d", c.Len(), c.TotalBytes(), len(bodies), wantBytes)
	}
	if s := c.Snapshot(); s.IntegrityFailures != 0 {
		t.Fatalf("IntegrityFailures=%d, want 0 (no corrupt entries)", s.IntegrityFailures)
	}
	assertNoLeakedTempFiles(t, c)
	assertAllEntriesVerify(t, c, expected)

	reopened, err := Open(c.Root(), srv.URL, Options{})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	if reopened.Len() != len(bodies) {
		t.Fatalf("reopened Len=%d, want %d", reopened.Len(), len(bodies))
	}
	assertAllEntriesVerify(t, reopened, expected)
	assertNoLeakedTempFiles(t, reopened)
}

// TestConcurrentPutGetEvictionRace hammers the cache with a cap that fits
// only a few entries, so stores constantly evict least-recently-used
// entries while other goroutines read. A hit must always return the exact
// origin body for its URL (content-addressed blobs make torn reads
// impossible), the byte cap must hold at every observation, and the final
// quiescent index must verify cleanly with no leaked temp files.
func TestConcurrentPutGetEvictionRace(t *testing.T) {
	const (
		workers    = 8
		iterations = 30
		bodySize   = 100
		capBytes   = 300 // fits exactly three 100-byte entries
	)
	bodies := map[string][]byte{}
	var paths []string
	for i := 0; i < 10; i++ {
		p := fmt.Sprintf("/e%d.glb", i)
		paths = append(paths, p)
		bodies[p] = raceBody(fmt.Sprintf("evict-%d-", i), bodySize)
	}
	bodies["/ehot.glb"] = raceBody("evict-hot-", bodySize)
	paths = append(paths, "/ehot.glb")

	srv, _, _ := assetServer(t, bodies, true)
	c, err := Open(t.TempDir(), srv.URL, Options{MaxBytes: capBytes})
	if err != nil {
		t.Fatal(err)
	}
	expected := raceExpected(srv.URL, bodies)

	var mu sync.Mutex
	storedKeys := map[string]bool{}
	errCh := make(chan error, workers*iterations)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			<-start
			ctx := context.Background()
			for i := 0; i < iterations; i++ {
				url := srv.URL + paths[(w+i)%len(paths)]
				switch i % 3 {
				case 0: // Put (unconditional store; may evict or be evicted)
					stored, derr := c.Download(ctx, url)
					if derr != nil {
						errCh <- fmt.Errorf("worker %d iter %d Download(%q): %v", w, i, url, derr)
						continue
					}
					if stored {
						mu.Lock()
						storedKeys[url] = true
						mu.Unlock()
					}
				case 1: // Get: miss allowed (evicted), hit must be exact
					_, got, hit := c.Get(url)
					if hit && string(got) != string(expected[url]) {
						errCh <- fmt.Errorf("worker %d iter %d Get(%q) corrupt body %q", w, i, url, got)
					}
				case 2: // Stat-style reads under eviction churn
					if entry, ok := c.EntryByURL(url); ok {
						sum := sha256.Sum256(expected[url])
						if entry.SHA256 != hex.EncodeToString(sum[:]) || entry.Bytes != bodySize {
							errCh <- fmt.Errorf("worker %d iter %d EntryByURL(%q) = %+v, want sha of expected body", w, i, url, entry)
						}
					}
					if tb := c.TotalBytes(); tb > capBytes {
						errCh <- fmt.Errorf("worker %d iter %d TotalBytes=%d exceeds cap %d", w, i, tb, capBytes)
					}
					_ = c.Snapshot()
				}
			}
		}(w)
	}
	close(start)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Error(err)
	}
	if t.Failed() {
		return
	}

	mu.Lock()
	nStored := len(storedKeys)
	mu.Unlock()
	if total := c.TotalBytes(); total > capBytes {
		t.Fatalf("final TotalBytes=%d exceeds cap %d", total, capBytes)
	}
	if s := c.Snapshot(); s.IntegrityFailures != 0 {
		t.Fatalf("IntegrityFailures=%d, want 0 (no corrupt entries)", s.IntegrityFailures)
	}
	// Eviction demonstrably happened: more distinct keys were stored than
	// can simultaneously fit (or remain) under the cap.
	if nStored <= c.Len() {
		t.Fatalf("stored %d distinct keys, final Len=%d: eviction never exercised", nStored, c.Len())
	}
	assertNoLeakedTempFiles(t, c)
	assertAllEntriesVerify(t, c, expected)

	reopened, err := Open(c.Root(), srv.URL, Options{MaxBytes: capBytes})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	if reopened.Len() != c.Len() || reopened.TotalBytes() > capBytes {
		t.Fatalf("reopened Len=%d TotalBytes=%d, want Len=%d within cap", reopened.Len(), reopened.TotalBytes(), c.Len())
	}
	assertAllEntriesVerify(t, reopened, expected)
	assertNoLeakedTempFiles(t, reopened)
}

// TestConcurrentOpenRace exercises Open itself concurrently: parallel
// opens of the same empty root, and parallel opens of distinct roots that
// then independently store and read (no Cache instance is shared across
// goroutines — concurrent multi-instance use of one origin dir is not a
// supported mode, so each goroutine keeps its own instance here).
func TestConcurrentOpenRace(t *testing.T) {
	body := raceBody("open-race-", 128)
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	url := srv.URL + "/a.glb"

	// Same-root concurrent opens on an empty cache.
	sharedRoot := t.TempDir()
	errCh := make(chan error, 16)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c, err := Open(sharedRoot, srv.URL, Options{})
			if err != nil {
				errCh <- fmt.Errorf("concurrent Open(same root): %w", err)
				return
			}
			if c.Len() != 0 {
				errCh <- fmt.Errorf("concurrent Open(same root) Len=%d, want 0", c.Len())
			}
		}()
	}
	wg.Wait()

	// Distinct-root concurrent opens, each then used independently.
	base := t.TempDir()
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			root := filepath.Join(base, fmt.Sprintf("root-%d", i))
			c, err := Open(root, srv.URL, Options{})
			if err != nil {
				errCh <- fmt.Errorf("worker %d Open: %w", i, err)
				return
			}
			if stored, err := c.Download(context.Background(), url); err != nil || !stored {
				errCh <- fmt.Errorf("worker %d Download stored=%v err=%v", i, stored, err)
				return
			}
			if _, got, hit := c.Get(url); !hit || string(got) != string(body) {
				errCh <- fmt.Errorf("worker %d Get hit=%v body mismatch", i, hit)
			}
			if c.Len() != 1 {
				errCh <- fmt.Errorf("worker %d Len=%d, want 1", i, c.Len())
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Error(err)
	}
	if t.Failed() {
		return
	}

	// The shared root still opens cleanly and works after the race.
	c, err := Open(sharedRoot, srv.URL, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Download(context.Background(), url); err != nil {
		t.Fatal(err)
	}
	if _, got, hit := c.Get(url); !hit || string(got) != string(body) {
		t.Fatalf("shared-root cache after concurrent opens: hit=%v body=%q", hit, got)
	}
}

// A reader that failed to verify a blob must not delete the entry when the
// blob was evicted and stored again before the delete.
func TestDeleteCorruptEntryKeepsBlobStoredAgain(t *testing.T) {
	body := raceBody("again-", 100)
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": body}, true)
	c, err := Open(t.TempDir(), srv.URL, Options{})
	if err != nil {
		t.Fatal(err)
	}
	url := srv.URL + "/a.glb"
	if stored, err := c.Download(context.Background(), url); err != nil || !stored {
		t.Fatalf("Download = %v, %v", stored, err)
	}
	entry, ok := c.EntryByURL(url)
	if !ok {
		t.Fatal("entry not indexed")
	}
	if c.deleteCorruptEntry(url, entry.SHA256) {
		t.Fatal("deleted an entry whose blob is healthy")
	}
	if _, got, hit := c.Get(url); !hit || string(got) != string(body) {
		t.Fatalf("Get after the stale delete: hit=%v", hit)
	}

	if err := os.WriteFile(filepath.Join(c.dir, entry.File), raceBody("bad-", 100), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, hit := c.Get(url); hit {
		t.Fatal("served a corrupt blob")
	}
	if _, ok := c.EntryByURL(url); ok || c.Snapshot().IntegrityFailures != 1 {
		t.Fatalf("corrupt entry kept=%v, IntegrityFailures=%d, want deleted and 1", ok, c.Snapshot().IntegrityFailures)
	}
}
