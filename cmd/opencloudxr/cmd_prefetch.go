package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/simnova/open-cloudxr/internal/assetcache"
	"github.com/simnova/open-cloudxr/internal/urlbridge"
)

// --- Shared asset-cache resolution (serve + prefetch) ---

// resolveAssetCacheRoot picks the cache root: explicit flag dir wins, then
// the OPENCLOUDXR_ASSET_CACHE_DIR env var, then the per-user default.
// enabled reports whether a flag/env explicitly requested the cache.
func resolveAssetCacheRoot(dirFlag string) (string, bool, error) {
	if strings.TrimSpace(dirFlag) != "" {
		return dirFlag, true, nil
	}
	if envDir := strings.TrimSpace(os.Getenv(assetcache.EnvCacheDir)); envDir != "" {
		return envDir, true, nil
	}
	def, err := assetcache.DefaultRoot()
	return def, false, err
}

// assetCacheFlagRequested reports whether the user asked for the asset cache
// via --asset-cache, --asset-cache-dir, or the env var.
func assetCacheFlagRequested(enabled bool, dirFlag string) bool {
	if enabled || strings.TrimSpace(dirFlag) != "" {
		return true
	}
	return strings.TrimSpace(os.Getenv(assetcache.EnvCacheDir)) != ""
}

// assetCacheMaxBytes converts a --asset-cache-max-mb value to bytes.
// 0 (or negative, after validation) means the package default (4 GiB).
func assetCacheMaxBytes(maxMB int) int64 {
	if maxMB <= 0 {
		return assetcache.DefaultMaxBytes
	}
	return int64(maxMB) << 20
}

// openAssetCache opens the per-origin cache for targetURL under dir.
func openAssetCache(dir string, maxMB int, targetURL string) (*assetcache.Cache, error) {
	return assetcache.Open(dir, urlbridge.RewriteTargetURL(targetURL), assetcache.Options{
		MaxBytes: assetCacheMaxBytes(maxMB),
	})
}

// serveAssetCache opens the cache for `serve --url` mode. It returns nil
// (never an error) when the cache was not requested, no target URL is set,
// or the cache cannot be opened — cache trouble must never prevent the
// bridge from starting; serving then proceeds exactly as before IS-82.
func serveAssetCache(enabled bool, dirFlag string, maxMB int, targetURL string, log *slog.Logger) *assetcache.Cache {
	if log == nil {
		log = slog.Default()
	}
	if !assetCacheFlagRequested(enabled, dirFlag) || strings.TrimSpace(targetURL) == "" {
		return nil
	}
	dir, _, err := resolveAssetCacheRoot(dirFlag)
	if err != nil {
		log.Warn("asset cache: cannot determine cache dir; continuing without it", "err", err)
		return nil
	}
	c, err := openAssetCache(dir, maxMB, targetURL)
	if err != nil {
		log.Warn("asset cache unavailable; continuing without it", "err", err, "dir", dir)
		return nil
	}
	log.Info("asset cache enabled", "dir", c.Dir(), "maxBytes", c.MaxBytes())
	return c
}

// --- prefetch command ---

type prefetchOptions struct {
	url           string
	chromeBin     string
	cacheDir      string
	maxMB         int
	timeout       time.Duration
	idle          time.Duration
	minObserve    time.Duration
	autoEnterVR   bool
	noAutoEnterVR bool
	visible       bool
}

// autoEnter reports the effective auto-enter-VR setting: on by default so
// prefetch reproduces a real presenting session's asset requests, off only
// when explicitly disabled (--auto-enter-vr=false or --no-auto-enter-vr).
func (o prefetchOptions) autoEnter() bool { return o.autoEnterVR && !o.noAutoEnterVR }

