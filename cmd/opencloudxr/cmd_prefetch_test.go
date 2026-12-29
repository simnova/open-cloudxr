package main

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/assetcache"
)

func TestParsePrefetchFlagsDefaults(t *testing.T) {
	opts, err := parsePrefetchFlags([]string{"--url", "http://127.0.0.1:5173/?scenarioId=ed-chest-pain"})
	if err != nil {
		t.Fatal(err)
	}
	if opts.timeout != 10*time.Minute {
		t.Fatalf("timeout = %v, want 10m", opts.timeout)
	}
	if opts.idle != 10*time.Second {
		t.Fatalf("idle = %v, want 10s", opts.idle)
	}
	if opts.minObserve != 20*time.Second {
		t.Fatalf("minObserve = %v, want 20s", opts.minObserve)
	}
	// Auto-enter VR is on by default so prefetch presents like a session.
	if !opts.autoEnter() {
		t.Fatalf("autoEnter = false by default, want true (reproduce session asset requests)")
	}
	if opts.maxMB != 0 || opts.visible {
		t.Fatalf("opts = %+v", opts)
	}
}

func TestParsePrefetchFlagsAutoEnterVRDisable(t *testing.T) {
	for _, args := range [][]string{
		{"--url", "https://example.com/", "--auto-enter-vr=false"},
		{"--url", "https://example.com/", "--no-auto-enter-vr"},
	} {
		opts, err := parsePrefetchFlags(args)
		if err != nil {
			t.Fatalf("parsePrefetchFlags(%v): %v", args, err)
		}
		if opts.autoEnter() {
			t.Fatalf("parsePrefetchFlags(%v): autoEnter = true, want false", args)
		}
	}
	// Explicit enable still works.
	opts, err := parsePrefetchFlags([]string{"--url", "https://example.com/", "--auto-enter-vr"})
	if err != nil || !opts.autoEnter() {
		t.Fatalf("--auto-enter-vr: autoEnter=%v err=%v, want true/nil", opts.autoEnter(), err)
	}
	// --min-observe 0 disables the floor and is accepted.
	opts, err = parsePrefetchFlags([]string{"--url", "https://example.com/", "--min-observe", "0s"})
	if err != nil || opts.minObserve != 0 {
		t.Fatalf("--min-observe 0s: minObserve=%v err=%v", opts.minObserve, err)
	}
}

func TestParsePrefetchFlagsValidation(t *testing.T) {
	cases := []struct {
		name        string
		args        []string
		errContains string
	}{
		{"missing url", nil, "--url is required"},
		{"remote http rejected", []string{"--url", "http://example.com/app"}, "https://"},
		{"file scheme rejected", []string{"--url", "file:///tmp/x"}, "scheme"},
		{"negative max-mb", []string{"--url", "https://example.com/", "--asset-cache-max-mb", "-1"}, "--asset-cache-max-mb"},
		{"negative min-observe", []string{"--url", "https://example.com/", "--min-observe", "-1s"}, "--min-observe"},
		{"zero timeout", []string{"--url", "https://example.com/", "--timeout", "0s"}, "--timeout"},
		{"unexpected arg", []string{"--url", "https://example.com/", "extra"}, "unexpected"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := parsePrefetchFlags(tc.args)
			if err == nil {
				t.Fatalf("parsePrefetchFlags(%v) = nil error, want %q", tc.args, tc.errContains)
			}
			if !strings.Contains(err.Error(), tc.errContains) {
				t.Fatalf("error %q must contain %q", err, tc.errContains)
			}
		})
	}
	// https is accepted.
	if _, err := parsePrefetchFlags([]string{"--url", "https://clinic.example/x", "--asset-cache-max-mb", "512", "--visible"}); err != nil {
		t.Fatalf("https prefetch flags rejected: %v", err)
	}
}

func TestAssetCacheMaxBytesConversion(t *testing.T) {
	if got := assetCacheMaxBytes(0); got != assetcache.DefaultMaxBytes {
		t.Fatalf("0 -> %d, want default %d", got, assetcache.DefaultMaxBytes)
	}
	if got := assetCacheMaxBytes(512); got != 512<<20 {
		t.Fatalf("512 -> %d, want %d", got, int64(512)<<20)
	}
	if got := assetCacheMaxBytes(-3); got != assetcache.DefaultMaxBytes {
		t.Fatalf("-3 -> %d, want default", got)
	}
}

