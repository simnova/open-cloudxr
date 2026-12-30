package assetcache

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// These tests use one origin directory from several Cache handles or
// processes, as `serve --url` and `prefetch` do. File locks belong to the open
// file, so two handles in one process exclude each other like two processes.

func openShared(t *testing.T, root, origin string, maxBytes int64) *Cache {
	t.Helper()
	c, err := Open(root, origin, Options{MaxBytes: maxBytes})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	return c
}

func mustDownload(t *testing.T, c *Cache, url string) {
	t.Helper()
	if stored, err := c.Download(context.Background(), url); err != nil || !stored {
		t.Fatalf("Download(%s) = %v, %v", url, stored, err)
	}
}

func diskIndex(t *testing.T, c *Cache) map[string]Entry {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(c.Dir(), indexFileName))
	if err != nil {
		t.Fatal(err)
	}
	var idx map[string]Entry
	if err := json.Unmarshal(raw, &idx); err != nil {
		t.Fatal(err)
	}
	return idx
}

func TestSharedDirKeepsBothHandlesEntries(t *testing.T) {
	bodies := map[string][]byte{}
	for _, n := range []string{"a", "b", "c", "d"} {
		bodies["/"+n+".glb"] = raceBody("shared-"+n, 200)
	}
	srv, _, _ := assetServer(t, bodies, true)
	root := t.TempDir()
	serve := openShared(t, root, srv.URL, 0)
	prefetch := openShared(t, root, srv.URL, 0)
	mustDownload(t, serve, srv.URL+"/a.glb")
	for _, n := range []string{"b", "c", "d"} {
		mustDownload(t, prefetch, srv.URL+"/"+n+".glb")
	}
	if _, ok := serve.GetEntry(srv.URL + "/a.glb"); !ok {
		t.Fatal("hit on a.glb failed")
	}

	third := openShared(t, root, srv.URL, 0)
	if third.Len() != len(bodies) {
		t.Fatalf("Len = %d, want %d", third.Len(), len(bodies))
	}
	assertAllEntriesVerify(t, third, raceExpected(srv.URL, bodies))
	for p, body := range bodies {
		if _, got, hit := third.Get(srv.URL + p); !hit || !bytes.Equal(got, body) {
			t.Errorf("Get(%s) hit=%v", p, hit)
		}
	}
}

func TestOpenKeepsLiveDownloadRemovesAbandoned(t *testing.T) {
	body := raceBody("live-", 4096)
	started, finish := make(chan struct{}), make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(body[:1000])
		w.(http.Flusher).Flush()
		close(started)
		<-finish
		_, _ = w.Write(body[1000:])
	}))
	defer srv.Close()
	root := t.TempDir()
	downloader := openShared(t, root, srv.URL, 0)
	done := make(chan error, 1)
	go func() {
		stored, err := downloader.Download(context.Background(), srv.URL+"/a.glb")
		if err == nil && !stored {
			err = fmt.Errorf("not stored")
		}
		done <- err
	}()
	<-started
	var live []string
	for deadline := time.Now().Add(10 * time.Second); len(live) == 0 && time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		live, _ = filepath.Glob(filepath.Join(downloader.Dir(), "dl-*.part"))
	}
	abandoned := []string{
		filepath.Join(downloader.Dir(), "dl-abandoned.part"),
		filepath.Join(downloader.Dir(), "index-abandoned.tmp"),
	}
	for _, p := range abandoned {
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	other := openShared(t, root, srv.URL, 0)
	for _, p := range abandoned {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Errorf("abandoned %s kept (err=%v)", filepath.Base(p), err)
		}
	}
	if len(live) != 1 {
		t.Errorf("live parts = %v, want 1", live)
	} else if _, err := os.Stat(live[0]); err != nil {
		t.Errorf("live download's file removed: %v", err)
	}
	close(finish)
	if err := <-done; err != nil {
		t.Fatalf("download interrupted by another Open: %v", err)
	}
	assertNoLeakedTempFiles(t, other)
	if c := openShared(t, root, srv.URL, 0); c.Len() != 1 {
		t.Fatalf("Len = %d, want 1", c.Len())
	}
}