func parsePrefetchFlags(args []string) (prefetchOptions, error) {
	var opts prefetchOptions
	fs := flag.NewFlagSet("prefetch", flag.ContinueOnError)
	fs.StringVar(&opts.url, "url", "", "OpenClinXR (or other WebXR) URL to pre-download assets for (required)")
	fs.StringVar(&opts.cacheDir, "asset-cache-dir", "", "Persistent asset cache root (default: "+assetcache.EnvCacheDir+" env or user cache dir)")
	fs.IntVar(&opts.maxMB, "asset-cache-max-mb", 0, "Asset cache size cap in MiB (0 = default 4096)")
	fs.DurationVar(&opts.timeout, "timeout", 10*time.Minute, "Overall prefetch timeout")
	fs.DurationVar(&opts.idle, "idle", 10*time.Second, "Consider loading idle after this long without network activity")
	fs.DurationVar(&opts.minObserve, "min-observe", 20*time.Second, "Minimum observation window before prefetch may finish (0 disables)")
	fs.BoolVar(&opts.autoEnterVR, "auto-enter-vr", true, "Auto-enter VR in host Chromium so prefetch reproduces a real presenting session's asset requests (disable with --auto-enter-vr=false)")
	fs.BoolVar(&opts.noAutoEnterVR, "no-auto-enter-vr", false, "Disable auto-enter VR in prefetch (alias for --auto-enter-vr=false)")
	fs.StringVar(&opts.chromeBin, "chrome-bin", "", "Optional explicit path to Chrome/Chromium binary")
	fs.BoolVar(&opts.visible, "visible", false, "Show host Chromium window instead of headless")
	if err := fs.Parse(args); err != nil {
		return opts, err
	}
	if fs.NArg() > 0 {
		return opts, fmt.Errorf("prefetch: unexpected arguments %q", fs.Args())
	}
	if strings.TrimSpace(opts.url) == "" {
		return opts, fmt.Errorf("prefetch: --url is required")
	}
	if err := urlbridge.ValidateTargetURL(opts.url); err != nil {
		return opts, fmt.Errorf("prefetch: %w", err)
	}
	if opts.maxMB < 0 {
		return opts, fmt.Errorf("prefetch: --asset-cache-max-mb must be >= 0")
	}
	if opts.timeout <= 0 {
		return opts, fmt.Errorf("prefetch: --timeout must be > 0")
	}
	if opts.idle <= 0 {
		return opts, fmt.Errorf("prefetch: --idle must be > 0")
	}
	if opts.minObserve < 0 {
		return opts, fmt.Errorf("prefetch: --min-observe must be >= 0")
	}
	return opts, nil
}

// prefetchIdle reports whether asset loading should be considered finished:
// at least one request was seen, no cache download is in flight, the
// minimum observation window has elapsed, and either no requests are
// pending or every signal (network events + cache counters) has been
// completely quiet for the idle window (the escape hatch for a long-lived
// non-asset request such as a long-poll that never finishes).
//
// The elapsed floor matters because a presenting session's later asset
// loads are not boot-time requests: in the warm-session smoke the full
// actor GLBs arrived ~6 s after navigation (distance-based body-LOD swap-up
// once the XR camera presented and the approach tiers had loaded), with
// inter-batch gaps of ~2.5 s between asset groups even on loopback. The
// default 20 s floor plus 10 s quiet window keeps prefetch from finishing
// during an early gap before those loads have had a chance to happen.
func prefetchIdle(pending, total int, lastEvent time.Time, now time.Time, idle time.Duration, inFlight int64, quietFor, elapsed, minObserve time.Duration) bool {
	if total == 0 || inFlight > 0 || lastEvent.IsZero() || elapsed < minObserve {
		return false
	}
	if pending == 0 {
		return now.Sub(lastEvent) >= idle
	}
	return now.Sub(lastEvent) >= idle && quietFor >= idle
}

// prefetchResultError reports whether a completed (not interrupted or
// timed-out) prefetch actually made progress. A page that never loaded —
// e.g. the origin is unreachable — can still look idle, so a run that
// downloaded and confirmed nothing must fail rather than report success.
// The error deliberately carries no URL (no query string or credentials).
func prefetchResultError(stats assetcache.Stats, cachedEntries int) error {
	if stats.DownloadedNew+stats.Updated+stats.Revalidated > 0 {
		return nil
	}
	return fmt.Errorf("prefetch: no asset was downloaded or confirmed; check that the URL is reachable and serves assets; %d older assets remain cached", cachedEntries)
}

// prefetchBrowserLostError reports a prefetch that ended because the host
// browser stopped before loading finished. lostErr comes from
// Bridge.LostError, whose cause text is already redacted (no bridge token);
// no target URL is added here. Nil lostErr means the browser was not lost.
func prefetchBrowserLostError(lostErr error, cachedEntries int) error {
	if lostErr == nil {
		return nil
	}
	return fmt.Errorf("prefetch: browser stopped before prefetch finished (%w); %d assets cached so far (rerun prefetch to continue)", lostErr, cachedEntries)
}