func TestResolveAssetCacheRoot(t *testing.T) {
	t.Setenv(assetcache.EnvCacheDir, "")
	dir, enabled, err := resolveAssetCacheRoot("")
	if err != nil {
		t.Fatal(err)
	}
	if enabled {
		t.Fatal("no flag/env: enabled=true, want false (serve default OFF)")
	}
	if dir == "" {
		t.Fatal("default dir empty")
	}
	if !strings.HasSuffix(dir, filepath.Join("opencloudxr", "assets")) {
		t.Fatalf("default dir = %q, want .../opencloudxr/assets", dir)
	}

	envDir := filepath.Join(t.TempDir(), "env-cache")
	t.Setenv(assetcache.EnvCacheDir, envDir)
	dir, enabled, err = resolveAssetCacheRoot("")
	if err != nil || !enabled || dir != envDir {
		t.Fatalf("env: dir=%q enabled=%v err=%v", dir, enabled, err)
	}

	flagDir := filepath.Join(t.TempDir(), "flag-cache")
	dir, enabled, err = resolveAssetCacheRoot(flagDir)
	if err != nil || !enabled || dir != flagDir {
		t.Fatalf("flag overrides env: dir=%q enabled=%v err=%v", dir, enabled, err)
	}

	if !assetCacheFlagRequested(false, flagDir) {
		t.Fatal("--asset-cache-dir must count as requested")
	}
	if !assetCacheFlagRequested(true, "") {
		t.Fatal("--asset-cache must count as requested")
	}
	if !assetCacheFlagRequested(false, "") {
		t.Fatal("env-set must count as requested")
	}
	t.Setenv(assetcache.EnvCacheDir, "")
	if assetCacheFlagRequested(false, "") {
		t.Fatal("nothing set: requested=true, want false")
	}
}

func TestServeAssetCachePlumbing(t *testing.T) {
	t.Setenv(assetcache.EnvCacheDir, "")
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))

	// Default OFF: no flags => nil cache (existing behaviour unchanged).
	if c := serveAssetCache(false, "", 0, "https://example.com/app", log); c != nil {
		t.Fatalf("disabled serveAssetCache = %v, want nil", c)
	}
	// Enabled but no URL mode => nil (flags only relevant with --url).
	if c := serveAssetCache(true, t.TempDir(), 0, "", log); c != nil {
		t.Fatalf("no-url serveAssetCache = %v, want nil", c)
	}

	root := t.TempDir()
	c := serveAssetCache(true, root, 256, "https://example.com:8443/app", log)
	if c == nil {
		t.Fatal("enabled serveAssetCache = nil, want cache")
	}
	if c.MaxBytes() != 256<<20 {
		t.Fatalf("MaxBytes = %d, want %d", c.MaxBytes(), int64(256)<<20)
	}
	if !strings.HasPrefix(c.Dir(), root) {
		t.Fatalf("cache dir %q not under root %q", c.Dir(), root)
	}
	if c.Origin() != "https://example.com:8443" {
		t.Fatalf("Origin = %q", c.Origin())
	}

	// --asset-cache-dir alone implies enablement.
	if c := serveAssetCache(false, t.TempDir(), 0, "http://127.0.0.1:5173/", log); c == nil {
		t.Fatal("dir-only serveAssetCache = nil, want cache")
	}

	// Open failure (root path is a regular file) degrades to nil, never an
	// error: serve must still start.
	fileRoot := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(fileRoot, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if c := serveAssetCache(true, fileRoot, 0, "https://example.com/", log); c != nil {
		t.Fatalf("failed-open serveAssetCache = %v, want nil (degrade)", c)
	}
}

func TestRunServeRejectsNegativeAssetCacheMaxMB(t *testing.T) {
	err := runServe([]string{
		"--url", "https://example.com/",
		"--asset-cache", "--asset-cache-max-mb", "-1",
		"--http", "127.0.0.1:0", "--wt", "127.0.0.1:0",
	})
	if err == nil {
		t.Fatal("runServe(--asset-cache-max-mb -1) expected error")
	}
	if !strings.Contains(err.Error(), "--asset-cache-max-mb") {
		t.Fatalf("error %q must name --asset-cache-max-mb", err)
	}
}