func TestSharedDirDoesNotRestoreRemovedEntries(t *testing.T) {
	bodies := map[string][]byte{
		"/a.glb": oversizeBody('a', 100),
		"/b.glb": oversizeBody('b', 100),
		"/c.glb": oversizeBody('c', 100),
	}
	for _, tc := range []struct {
		name   string
		remove func(t *testing.T, c *Cache, url string)
	}{
		{"deleted", func(t *testing.T, c *Cache, url string) {
			if !c.deleteEntry(url+"/a.glb", "") {
				t.Fatal("deleteEntry = false")
			}
		}},
		{"evicted", func(t *testing.T, c *Cache, url string) {
			mustDownload(t, c, url+"/c.glb")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, _, _ := assetServer(t, bodies, true)
			root := t.TempDir()
			one := openShared(t, root, srv.URL, 250) // two bodies fit
			mustDownload(t, one, srv.URL+"/a.glb")
			mustDownload(t, one, srv.URL+"/b.glb")
			two := openShared(t, root, srv.URL, 250)
			removed, _ := two.EntryByURL(srv.URL + "/a.glb")

			tc.remove(t, one, srv.URL)
			if _, ok := two.GetEntry(srv.URL + "/b.glb"); !ok { // rewrites the index
				t.Fatal("hit on b.glb failed")
			}

			if _, ok := diskIndex(t, two)[srv.URL+"/a.glb"]; ok {
				t.Error("removed entry is back in index.json")
			}
			if _, ok := two.EntryByURL(srv.URL + "/a.glb"); ok {
				t.Error("other handle still lists the removed entry")
			}
			third := openShared(t, root, srv.URL, 250)
			if _, ok := third.EntryByURL(srv.URL + "/a.glb"); ok {
				t.Error("removed entry is back after Open")
			}
			if _, err := os.Stat(filepath.Join(third.Dir(), removed.File)); !os.IsNotExist(err) {
				t.Errorf("removed blob still on disk (err=%v)", err)
			}
			if n := two.Snapshot().IntegrityFailures; n != 0 {
				t.Errorf("IntegrityFailures = %d, want 0", n)
			}
		})
	}
}

// A blob another process evicted is a plain miss, not corruption, and the
// asset can be stored again.
func TestSharedDirEvictedElsewhereIsPlainMiss(t *testing.T) {
	srv, _, _ := assetServer(t, map[string][]byte{"/a.glb": raceBody("a", 100)}, true)
	root := t.TempDir()
	url := srv.URL + "/a.glb"
	one := openShared(t, root, srv.URL, 0)
	mustDownload(t, one, url)
	two := openShared(t, root, srv.URL, 0)
	if !one.deleteEntry(url, "") {
		t.Fatal("deleteEntry = false")
	}
	if _, ok := two.GetEntry(url); ok {
		t.Fatal("hit on a blob that is gone")
	}
	if s := two.Snapshot(); s.IntegrityFailures != 0 || s.Misses != 1 {
		t.Fatalf("stats = %+v, want 1 miss and no integrity failure", s)
	}
	if _, stored, err := two.DownloadOnceEntry(context.Background(), url); err != nil || !stored {
		t.Fatalf("DownloadOnceEntry = %v, %v", stored, err)
	}
}

// While another process holds the lock and does not let go, hits are still
// served, stores fail within a bounded time and leave nothing behind, and the
// cache works again afterwards.
func TestStuckLockDegrades(t *testing.T) {
	srv, _, _ := assetServer(t, map[string][]byte{
		"/a.glb": raceBody("a", 100), "/b.glb": raceBody("b", 100),
	}, true)
	root := t.TempDir()
	c := openShared(t, root, srv.URL, 0)
	mustDownload(t, c, srv.URL+"/a.glb")
	held, err := tryLockPath(filepath.Join(c.Dir(), lockFileName))
	if err != nil || held == nil {
		t.Fatalf("tryLockPath = %v, %v", held, err)
	}
	defer func() { _ = held.Close() }()

	start := time.Now()
	if _, ok := c.GetEntry(srv.URL + "/a.glb"); !ok {
		t.Error("hit failed while the lock was held")
	}
	if stored, err := c.Download(context.Background(), srv.URL+"/b.glb"); stored || err == nil {
		t.Errorf("Download = %v, %v, want an error", stored, err)
	}
	if d := time.Since(start); d > 4*lockWait {
		t.Errorf("waited %v for a stuck lock", d)
	}
	assertNoLeakedTempFiles(t, c)

	_ = held.Close()
	mustDownload(t, c, srv.URL+"/b.glb")
	if c.Len() != 2 {
		t.Errorf("Len = %d, want 2", c.Len())
	}
}