func runPrefetch(args []string) error {
	opts, err := parsePrefetchFlags(args)
	if err != nil {
		return err
	}
	dir, _, err := resolveAssetCacheRoot(opts.cacheDir)
	if err != nil {
		return fmt.Errorf("prefetch: %w", err)
	}
	cache, err := openAssetCache(dir, opts.maxMB, opts.url)
	if err != nil {
		return fmt.Errorf("prefetch: open asset cache: %w", err)
	}
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	bridge, err := urlbridge.New(urlbridge.Config{
		TargetURL:  opts.url,
		ChromeBin:  opts.chromeBin,
		Visible:    opts.visible,
		AssetCache: cache,
		Logger:     logger,
		// Auto-enter VR by default (as `serve --url --auto-enter-vr` does):
		// presenting changes which assets the page requests — e.g. the
		// distance-based body LOD swaps approach tiers up to the full
		// actor GLBs once the learner (XR) camera is near — so prefetch
		// must present to cover a real session's requests. The learner
		// gate still runs in-page first either way.
		AutoEnterVR: opts.autoEnter(),
	})
	if err != nil {
		return err
	}

	fmt.Printf("prefetch: loading %s (asset cache %s, auto-enter-vr=%t)\n", opts.url, cache.Dir(), opts.autoEnter())
	if err := bridge.Start(ctx); err != nil {
		return fmt.Errorf("prefetch: start bridge: %w", err)
	}

	// Prefetch does not set Config.Relaunch: if the browser dies, the
	// supervisor ends and this channel fires. A dead browser otherwise looks
	// idle (no network, no cache activity), so the loop must stop on it
	// promptly instead of reporting success.
	browserLostCh := bridge.BrowserLost()

	start := time.Now()
	deadline := start.Add(opts.timeout)
	lastChange := map[string]int64{}
	quietSince := start
	timedOut := false
loop:
	for {
		if ctx.Err() != nil {
			timedOut = true
			break
		}
		select {
		case <-browserLostCh:
			break loop
		default:
		}
		now := time.Now()
		pending, total, lastEvent := bridge.NetworkSnapshot()
		stats := cache.Snapshot()
		fingerprint := map[string]int64{
			"new": stats.DownloadedNew, "upd": stats.Updated, "bytes": stats.BytesDownloaded,
		}
		changed := false
		for k, v := range fingerprint {
			if lastChange[k] != v {
				changed = true
			}
		}
		if changed {
			lastChange = fingerprint
			quietSince = now
		}
		if !changed && prefetchIdle(pending, total, lastEvent, now, opts.idle, stats.InFlight, now.Sub(quietSince), now.Sub(start), opts.minObserve) {
			break loop
		}
		if now.After(deadline) {
			timedOut = true
			break loop
		}
		select {
		case <-browserLostCh:
		case <-time.After(250 * time.Millisecond):
		}
	}

	_ = bridge.Close()
	// Give any download still running at close a brief moment to notice
	// cancellation and exit before we snapshot stats.
	drainDeadline := time.Now().Add(5 * time.Second)
	for cache.Snapshot().InFlight > 0 && time.Now().Before(drainDeadline) {
		time.Sleep(50 * time.Millisecond)
	}

	stats := cache.Snapshot()
	dirBytes, derr := assetcache.DirSizeBytes(cache.Dir())
	if derr != nil {
		dirBytes = cache.TotalBytes()
	}
	pending, total, _ := bridge.NetworkSnapshot()
	fmt.Printf("prefetch summary for %s:\n", opts.url)
	fmt.Printf("  Cache root:            %s\n", cache.Root())
	fmt.Printf("  Assets cached:         %d (%d bytes indexed, %d bytes on disk in origin dir)\n", cache.Len(), cache.TotalBytes(), dirBytes)
	fmt.Printf("  Downloaded new:        %d\n", stats.DownloadedNew)
	fmt.Printf("  Revalidated unchanged: %d (304 or identical 200)\n", stats.Revalidated)
	fmt.Printf("  Updated:               %d\n", stats.Updated)
	fmt.Printf("  Integrity failures:    %d\n", stats.IntegrityFailures)
	fmt.Printf("  Cache misses:          %d\n", stats.Misses)
	fmt.Printf("  Bytes from origin:     %d\n", stats.BytesDownloaded)
	fmt.Printf("  Network requests seen: %d (pending at exit: %d)\n", total, pending)
	if timedOut {
		if ctx.Err() != nil {
			return fmt.Errorf("prefetch interrupted (%w); %d assets cached so far", ctx.Err(), cache.Len())
		}
		return fmt.Errorf("prefetch timed out after %s; %d assets cached so far (rerun prefetch or serve --url to continue)", opts.timeout, cache.Len())
	}
	if err := prefetchBrowserLostError(bridge.LostError(), cache.Len()); err != nil {
		return err
	}
	if err := prefetchResultError(stats, cache.Len()); err != nil {
		return err
	}
	fmt.Println("prefetch complete")
	return nil
}