func TestPrefetchIdleLogic(t *testing.T) {
	now := time.Now()
	last := now.Add(-10 * time.Second)
	const idle = 10 * time.Second
	const minObserve = 20 * time.Second
	pastFloor := 30 * time.Second // elapsed >= minObserve
	// pending==0 + quiet past idle + past the observation floor => done.
	if !prefetchIdle(0, 5, last, now, idle, 0, 10*time.Second, pastFloor, minObserve) {
		t.Fatal("pending 0 quiet past floor: want idle")
	}
	// Quiet and idle, but still inside the minimum observation window:
	// later presenting-only loads (e.g. full-tier LOD swaps ~6s after
	// navigation) must not be pre-empted by an early quiet gap.
	if prefetchIdle(0, 5, last, now, idle, 0, 10*time.Second, 6*time.Second, minObserve) {
		t.Fatal("inside min-observe window: want not idle")
	}
	// pending==0 but recent activity => not yet.
	if prefetchIdle(0, 5, now.Add(-time.Second), now, idle, 0, 10*time.Second, pastFloor, minObserve) {
		t.Fatal("pending 0 but active 1s ago: want not idle")
	}
	// download in flight => never idle.
	if prefetchIdle(0, 5, last, now, idle, 1, 10*time.Second, pastFloor, minObserve) {
		t.Fatal("in-flight download: want not idle")
	}
	// no requests seen yet => not idle.
	if prefetchIdle(0, 0, last, now, idle, 0, 10*time.Second, pastFloor, minObserve) {
		t.Fatal("no requests: want not idle")
	}
	// long-poll escape: pending>0 but fully quiet for the window.
	if !prefetchIdle(1, 5, last, now, idle, 0, 10*time.Second, pastFloor, minObserve) {
		t.Fatal("stalled pending + quiet: want idle (escape hatch)")
	}
	// pending>0 and cache counters still changing => not idle.
	if prefetchIdle(1, 5, last, now, idle, 0, time.Second, pastFloor, minObserve) {
		t.Fatal("pending>0 with recent cache change: want not idle")
	}
	// minObserve=0 disables the floor (legacy behaviour).
	if !prefetchIdle(0, 5, last, now, idle, 0, 10*time.Second, time.Second, 0) {
		t.Fatal("min-observe disabled + quiet: want idle")
	}
}

func TestPrefetchResultError(t *testing.T) {
	cases := []struct {
		name          string
		stats         assetcache.Stats
		cachedEntries int
		wantErrSubstr []string
	}{
		{
			name:          "nothing cached",
			stats:         assetcache.Stats{},
			cachedEntries: 0,
			wantErrSubstr: []string{"no asset was downloaded or confirmed", "reachable", "0 older assets remain cached"},
		},
		{
			name:          "stale cache with origin down",
			stats:         assetcache.Stats{Misses: 12},
			cachedEntries: 42,
			wantErrSubstr: []string{"no asset was downloaded or confirmed", "reachable", "42 older assets remain cached"},
		},
		{
			name:          "new downloads",
			stats:         assetcache.Stats{DownloadedNew: 3},
			cachedEntries: 3,
		},
		{
			name:          "revalidated only",
			stats:         assetcache.Stats{Revalidated: 5},
			cachedEntries: 5,
		},
		{
			name:          "updated only",
			stats:         assetcache.Stats{Updated: 2},
			cachedEntries: 7,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := prefetchResultError(tc.stats, tc.cachedEntries)
			if len(tc.wantErrSubstr) == 0 {
				if err != nil {
					t.Fatalf("prefetchResultError(%+v, %d) = %v, want nil", tc.stats, tc.cachedEntries, err)
				}
				return
			}
			if err == nil {
				t.Fatalf("prefetchResultError(%+v, %d) = nil, want error containing %v", tc.stats, tc.cachedEntries, tc.wantErrSubstr)
			}
			for _, sub := range tc.wantErrSubstr {
				if !strings.Contains(err.Error(), sub) {
					t.Errorf("error %q must contain %q", err.Error(), sub)
				}
			}
		})
	}
}

func TestPrefetchBrowserLostError(t *testing.T) {
	if err := prefetchBrowserLostError(nil, 3); err != nil {
		t.Fatalf("prefetchBrowserLostError(nil, 3) = %v, want nil", err)
	}
	// Even with assets already cached, a browser that died mid-load must
	// fail with the cause, the cached count so far, and a rerun hint.
	lost := errors.New("host Chromium stopped: process exited: exit status 3")
	err := prefetchBrowserLostError(lost, 3)
	if err == nil {
		t.Fatal("prefetchBrowserLostError(lost, 3) = nil, want error")
	}
	for _, want := range []string{
		"browser stopped before prefetch finished",
		"process exited: exit status 3",
		"3 assets cached so far",
		"rerun prefetch",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q must contain %q", err.Error(), want)
		}
	}
	// The zero-cached case still reports the count.
	err = prefetchBrowserLostError(lost, 0)
	if err == nil || !strings.Contains(err.Error(), "0 assets cached so far") {
		t.Fatalf("prefetchBrowserLostError(lost, 0) = %v, want 0 assets cached so far", err)
	}
}