// An index that cannot be read must not be mistaken for an empty one: that
// would sweep every blob.
func TestUnreadableIndexKeepsBlobs(t *testing.T) {
	root := t.TempDir()
	origin := "http://127.0.0.1:9996"
	c := openShared(t, root, origin, 0)
	if err := os.Mkdir(filepath.Join(c.Dir(), indexFileName), 0o700); err != nil {
		t.Fatal(err)
	}
	blob := filepath.Join(c.Dir(), strings.Repeat("ab", 32))
	if err := os.WriteFile(blob, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(root, origin, Options{}); err == nil {
		t.Error("Open succeeded with an unreadable index")
	}
	if _, err := os.Stat(blob); err != nil {
		t.Errorf("blob removed: %v", err)
	}
}

const (
	helperModeEnv = "ASSETCACHE_TEST_HELPER"
	helperRootEnv = "ASSETCACHE_TEST_ROOT"
	helperURLEnv  = "ASSETCACHE_TEST_ORIGIN"
	helperNameEnv = "ASSETCACHE_TEST_NAME"

	helperStores = 25
)

// TestSharedDirHelperProcess is not a test: the tests below run it in child
// processes.
func TestSharedDirHelperProcess(t *testing.T) {
	mode := os.Getenv(helperModeEnv)
	if mode == "" {
		t.Skip("helper for the multi-process tests")
	}
	root, origin := os.Getenv(helperRootEnv), os.Getenv(helperURLEnv)
	c := openShared(t, root, origin, 0)
	switch mode {
	case "store":
		fmt.Println("ready")
		_, _ = bufio.NewReader(os.Stdin).ReadString('\n') // start together
		for i := range helperStores {
			url := fmt.Sprintf("%s/%s-%d.glb", origin, os.Getenv(helperNameEnv), i)
			mustDownload(t, c, url)
			if _, ok := c.GetEntry(url); !ok {
				t.Errorf("GetEntry(%s) missed", url)
			}
			if i%5 == 0 {
				openShared(t, root, origin, 0)
			}
		}
	case "hold":
		if _, err := c.lockDir(lockWait); err != nil {
			t.Fatal(err)
		}
		if _, err := c.createPart(); err != nil {
			t.Fatal(err)
		}
		fmt.Println("ready")
		_, _ = io.Copy(io.Discard, os.Stdin) // until killed
	}
}

type helperProcess struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
	out   *bufio.Reader
}

// startHelper runs TestSharedDirHelperProcess in a child process and waits
// until it is ready.
func startHelper(t *testing.T, mode, root, origin, name string) *helperProcess {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestSharedDirHelperProcess$")
	cmd.Env = append(os.Environ(), helperModeEnv+"="+mode, helperRootEnv+"="+root,
		helperURLEnv+"="+origin, helperNameEnv+"="+name)
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	p := &helperProcess{cmd: cmd, stdin: stdin, out: bufio.NewReader(stdout)}
	if line, err := p.out.ReadString('\n'); strings.TrimSpace(line) != "ready" {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatalf("helper said %q (%v), want ready", line, err)
	}
	return p
}

func TestTwoProcessesStoreConcurrently(t *testing.T) {
	names := []string{"serve", "prefetch"}
	bodies := map[string][]byte{}
	for _, name := range names {
		for i := range helperStores {
			key := fmt.Sprintf("%s-%d", name, i)
			bodies["/"+key+".glb"] = raceBody(key, 2000)
		}
	}
	srv, _, _ := assetServer(t, bodies, true)
	root := t.TempDir()
	var procs []*helperProcess
	for _, name := range names {
		procs = append(procs, startHelper(t, "store", root, srv.URL, name))
	}
	for _, p := range procs {
		if _, err := io.WriteString(p.stdin, "go\n"); err != nil {
			t.Fatal(err)
		}
	}
	for i, p := range procs {
		out, _ := io.ReadAll(p.out)
		if err := p.cmd.Wait(); err != nil {
			t.Errorf("%s process: %v\n%s", names[i], err, out)
		}
	}

	c := openShared(t, root, srv.URL, 0)
	if c.Len() != len(bodies) {
		t.Errorf("Len = %d, want %d", c.Len(), len(bodies))
	}
	for p := range bodies {
		if _, ok := c.VerifiedEntry(srv.URL + p); !ok {
			t.Errorf("%s missing or not hash-valid", p)
		}
	}
	assertNoLeakedTempFiles(t, c)
}

// Killing a process releases its directory lock and its claim on its partial
// download.
func TestKilledProcessReleasesLocks(t *testing.T) {
	origin := "http://127.0.0.1:9995"
	root := t.TempDir()
	c := openShared(t, root, origin, 0)
	p := startHelper(t, "hold", root, origin, "")
	if _, err := c.lockDir(50 * time.Millisecond); err == nil {
		t.Error("got the lock while another process held it")
	}
	if err := p.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = p.cmd.Wait()
	assertNoLeakedTempFiles(t, openShared(t, root, origin, 0))
}
