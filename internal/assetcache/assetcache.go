// Package assetcache is the persistent on-disk cache used by the OpenCloudXR
// --url bridge to pre-download and later serve heavy WebXR scene/character
// assets (GLBs and friends) from the Mac instead of the origin.
//
// The cache sits below the page, at the network layer: the host Chromium is
// driven over the Chrome DevTools Protocol Fetch domain (see
// internal/urlbridge), so every loader the page already uses (three.js
// GLTFLoader, xr-asset-loading, TextureLoader, plain fetch) is covered
// transparently. OpenClinXR itself is not modified and its learner-use and
// licensing gates still run in-page before any asset request is issued.
//
// Safety rules enforced here:
//   - Only successful (200) responses for a small allowlist of asset
//     extensions are stored. Learner-bundle JSON, /api/ responses, HTML and
//     audio are never cached. JSON is cached only under /generated-humanoids/
//     (LOD/skin manifests and indexes the loaders themselves request).
//   - Responses carrying Set-Cookie, or Cache-Control: no-store, are never
//     stored; request credentials are never stored or replayed.
//   - Bodies are stored byte-for-byte as transferred (Content-Encoding is
//     kept) and their replay headers (Content-Type, Content-Encoding and an
//     allowlist of CORS headers) are recorded so the browser decodes and
//     accepts them exactly as the origin sent them.
//   - Every read verifies size + sha256; a mismatch deletes the entry and is
//     reported as a miss, so a corrupt cache can never serve wrong bytes.
//   - Freshness is by conditional revalidation (ETag / Last-Modified): a 304
//     or a byte-identical 200 keeps the entry, a changed 200 replaces it, and
//     an unreachable origin falls back to the verified cached copy. Any other
//     origin status falls back to normal (non-cache) loading by the caller.
//   - Total stored bytes per origin are capped; least-recently-used entries
//     are evicted to respect the cap.
//   - Several processes may share one directory (serve and prefetch do by
//     default). index.json is the truth: every change re-reads it, applies
//     and writes back under a cross-process lock (see dirlock.go), so no
//     process overwrites or brings back what another one changed. If the
//     lock cannot be taken, callers fall back to the network.
package assetcache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// EnvCacheDir, when set to a non-empty value, selects the asset cache root
// directory (and enables the cache in `serve --url` mode). The
// --asset-cache-dir flag takes precedence over it.
const EnvCacheDir = "OPENCLOUDXR_ASSET_CACHE_DIR"

// DefaultMaxBytes is the per-origin disk cap applied when no explicit cap is
// configured: 4 GiB.
const DefaultMaxBytes int64 = 4 << 30

// errBodyTooLarge reports a response body larger than the cache cap. Such a
// body is never committed (and must evict no other entry); callers translate
// it to stored=false / FallbackToNetwork with a nil error.
var errBodyTooLarge = errors.New("assetcache: body exceeds MaxBytes cap")

// effectiveMaxBytes returns the cap in effect (Open already substitutes the
// default for a non-positive configured cap).
func (c *Cache) effectiveMaxBytes() int64 {
	if c.maxBytes <= 0 {
		return DefaultMaxBytes
	}
	return c.maxBytes
}

// indexFileName is the on-disk index (JSON map from full URL to Entry).
const indexFileName = "index.json"

// Entry describes one cached asset body.
type Entry struct {
	URL             string            `json:"url"`
	File            string            `json:"file"` // base name; the body sha256 hex
	SHA256          string            `json:"sha256"`
	Bytes           int64             `json:"bytes"`
	ETag            string            `json:"etag,omitempty"`
	LastModified    string            `json:"last_modified,omitempty"`
	ContentType     string            `json:"content_type,omitempty"`
	ContentEncoding string            `json:"content_encoding,omitempty"`
	Headers         map[string]string `json:"headers,omitempty"` // replay allowlist (CORS etc.)
	StoredAt        time.Time         `json:"stored_at"`
	LastUsed        time.Time         `json:"last_used"`
}

// Stats are cumulative counters (since Open) describing cache behaviour.
// InFlight is a current gauge, not a cumulative counter.
type Stats struct {
	Hits              int64 `json:"hits"`               // verified entries read for serving
	Revalidated       int64 `json:"revalidated"`        // conditional GET: 304, or 200 with identical bytes
	Updated           int64 `json:"updated"`            // conditional GET: 200 with changed bytes (stored)
	DownloadedNew     int64 `json:"downloaded_new"`     // plain downloads stored for previously absent URLs
	Misses            int64 `json:"misses"`             // lookups with no usable entry
	IntegrityFailures int64 `json:"integrity_failures"` // entries deleted after sha256/size mismatch
	BytesDownloaded   int64 `json:"bytes_downloaded"`   // body bytes transferred from origin and stored
	InFlight          int64 `json:"in_flight"`          // downloads/revalidations currently transferring
}

// validityStamp records when one URL's indexed entry was last sha256-
// verified (streaming) and last revalidated against the origin (304,
// identical 200, changed 200 stored, or an unreachable-origin attempt
// that served the verified cached copy). A store (commitPart) sets both:
// the streamed body was hashed as it transferred and the origin was just
// contacted. The stamps are in-memory only (a restart simply re-verifies
// and revalidates once) and are consulted by the loopback asset server
// to skip duplicate work inside a short freshness window; the paused
// request handler always revalidates unconditionally. Keyed by URL in
// Cache.validated, guarded by Cache.mu, and only meaningful while the
// stamp's sha256 matches the indexed entry.
type validityStamp struct {
	sha256        string
	verifiedAt    time.Time
	revalidatedAt time.Time
}

// counters holds the atomic stats fields.
type counters struct {
	hits, revalidated, updated, downloadedNew int64
	misses, integrityFailures                 int64
	bytesDownloaded, inFlight                 int64
}

// Options configures Open.
type Options struct {
	// MaxBytes caps total stored bytes per origin. <= 0 means DefaultMaxBytes.
	MaxBytes int64
	// HTTPClient performs downloads/revalidations. Nil means a default client
	// with a generous (10m) timeout suitable for large GLB transfers.
	HTTPClient *http.Client
}

// Cache is a per-origin persistent asset cache rooted at one directory.
type Cache struct {
	root     string // configured root (all origins)
	dir      string // this origin's subdirectory
	origin   string // canonical "scheme://host:port"
	maxBytes int64
	client   *http.Client

	// lockSem admits one goroutine at a time to the directory lock and
	// guards lastUnlock. See dirlock.go for the lock order.
	lockSem    chan struct{}
	lastUnlock time.Time

	mu sync.Mutex
	// index is this process's copy of index.json as of its last locked
	// access. Its LastUsed times may be newer than those on disk. The map
	// is replaced by update; it is edited in place only when the directory
	// lock is unavailable.
	index map[string]Entry

	// validated holds per-URL verified/revalidated stamps (guarded by
	// mu; see validityStamp).
	validated map[string]validityStamp

	// flights deduplicates concurrent downloads of the same URL
	// (singleflight): waiters share the leader's result instead of each
	// issuing their own origin GET.
	flightsMu sync.Mutex
	flights   map[string]*downloadCall

	// revalFlights deduplicates concurrent entry-only revalidations of
	// the same URL the same way: one conditional GET serves every
	// waiter, whose contexts may still expire independently.
	revalFlightsMu sync.Mutex
	revalFlights   map[string]*revalidateCall

	stats counters // accessed via atomic helpers below
}

// DefaultRoot returns the default asset cache root:
// os.UserCacheDir()/opencloudxr/assets (falling back to $HOME/.cache/...).
func DefaultRoot() (string, error) {
	if d, err := os.UserCacheDir(); err == nil && d != "" {
		return filepath.Join(d, "opencloudxr", "assets"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "", errors.New("assetcache: cannot determine user cache directory (set --asset-cache-dir)")
	}
	return filepath.Join(home, ".cache", "opencloudxr", "assets"), nil
}

// OriginDirName returns the per-origin subdirectory name for an origin URL:
// the first 16 hex chars of sha256(scheme://host:port).
func OriginDirName(originURL string) (string, error) {
	origin, err := canonicalOrigin(originURL)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(origin))
	return hex.EncodeToString(sum[:])[:16], nil
}

// canonicalOrigin normalizes an origin to scheme://host:port with explicit
// default ports so https://h and https://h:443 map to the same cache.
func canonicalOrigin(rawURL string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return "", fmt.Errorf("assetcache: parse origin URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("assetcache: unsupported origin scheme %q", u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return "", fmt.Errorf("assetcache: origin URL %q has no host", rawURL)
	}
	port := u.Port()
	if port == "" {
		if scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	return scheme + "://" + net.JoinHostPort(strings.ToLower(host), port), nil
}

// Open opens (creating if needed) the persistent cache for originURL under
// root. Leftover partial downloads (*.part) from an interrupted run are
// removed (but not those another process is still writing), a corrupt index is
// set aside and rebuilt empty, entries whose files vanished are dropped,
// orphaned blob files are swept, and the size cap is enforced. Open fails if
// the directory cannot be locked or its index cannot be read.
func Open(root, originURL string, opts Options) (*Cache, error) {
	if strings.TrimSpace(root) == "" {
		return nil, errors.New("assetcache: cache root is empty")
	}
	origin, err := canonicalOrigin(originURL)
	if err != nil {
		return nil, err
	}
	name, err := OriginDirName(originURL)
	if err != nil {
		return nil, err
	}
	maxBytes := opts.MaxBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}
	client := opts.HTTPClient
	if client == nil {
		// DisableCompression keeps bodies byte-for-byte as transferred:
		// a Content-Encoding: gzip body is stored gzipped (with its
		// encoding recorded for replay) instead of being transparently
		// decompressed by net/http, so hashes and replay are consistent.
		// It also means the Transport never adds "Accept-Encoding: gzip",
		// so origins normally answer identity (no Content-Encoding) and
		// the stored body is identity-encoded; if an origin nevertheless
		// sends an encoding, the recorded Content-Encoding matches the
		// stored bytes either way.
		client = &http.Client{
			Timeout:   10 * time.Minute,
			Transport: &http.Transport{DisableCompression: true},
		}
	}
	dir := filepath.Join(root, name)
	if err = os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("assetcache: create cache dir: %w", err)
	}
	c := &Cache{
		root:      root,
		dir:       dir,
		origin:    origin,
		maxBytes:  maxBytes,
		client:    client,
		lockSem:   make(chan struct{}, 1),
		index:     map[string]Entry{},
		validated: map[string]validityStamp{},
	}
	var loaded map[string]Entry
	err = c.update(lockWait, func(tx *indexTx) error {
		c.cleanupLeftovers()
		pruned := c.pruneMissingFiles(tx.index)
		evicted := c.evict(tx.index)
		tx.changed = pruned || evicted
		tx.sweep = true
		loaded = tx.index
		return nil
	})
	if errors.Is(err, errWriteIndex) {
		// For example a full disk: the entries can still be served.
		c.index = loaded
	} else if err != nil {
		return nil, err
	}
	return c, nil
}

// Dir returns this origin's cache subdirectory.
func (c *Cache) Dir() string { return c.dir }

// Root returns the configured cache root (all origins).
func (c *Cache) Root() string { return c.root }

// Origin returns the canonical origin this cache is scoped to.
func (c *Cache) Origin() string { return c.origin }

// MaxBytes returns the per-origin disk cap in effect.
func (c *Cache) MaxBytes() int64 { return c.maxBytes }

// Len returns the number of indexed entries.
func (c *Cache) Len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.index)
}

// TotalBytes returns the sum of indexed entry sizes.
func (c *Cache) TotalBytes() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	var total int64
	for _, e := range c.index {
		total += e.Bytes
	}
	return total
}

// Snapshot returns the cumulative stats counters.
func (c *Cache) Snapshot() Stats {
	return Stats{
		Hits:              atomic.LoadInt64(&c.stats.hits),
		Revalidated:       atomic.LoadInt64(&c.stats.revalidated),
		Updated:           atomic.LoadInt64(&c.stats.updated),
		DownloadedNew:     atomic.LoadInt64(&c.stats.downloadedNew),
		Misses:            atomic.LoadInt64(&c.stats.misses),
		IntegrityFailures: atomic.LoadInt64(&c.stats.integrityFailures),
		BytesDownloaded:   atomic.LoadInt64(&c.stats.bytesDownloaded),
		InFlight:          atomic.LoadInt64(&c.stats.inFlight),
	}
}

// cleanupLeftovers removes partial-download and index temp files left by an
// interrupted run. The caller must hold the directory lock: index temp files
// exist only under it, so any found here are abandoned.
func (c *Cache) cleanupLeftovers() {
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return
	}
	for _, en := range entries {
		name := en.Name()
		p := filepath.Join(c.dir, name)
		switch {
		case !en.Type().IsRegular():
		case strings.HasSuffix(name, ".part"):
			removeAbandonedPart(p)
		case strings.HasPrefix(name, "index-") && strings.HasSuffix(name, ".tmp"):
			_ = os.Remove(p)
		}
	}
}

// indexTx is one locked change to the index. The function passed to update
// edits index and sets changed.
type indexTx struct {
	index   map[string]Entry
	changed bool
	added   string // blob file this change put in the directory, if any
	sweep   bool   // also delete blobs left unreferenced by earlier runs
}

// errWriteIndex marks an update that failed only in writing index.json.
var errWriteIndex = errors.New("assetcache: write index")

// update runs fn on the current on-disk index under the directory lock,
// writes the result back if fn changed it, makes it this process's index and
// deletes the blobs it no longer references. fn must be quick (no network, no
// blob hashing) and must not take the directory lock. If update returns an
// error, neither index.json nor the in-memory index has changed. The caller
// must not hold c.mu.
func (c *Cache) update(wait time.Duration, fn func(*indexTx) error) error {
	unlock, err := c.lockDir(wait)
	if err != nil {
		return err
	}
	defer unlock()
	idx, err := c.readIndex()
	if err != nil {
		return err
	}
	c.mu.Lock()
	c.mergeLastUsedLocked(idx)
	c.mu.Unlock()

	before := referencedFiles(idx)
	tx := &indexTx{index: idx}
	if err := fn(tx); err != nil {
		return err
	}
	if tx.changed {
		if err := c.writeIndex(tx.index); err != nil {
			if tx.added != "" && !before[tx.added] {
				c.removeBlob(tx.added)
			}
			return fmt.Errorf("%w: %w", errWriteIndex, err)
		}
	}

	c.mu.Lock()
	c.mergeLastUsedLocked(tx.index)
	c.index = tx.index
	for u := range c.validated {
		if _, ok := c.index[u]; !ok {
			delete(c.validated, u)
		}
	}
	after := referencedFiles(tx.index)
	c.mu.Unlock()

	// Delete blobs last, so index.json never names a deleted one.
	if tx.added != "" {
		before[tx.added] = true
	}
	for file := range before {
		if !after[file] {
			c.removeBlob(file)
		}
	}
	if tx.sweep {
		c.sweepOrphans(after)
	}
	return nil
}

// mergeLastUsedLocked copies LastUsed times that are newer in memory than in
// idx. Nothing else is merged: an entry missing from idx was deleted. The
// caller must hold c.mu.
func (c *Cache) mergeLastUsedLocked(idx map[string]Entry) {
	for u, e := range idx {
		if m, ok := c.index[u]; ok && m.SHA256 == e.SHA256 && m.LastUsed.After(e.LastUsed) {
			e.LastUsed = m.LastUsed
			idx[u] = e
		}
	}
}

func referencedFiles(idx map[string]Entry) map[string]bool {
	files := make(map[string]bool, len(idx))
	for _, e := range idx {
		files[e.File] = true
	}
	return files
}

// removeBlob deletes a blob file. An index entry with any other file name is
// malformed and must not make us delete that file.
func (c *Cache) removeBlob(file string) {
	if isBlobFileName(file) {
		_ = os.Remove(filepath.Join(c.dir, file))
	}
}

// readIndex reads index.json. A missing index means an empty cache; a corrupt
// one is renamed aside and the cache starts empty. Any other failure is an
// error: treating it as empty would discard every entry. The caller must hold
// the directory lock.
func (c *Cache) readIndex() (map[string]Entry, error) {
	p := filepath.Join(c.dir, indexFileName)
	raw, err := os.ReadFile(p) //nolint:gosec // own cache dir, index file we wrote
	if errors.Is(err, fs.ErrNotExist) {
		return map[string]Entry{}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("assetcache: read index: %w", err)
	}
	var idx map[string]Entry
	if err := json.Unmarshal(raw, &idx); err != nil || idx == nil {
		bad := p + fmt.Sprintf(".corrupt-%d", time.Now().Unix())
		_ = os.Rename(p, bad)
		return map[string]Entry{}, nil
	}
	return idx, nil
}

// sweepOrphans deletes blob files (64-hex content-addressed names) that are
// not in referenced. Unknown files are left alone. The caller must hold the
// directory lock.
func (c *Cache) sweepOrphans(referenced map[string]bool) {
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return
	}
	for _, en := range entries {
		if en.IsDir() {
			continue
		}
		name := en.Name()
		if isBlobFileName(name) && !referenced[name] {
			_ = os.Remove(filepath.Join(c.dir, name))
		}
	}
}

func isBlobFileName(name string) bool {
	if len(name) != 64 {
		return false
	}
	for _, r := range name {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') {
			return false
		}
	}
	return true
}

// pruneMissingFiles drops idx entries whose blob is missing or has the
// wrong size, and reports whether anything changed.
func (c *Cache) pruneMissingFiles(idx map[string]Entry) bool {
	changed := false
	for url, e := range idx {
		fi, err := os.Stat(filepath.Join(c.dir, e.File))
		if err != nil || !fi.Mode().IsRegular() || fi.Size() != e.Bytes {
			delete(idx, url)
			changed = true
		}
	}
	return changed
}

// writeIndex writes index.json atomically (temp file + fsync + rename).
// The caller must hold the directory lock.
func (c *Cache) writeIndex(idx map[string]Entry) error {
	raw, err := json.Marshal(idx)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(c.dir, "index-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, filepath.Join(c.dir, indexFileName)); err != nil {
		return err
	}
	if d, err := os.Open(c.dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}

// evict removes least-recently-used entries from idx until its total bytes are
// within the cap. Returns true if anything was evicted. update deletes the
// blobs no remaining entry references.
func (c *Cache) evict(idx map[string]Entry) bool {
	maxBytes := c.effectiveMaxBytes()
	evicted := false
	// An entry larger than the cap can never fit, however referenced: drop
	// those first so one over-cap asset evicts no entry that does fit.
	for url, e := range idx {
		if e.Bytes > maxBytes {
			delete(idx, url)
			evicted = true
		}
	}
	var total int64
	for _, e := range idx {
		total += e.Bytes
	}
	for total > maxBytes && len(idx) > 0 {
		var victimURL string
		var victim Entry
		first := true
		for u, e := range idx {
			if first || e.LastUsed.Before(victim.LastUsed) ||
				(e.LastUsed.Equal(victim.LastUsed) && (e.StoredAt.Before(victim.StoredAt) ||
					(e.StoredAt.Equal(victim.StoredAt) && u < victimURL))) {
				victimURL, victim, first = u, e, false
			}
		}
		delete(idx, victimURL)
		total -= victim.Bytes
		evicted = true
	}
	return evicted
}

// DirSizeBytes returns the total size of regular files under dir.
func DirSizeBytes(dir string) (int64, error) {
	var total int64
	err := filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Type().IsRegular() {
			fi, ferr := d.Info()
			if ferr != nil {
				return ferr
			}
			total += fi.Size()
		}
		return nil
	})
	return total, err
}

// assetExtensions are the only file extensions (besides manifest JSON under
// /generated-humanoids/) that may be cached.
var assetExtensions = map[string]bool{
	".glb": true, ".gltf": true, ".bin": true, ".ktx2": true,
	".png": true, ".jpg": true, ".jpeg": true, ".webp": true,
	".cxrhair": true, ".hdr": true, ".wasm": true,
}

// deniedExtensions can never be cached, even under /generated-humanoids/.
var deniedExtensions = map[string]bool{
	".html": true, ".htm": true,
	".wav": true, ".mp3": true, ".ogg": true, ".m4a": true,
	".aac": true, ".flac": true, ".opus": true,
}

// CacheableURL reports whether a GET to rawURL is eligible for the asset
// cache. It is deliberately strict: learner bundles, API responses, HTML,
// audio, credentialed URLs and anything outside the asset extension
// allowlist are rejected. JSON is eligible only under /generated-humanoids/
// (LOD index/manifests, skin-high index/manifests, strand-hair.json,
// provenance sidecars) — that is where the page's own loaders look for them.
func CacheableURL(rawURL string) bool {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	if u.Hostname() == "" || u.User != nil {
		return false
	}
	p := strings.ToLower(u.Path)
	if p == "" {
		return false
	}
	lowerURL := strings.ToLower(rawURL)
	if strings.Contains(lowerURL, "learner-runtime-bundle") {
		return false
	}
	if p == "/api" || strings.HasPrefix(p, "/api/") || strings.Contains(p, "/api/") {
		return false
	}
	ext := path.Ext(p)
	if deniedExtensions[ext] {
		return false
	}
	if assetExtensions[ext] {
		return true
	}
	if ext == ".json" && strings.Contains(p, "/generated-humanoids/") {
		return true
	}
	return false
}

// replayHeaderAllowlist lists response headers captured for replay when a
// cached body is served, so CORS behaviour matches the origin response.
var replayHeaderAllowlist = []string{
	"Access-Control-Allow-Origin",
	"Access-Control-Allow-Credentials",
	"Access-Control-Allow-Methods",
	"Access-Control-Expose-Headers",
	"Timing-Allow-Origin",
	"Vary",
	"Cross-Origin-Resource-Policy",
}

// responseMeta extracts the replayable metadata from an origin response.
type responseMeta struct {
	etag            string
	lastModified    string
	contentType     string
	contentEncoding string
	headers         map[string]string
}

func metaFromResponse(resp *http.Response) responseMeta {
	m := responseMeta{
		etag:            resp.Header.Get("ETag"),
		lastModified:    resp.Header.Get("Last-Modified"),
		contentType:     resp.Header.Get("Content-Type"),
		contentEncoding: resp.Header.Get("Content-Encoding"),
	}
	for _, name := range replayHeaderAllowlist {
		if v := resp.Header.Get(name); v != "" {
			if m.headers == nil {
				m.headers = map[string]string{}
			}
			m.headers[http.CanonicalHeaderKey(name)] = v
		}
	}
	return m
}

// responseCacheable reports whether an origin response may be stored:
// status 200 only, never Set-Cookie, never Cache-Control: no-store.
func responseCacheable(resp *http.Response) bool {
	if resp.StatusCode != http.StatusOK {
		return false
	}
	if len(resp.Header.Values("Set-Cookie")) > 0 {
		return false
	}
	for _, cc := range resp.Header.Values("Cache-Control") {
		for _, tok := range strings.Split(cc, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), "no-store") {
				return false
			}
		}
	}
	return true
}

// Get returns the verified cached body for rawURL. On a hit the entry's
// LastUsed is updated (and persisted). On an integrity failure the entry is
// deleted and a miss is reported. The returned Entry is a snapshot; blob
// files are content-addressed and immutable, so concurrent replacement of
// the same URL cannot corrupt a concurrent read.
func (c *Cache) Get(rawURL string) (Entry, []byte, bool) {
	c.mu.Lock()
	entry, ok := c.index[rawURL]
	c.mu.Unlock()
	if !ok {
		atomic.AddInt64(&c.stats.misses, 1)
		return Entry{}, nil, false
	}
	body, err := c.readVerified(entry)
	if err != nil {
		// A concurrent eviction/replacement can remove or supersede
		// the snapshot's blob between the index lookup and this read;
		// that is a plain miss, not corruption. Retry once against
		// the current entry when it is unchanged (its blob may have
		// been recreated), and only count/delete an integrity
		// failure when the entry we failed to read is still indexed.
		if cur, present := c.EntryByURL(rawURL); present && cur.SHA256 == entry.SHA256 {
			entry = cur
			body, err = c.readVerified(entry)
		}
	}
	if err != nil {
		if c.deleteCorruptEntry(rawURL, entry.SHA256) {
			atomic.AddInt64(&c.stats.integrityFailures, 1)
		}
		atomic.AddInt64(&c.stats.misses, 1)
		return Entry{}, nil, false
	}
	if cur, ok := c.editEntry(touchLockWait, rawURL, entry.SHA256, nil); ok {
		entry = cur
		c.markVerified(rawURL, entry.SHA256)
	}
	atomic.AddInt64(&c.stats.hits, 1)
	return entry, body, true
}

// editEntry sets LastUsed on the entry for rawURL if it still has wantSHA,
// applies edit (may be nil) and persists it. It returns false if the entry
// changed or vanished. If the index cannot be updated within wait, only the
// in-memory entry is edited: a hit must not fail because another process holds
// the lock, and LastUsed reaches the disk with the next change.
func (c *Cache) editEntry(wait time.Duration, rawURL, wantSHA string, edit func(*Entry)) (Entry, bool) {
	now := time.Now()
	apply := func(idx map[string]Entry) (Entry, bool) {
		cur, ok := idx[rawURL]
		if !ok || cur.SHA256 != wantSHA {
			return Entry{}, false
		}
		cur.LastUsed = now
		if edit != nil {
			edit(&cur)
		}
		idx[rawURL] = cur
		return cur, true
	}
	var entry Entry
	var ok bool
	err := c.update(wait, func(tx *indexTx) error {
		entry, ok = apply(tx.index)
		tx.changed = ok
		return nil
	})
	if err != nil {
		c.mu.Lock()
		defer c.mu.Unlock()
		return apply(c.index)
	}
	return entry, ok
}

// VerifyEntry streams a blob file and verifies its size and sha256 without
// loading it into memory. Blob files are content-addressed (their name is
// the sha256), so a verified entry names immutable bytes.
func (c *Cache) VerifyEntry(entry Entry) error {
	f, ok := c.OpenBlob(entry)
	if !ok {
		return fmt.Errorf("assetcache: cannot open blob %q for %q", entry.File, entry.URL)
	}
	return verifyBlob(entry, f)
}

// verifyBlob checks the content of entry's open blob file and closes it.
func verifyBlob(entry Entry, f *os.File) error {
	h := sha256.New()
	n, copyErr := io.Copy(h, f)
	closeErr := f.Close()
	if copyErr != nil {
		return copyErr
	}
	if closeErr != nil {
		return closeErr
	}
	if n != entry.Bytes {
		return fmt.Errorf("assetcache: size mismatch for %q: got %d, want %d", entry.URL, n, entry.Bytes)
	}
	if got := hex.EncodeToString(h.Sum(nil)); !strings.EqualFold(got, entry.SHA256) {
		return fmt.Errorf("assetcache: sha256 mismatch for %q", entry.URL)
	}
	return nil
}

// GetEntry is Get without returning the body: it verifies the cached blob
// (streaming sha256, see VerifyEntry), updates LastUsed/persisted index and
// the hit/miss/integrity stats exactly like Get, and reports a miss after
// deleting an entry that fails verification. Serving callers that stream
// bytes from disk (the loopback asset server) use this so a 96 MB GLB is
// never materialised in memory just to be re-sent.
func (c *Cache) GetEntry(rawURL string) (Entry, bool) {
	c.mu.Lock()
	entry, ok := c.index[rawURL]
	c.mu.Unlock()
	if !ok {
		atomic.AddInt64(&c.stats.misses, 1)
		return Entry{}, false
	}
	if err := c.VerifyEntry(entry); err != nil {
		// As in Get: a concurrent eviction/replacement that removed
		// or superseded the snapshot is a plain miss, not corruption.
		// Retry once against the unchanged current entry, and only
		// count/delete when the failed entry is still indexed.
		if cur, present := c.EntryByURL(rawURL); present && cur.SHA256 == entry.SHA256 {
			entry = cur
			err = c.VerifyEntry(entry)
		}
		if err != nil {
			if c.deleteCorruptEntry(rawURL, entry.SHA256) {
				atomic.AddInt64(&c.stats.integrityFailures, 1)
			}
			atomic.AddInt64(&c.stats.misses, 1)
			return Entry{}, false
		}
	}
	if cur, ok := c.editEntry(touchLockWait, rawURL, entry.SHA256, nil); ok {
		entry = cur
		c.markVerified(rawURL, entry.SHA256)
	}
	atomic.AddInt64(&c.stats.hits, 1)
	return entry, true
}

// VerifiedEntry returns the indexed entry for rawURL after streaming-
// verifying its blob (size + sha256), or reports a miss. It is GetEntry
// without the hit/miss stats accounting and without touching LastUsed
// (an integrity failure still deletes the entry and counts, exactly like
// GetEntry). Serving paths that stream blobs from disk (the loopback
// asset server) use it to re-check integrity when the entry was not
// verified within their freshness window; a successful verification
// refreshes the URL's verified stamp (see RecentlyVerified). Unlike
// EntryByURL it never returns an unverified entry.
func (c *Cache) VerifiedEntry(rawURL string) (Entry, bool) {
	return c.peekVerifiedEntry(rawURL)
}

// peekVerifiedEntry is VerifiedEntry (see its doc); the name marks the
// internal download path's no-stats re-checks.
func (c *Cache) peekVerifiedEntry(rawURL string) (Entry, bool) {
	c.mu.Lock()
	entry, ok := c.index[rawURL]
	c.mu.Unlock()
	if !ok {
		return Entry{}, false
	}
	if err := c.VerifyEntry(entry); err != nil {
		// As in Get/GetEntry: raced eviction or replacement is a
		// plain miss, not an integrity failure. Retry once against
		// the unchanged current entry; count/delete only when the
		// failed entry is still the indexed one.
		if cur, present := c.EntryByURL(rawURL); present && cur.SHA256 == entry.SHA256 {
			entry = cur
			err = c.VerifyEntry(entry)
		}
		if err != nil {
			if c.deleteCorruptEntry(rawURL, entry.SHA256) {
				atomic.AddInt64(&c.stats.integrityFailures, 1)
			}
			return Entry{}, false
		}
	}
	c.mu.Lock()
	if cur, present := c.index[rawURL]; present && cur.SHA256 == entry.SHA256 {
		c.markVerifiedLocked(rawURL, entry.SHA256)
		entry = cur
	}
	c.mu.Unlock()
	return entry, true
}

func cloneEntry(e Entry) Entry {
	if e.Headers != nil {
		h := make(map[string]string, len(e.Headers))
		for k, v := range e.Headers {
			h[k] = v
		}
		e.Headers = h
	}
	return e
}

// EntryBySHA256 returns an indexed entry whose content hash is sha256Hex
// (case-insensitive), if any. When several URLs share one blob the first
// URL in sorted order wins, so the result is deterministic. The returned
// entry is a copy (its Headers map is cloned).
func (c *Cache) EntryBySHA256(sha256Hex string) (Entry, bool) {
	want := strings.ToLower(strings.TrimSpace(sha256Hex))
	if !isBlobFileName(want) {
		return Entry{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	var urls []string
	for u, e := range c.index {
		if strings.EqualFold(e.SHA256, want) {
			urls = append(urls, u)
		}
	}
	if len(urls) == 0 {
		return Entry{}, false
	}
	sort.Strings(urls)
	return cloneEntry(c.index[urls[0]]), true
}

// EntryByURL returns the indexed entry for exactly rawURL, if any. The
// index is keyed by the full URL string as stored (see GetEntry and
// Download): there is no canonicalization beyond that exact key, so the
// query string and the escaped path must match the stored URL
// byte-for-byte — e.g. ".../a.glb?v=2" and ".../a.glb" are different
// entries. Like EntryBySHA256 it does not verify the blob and does not
// touch the hit/miss stats; callers that stream the blob (the loopback
// asset server) must still check BlobPath/size before serving, and the
// returned Headers map is cloned. Serving paths that need the sha256
// to be re-verified use GetEntry (paused requests), VerifiedEntry
// (loopback serves outside the freshness window) or DownloadOnceEntry
// (follow-up misses), which verify by streaming; loopback serves inside
// the freshness window rely on RecentlyVerified/RecentlyRevalidated and
// paused/loopback revalidation goes through RevalidateEntry.
func (c *Cache) EntryByURL(rawURL string) (Entry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.index[rawURL]
	if !ok {
		return Entry{}, false
	}
	return cloneEntry(entry), true
}

// BlobPath resolves entry's blob file inside this cache's directory. It
// only succeeds for a well-formed content-addressed name (64 lower-case
// hex chars, equal to the entry's sha256 when set) naming a regular file
// whose size matches the entry — never for a path outside the cache dir.
func (c *Cache) BlobPath(entry Entry) (string, bool) {
	if !isBlobFileName(entry.File) {
		return "", false
	}
	if entry.SHA256 != "" && !strings.EqualFold(entry.File, entry.SHA256) {
		return "", false
	}
	p := filepath.Join(c.dir, entry.File)
	fi, err := os.Stat(p)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() != entry.Bytes {
		return "", false
	}
	return p, true
}

// OpenBlob opens entry's blob file confined to this cache's directory and
// reports whether it did so. It applies exactly BlobPath's validation —
// entry.File must be a well-formed content-addressed name (64 lower-case
// hex chars, equal to the entry's sha256 when set) — then opens it with
// os.OpenInRoot(c.dir, entry.File), so the open cannot escape the cache
// dir even through a symlink component, and checks the opened file is
// regular and its size matches entry.Bytes. On any failure it returns
// (nil, false) with no file left open; on success the caller owns the
// returned file and must close it. Serving paths must use OpenBlob
// rather than os.Open on a resolved path so the confinement is enforced
// by construction at the open itself.
func (c *Cache) OpenBlob(entry Entry) (*os.File, bool) {
	if c == nil || c.dir == "" {
		return nil, false
	}
	if !isBlobFileName(entry.File) {
		return nil, false
	}
	if entry.SHA256 != "" && !strings.EqualFold(entry.File, entry.SHA256) {
		return nil, false
	}
	f, err := os.OpenInRoot(c.dir, entry.File)
	if err != nil {
		return nil, false
	}
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || fi.Size() != entry.Bytes {
		_ = f.Close()
		return nil, false
	}
	return f, true
}

// readVerified reads a blob file and verifies its size and sha256.
func (c *Cache) readVerified(entry Entry) ([]byte, error) {
	f, ok := c.OpenBlob(entry)
	if !ok {
		return nil, fmt.Errorf("assetcache: cannot open blob %q for %q", entry.File, entry.URL)
	}
	body, err := io.ReadAll(f)
	closeErr := f.Close()
	if err != nil {
		return nil, err
	}
	if closeErr != nil {
		return nil, closeErr
	}
	if int64(len(body)) != entry.Bytes {
		return nil, fmt.Errorf("assetcache: size mismatch for %q: got %d, want %d", entry.URL, len(body), entry.Bytes)
	}
	sum := sha256.Sum256(body)
	if got := hex.EncodeToString(sum[:]); got != entry.SHA256 {
		return nil, fmt.Errorf("assetcache: sha256 mismatch for %q", entry.URL)
	}
	return body, nil
}

// deleteEntry removes an entry (only if it still has the expected content
// hash) together with its blob file when no remaining entry references
// that blob, and persists the index. It reports whether the entry was
// actually deleted.
func (c *Cache) deleteEntry(rawURL, wantSHA string) bool {
	return c.deleteEntryIf(rawURL, wantSHA, func(Entry) bool { return true })
}

// deleteEntryIf is deleteEntry for an entry that also satisfies cond, which
// is called under the directory lock. If the index cannot be updated, the
// entry is dropped from memory only, so this process stops serving it.
func (c *Cache) deleteEntryIf(rawURL, wantSHA string, cond func(Entry) bool) bool {
	drop := func(idx map[string]Entry) bool {
		e, ok := idx[rawURL]
		if !ok || (wantSHA != "" && e.SHA256 != wantSHA) || !cond(e) {
			return false
		}
		delete(idx, rawURL)
		return true
	}
	deleted := false
	err := c.update(lockWait, func(tx *indexTx) error {
		deleted = drop(tx.index)
		tx.changed = deleted
		return nil
	})
	if err != nil {
		c.mu.Lock()
		defer c.mu.Unlock()
		deleted = drop(c.index)
		if deleted {
			delete(c.validated, rawURL)
		}
	}
	return deleted
}

// deleteCorruptEntry is deleteEntry for a reader that failed to verify the
// blob; true means a genuine integrity failure. The reader checked without a
// lock, so the blob may have been evicted and stored again since: check it
// once more and keep a healthy entry. Hashing happens before taking the
// directory lock; under it, the entry is deleted only if the blob is missing,
// has the wrong size, or is still the very file whose content was wrong.
func (c *Cache) deleteCorruptEntry(rawURL, wantSHA string) bool {
	entry, ok := c.EntryByURL(rawURL)
	if !ok || entry.SHA256 != wantSHA {
		return false
	}
	var corrupt os.FileInfo
	if f, opened := c.OpenBlob(entry); opened {
		fi, err := f.Stat()
		if verifyBlob(entry, f) == nil {
			return false
		}
		if err == nil {
			corrupt = fi
		}
	}
	return c.deleteEntryIf(rawURL, wantSHA, func(e Entry) bool {
		if !isBlobFileName(e.File) {
			return true
		}
		fi, err := os.Stat(filepath.Join(c.dir, e.File))
		if err != nil {
			return errors.Is(err, fs.ErrNotExist)
		}
		if !fi.Mode().IsRegular() || fi.Size() != e.Bytes {
			return true
		}
		return corrupt != nil && os.SameFile(corrupt, fi) && corrupt.ModTime().Equal(fi.ModTime())
	})
}

// streamToPart streams body to a .part file while hashing and fsyncing it.
// Nothing is committed: the caller either commits the part (commitPart) or
// discards it (discardPart). The returned file is still open because it holds
// the lock that marks the download as live. An interrupted stream leaves no committed entry.
// Reading stops one byte past the cap: a body larger than MaxBytes fails
// with errBodyTooLarge and its .part file is removed, so an over-cap asset
// is never transferred in full or committed.
func (c *Cache) streamToPart(body io.Reader) (part *os.File, sumHex string, n int64, err error) {
	atomic.AddInt64(&c.stats.inFlight, 1)
	defer atomic.AddInt64(&c.stats.inFlight, -1)

	part, err = c.createPart()
	if err != nil {
		return nil, "", 0, err
	}
	h := sha256.New()
	limit := c.effectiveMaxBytes()
	readLimit := limit + 1
	if readLimit < 0 { // limit == MaxInt64: cannot read one past it
		readLimit = limit
	}
	n, err = io.Copy(io.MultiWriter(part, h), io.LimitReader(body, readLimit))
	if err == nil && n > limit {
		err = errBodyTooLarge
	}
	if err == nil {
		err = part.Sync()
	}
	if err != nil {
		discardPart(part)
		return nil, "", 0, err
	}
	return part, hex.EncodeToString(h.Sum(nil)), n, nil
}

// commitPart renames a streamed .part file to its content-addressed blob
// name and commits the index entry atomically (evicting LRU entries past
// the cap). It reports whether the URL was previously present. A body
// larger than the cap is refused with errBodyTooLarge before anything is
// indexed or evicted. On any error the .part file is removed.
func (c *Cache) commitPart(rawURL string, part *os.File, sumHex string, n int64, meta responseMeta) (Entry, bool, error) {
	if n > c.effectiveMaxBytes() {
		discardPart(part)
		return Entry{}, false, errBodyTooLarge
	}
	now := time.Now()
	entry := Entry{
		URL:             rawURL,
		File:            sumHex,
		SHA256:          sumHex,
		Bytes:           n,
		ETag:            meta.etag,
		LastModified:    meta.lastModified,
		ContentType:     meta.contentType,
		ContentEncoding: meta.contentEncoding,
		Headers:         meta.headers,
		StoredAt:        now,
		LastUsed:        now,
	}
	existed := false
	// Rename under the directory lock, together with the index insert:
	// otherwise another commit's eviction, or an Open in another process,
	// could remove the blob before any entry references it.
	err := c.update(lockWait, func(tx *indexTx) error {
		// Closing gives up the .part lock (Windows cannot rename an open
		// file), but Open removes .part files only under the directory lock.
		if err := part.Close(); err != nil {
			return err
		}
		if err := os.Rename(part.Name(), filepath.Join(c.dir, sumHex)); err != nil {
			return err
		}
		tx.added = sumHex
		_, existed = tx.index[rawURL]
		tx.index[rawURL] = entry
		c.evict(tx.index)
		tx.changed = true
		return nil
	})
	if err != nil {
		discardPart(part)
		return Entry{}, false, err
	}
	// The streamed body was hashed as it transferred (verified) and the
	// origin was just contacted (revalidated): both stamps are fresh.
	c.markStored(rawURL, sumHex, now)
	atomic.AddInt64(&c.stats.bytesDownloaded, n)
	return entry, existed, nil
}

// refreshMeta updates validators/headers of an existing entry in place
// (used when a revalidation 200 returns bytes identical to the cached blob,
// so the blob file is not rewritten). Returns false if the entry changed
// or vanished meanwhile.
func (c *Cache) refreshMeta(rawURL, wantSHA string, meta responseMeta) (Entry, bool) {
	cur, ok := c.editEntry(lockWait, rawURL, wantSHA, func(e *Entry) {
		e.ETag = meta.etag
		e.LastModified = meta.lastModified
		e.ContentType = meta.contentType
		e.ContentEncoding = meta.contentEncoding
		e.Headers = meta.headers
	})
	if ok {
		// Identical bytes at the origin: revalidated now. The verified
		// stamp is left to the caller's own blob verification (GetEntry /
		// VerifiedEntry), which preceded the revalidation.
		c.markRevalidated(rawURL, wantSHA)
	}
	return cur, ok
}

// DownloadResult is the outcome of DownloadOnce.
type DownloadResult struct {
	Entry  Entry
	Body   []byte // the stored, verified body; nil unless Stored
	Stored bool   // false: response was not cacheable (caller falls back to network)
}

// downloadCall is one in-flight singleflight download.
type downloadCall struct {
	done   chan struct{}
	entry  Entry
	stored bool
	err    error
}

// DownloadOnce returns the cached entry for rawURL, downloading and storing
// it first when absent (a verified cached entry is returned without any
// origin request). Concurrent calls for the same URL are singleflighted:
// exactly one origin download runs and every caller shares its result, so
// two simultaneous page requests for one asset cost one origin transfer.
// A waiter whose ctx expires returns ctx.Err() while the leader's download
// continues for the remaining callers. Stored=false with a nil error means
// the origin response was not cacheable (e.g. 404 or no-store) and the
// caller should fall back to normal loading; a non-nil error means the
// download itself failed (network error, ctx expiry, interrupted stream).
func (c *Cache) DownloadOnce(ctx context.Context, rawURL string) (DownloadResult, error) {
	entry, stored, err := c.DownloadOnceEntry(ctx, rawURL)
	if err != nil {
		return DownloadResult{}, err
	}
	if !stored {
		return DownloadResult{}, nil
	}
	body, rerr := c.readVerified(entry)
	if rerr != nil {
		// Verified moments ago but unreadable now (evicted concurrently):
		// report not-stored so the caller falls back to network.
		return DownloadResult{}, nil
	}
	return DownloadResult{Entry: entry, Body: body, Stored: true}, nil
}

// DownloadOnceEntry is DownloadOnce without returning the body: it returns
// the verified entry (same singleflight, same streaming store and
// streaming verification) and the caller streams the blob from disk.
// Outcome semantics match DownloadOnce: stored=false with a nil error
// means the origin response was not cacheable; a non-nil error means the
// download itself failed.
func (c *Cache) DownloadOnceEntry(ctx context.Context, rawURL string) (Entry, bool, error) {
	if !CacheableURL(rawURL) {
		return Entry{}, false, nil
	}
	c.flightsMu.Lock()
	if c.flights == nil {
		c.flights = map[string]*downloadCall{}
	}
	if call, ok := c.flights[rawURL]; ok {
		c.flightsMu.Unlock()
		select {
		case <-call.done:
			return call.entry, call.stored, call.err
		case <-ctx.Done():
			return Entry{}, false, ctx.Err()
		}
	}
	call := &downloadCall{done: make(chan struct{})}
	c.flights[rawURL] = call
	c.flightsMu.Unlock()

	call.entry, call.stored, call.err = c.downloadEntry(ctx, rawURL)

	c.flightsMu.Lock()
	delete(c.flights, rawURL)
	c.flightsMu.Unlock()
	close(call.done)
	return call.entry, call.stored, call.err
}

// downloadEntry implements the singleflight leader's work: return the
// verified cached entry if one appeared meanwhile, else download + store
// once (streaming to .part with sha256 recorded) and return the verified
// stored entry. Verification streams the blob instead of loading it.
func (c *Cache) downloadEntry(ctx context.Context, rawURL string) (Entry, bool, error) {
	if entry, hit := c.peekVerifiedEntry(rawURL); hit {
		return entry, true, nil
	}
	stored, err := c.Download(ctx, rawURL)
	if err != nil {
		return Entry{}, false, err
	}
	if !stored {
		return Entry{}, false, nil
	}
	entry, hit := c.peekVerifiedEntry(rawURL)
	if !hit {
		// Stored then immediately evicted (single blob larger than the
		// cap): nothing verified to serve, so fall back to network.
		return Entry{}, false, nil
	}
	return entry, true, nil
}

// Download fetches rawURL with a plain GET and stores the body if the
// response is cacheable, regardless of any existing entry. stored reports
// whether a new entry was committed; a body larger than the cap is skipped
// (stored=false, nil error, no entry evicted or counted). DownloadOnce is
// preferred by serving callers (it fills only on a miss and deduplicates
// concurrent calls); Download remains the unconditional fetch/store primitive.

func (c *Cache) Download(ctx context.Context, rawURL string) (bool, error) {
	if !CacheableURL(rawURL) {
		return false, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return false, err
	}
	atomic.AddInt64(&c.stats.inFlight, 1)
	resp, err := c.client.Do(req)
	atomic.AddInt64(&c.stats.inFlight, -1)
	if err != nil {
		return false, err
	}
	defer func() { _ = resp.Body.Close() }()
	if !responseCacheable(resp) {
		_, _ = io.Copy(io.Discard, resp.Body)
		return false, nil
	}
	if resp.Request != nil && !CacheableURL(resp.Request.URL.String()) {
		_, _ = io.Copy(io.Discard, resp.Body)
		return false, nil
	}
	if resp.ContentLength > c.effectiveMaxBytes() {
		return false, nil
	}
	part, sumHex, n, err := c.streamToPart(resp.Body)
	if errors.Is(err, errBodyTooLarge) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	_, existed, err := c.commitPart(rawURL, part, sumHex, n, metaFromResponse(resp))
	if errors.Is(err, errBodyTooLarge) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if existed {
		atomic.AddInt64(&c.stats.updated, 1)
	} else {
		atomic.AddInt64(&c.stats.downloadedNew, 1)
	}
	return true, nil
}

// RevalidateOutcome describes what Revalidate decided.
type RevalidateOutcome int

const (
	// ServedUnchanged: origin confirmed (304 or identical bytes) — serve cached body.
	ServedUnchanged RevalidateOutcome = iota
	// ServedUpdated: origin sent changed bytes (200) — new body was stored; serve it.
	ServedUpdated
	// ServedCachedOriginUnreachable: revalidation failed to reach the origin —
	// serve the verified cached body.
	ServedCachedOriginUnreachable
	// FallbackToNetwork: origin answered with a non-cacheable status — the
	// caller must let the page fetch normally (preserves 404 fallbacks etc.).
	FallbackToNetwork
)

// RevalidateResult is the outcome of Revalidate.
type RevalidateResult struct {
	Outcome RevalidateOutcome
	Entry   Entry
	// Body is populated only by Revalidate (not RevalidateEntry) and is
	// valid unless Outcome == FallbackToNetwork. Entry is always the
	// verified entry to serve.
	Body []byte
}

// Revalidate issues a conditional GET for rawURL using the entry's stored
// validators. cachedBody is the already-verified body from Get, served
// unchanged on 304 and on origin-unreachable. A changed 200 replaces the
// entry (streaming store) and the new verified bytes are returned. Any
// other origin status yields FallbackToNetwork.
func (c *Cache) Revalidate(ctx context.Context, rawURL string, entry Entry, cachedBody []byte) (RevalidateResult, error) {
	return c.revalidate(ctx, rawURL, entry, cachedBody, true)
}

// revalidateCall is one in-flight singleflight revalidation.
type revalidateCall struct {
	done chan struct{}
	res  RevalidateResult
	err  error
}

// RevalidateEntry is Revalidate without returning any body: the outcome
// and the verified Entry are identical, but no blob is ever loaded into
// memory (a changed 200 is verified by streaming, like GetEntry). The
// caller streams the blob from disk via the Entry. Outcome semantics and
// stats match Revalidate exactly.
//
// Concurrent calls for the same URL are singleflighted: exactly one
// conditional GET runs (with the leader's entry validators and ctx) and
// every waiter shares its result, so a burst of loopback follow-up
// requests for one stale asset cannot stampede the origin. A waiter
// whose ctx expires returns ctx.Err() while the leader's revalidation
// continues for the remaining callers. RevalidateEntry always
// revalidates (subject to coalescing) — the freshness-window skip lives
// in the loopback server (RecentlyRevalidated), which is the path that
// would otherwise duplicate the paused handler's just-completed check.
func (c *Cache) RevalidateEntry(ctx context.Context, rawURL string, entry Entry) (RevalidateResult, error) {
	c.revalFlightsMu.Lock()
	if c.revalFlights == nil {
		c.revalFlights = map[string]*revalidateCall{}
	}
	if call, ok := c.revalFlights[rawURL]; ok {
		c.revalFlightsMu.Unlock()
		select {
		case <-call.done:
			return call.res, call.err
		case <-ctx.Done():
			return RevalidateResult{}, ctx.Err()
		}
	}
	call := &revalidateCall{done: make(chan struct{})}
	c.revalFlights[rawURL] = call
	c.revalFlightsMu.Unlock()

	call.res, call.err = c.revalidate(ctx, rawURL, entry, nil, false)

	c.revalFlightsMu.Lock()
	delete(c.revalFlights, rawURL)
	c.revalFlightsMu.Unlock()
	close(call.done)
	return call.res, call.err
}

func (c *Cache) revalidate(ctx context.Context, rawURL string, entry Entry, cachedBody []byte, wantBody bool) (RevalidateResult, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		c.markRevalidated(rawURL, entry.SHA256)
		return RevalidateResult{Outcome: ServedCachedOriginUnreachable, Entry: entry, Body: cachedBody}, nil
	}
	if entry.ETag != "" {
		req.Header.Set("If-None-Match", entry.ETag)
	}
	if entry.LastModified != "" {
		req.Header.Set("If-Modified-Since", entry.LastModified)
	}
	atomic.AddInt64(&c.stats.inFlight, 1)
	resp, err := c.client.Do(req)
	atomic.AddInt64(&c.stats.inFlight, -1)
	if err != nil {
		// Origin unreachable (DNS, refused, timeout, ctx cancel): the cached
		// copy was already integrity-verified by Get, so serve it. Record
		// the attempt as the revalidation stamp so the loopback server
		// does not retry a dead origin on every follow-up inside its
		// freshness window (the paused handler ignores the stamp and
		// always revalidates, so a recovered origin is still picked up
		// on the next paused request).
		c.markRevalidated(rawURL, entry.SHA256)
		return RevalidateResult{Outcome: ServedCachedOriginUnreachable, Entry: entry, Body: cachedBody}, nil
	}
	defer func() { _ = resp.Body.Close() }()

	switch resp.StatusCode {
	case http.StatusNotModified:
		_, _ = io.Copy(io.Discard, resp.Body)
		atomic.AddInt64(&c.stats.revalidated, 1)
		c.touchEntry(rawURL, entry.SHA256)
		return RevalidateResult{Outcome: ServedUnchanged, Entry: entry, Body: cachedBody}, nil
	case http.StatusOK:
		if !responseCacheable(resp) {
			_, _ = io.Copy(io.Discard, resp.Body)
			return RevalidateResult{Outcome: FallbackToNetwork, Entry: entry}, nil
		}
		if resp.Request != nil && !CacheableURL(resp.Request.URL.String()) {
			_, _ = io.Copy(io.Discard, resp.Body)
			return RevalidateResult{Outcome: FallbackToNetwork, Entry: entry}, nil
		}
		if resp.ContentLength > c.effectiveMaxBytes() {
			// The cached URL has grown past the cap and can never be
			// stored: drop its stale entry (and blob, if unreferenced)
			// and let the caller fetch from the network.
			_ = c.deleteEntry(rawURL, entry.SHA256)
			return RevalidateResult{Outcome: FallbackToNetwork, Entry: entry}, nil
		}
		meta := metaFromResponse(resp)
		// Two-phase store: stream to a .part file first and compare its
		// hash with the cached entry. Identical bytes discard the part
		// (blob not rewritten; only validators refresh); changed bytes
		// commit atomically. An interrupted transfer leaves the old
		// entry untouched, so the cached copy can be served.
		part, sumHex, n, serr := c.streamToPart(resp.Body)
		if errors.Is(serr, errBodyTooLarge) {
			// Grown past the cap mid-stream: same handling as the
			// Content-Length case above; count nothing as downloaded.
			_ = c.deleteEntry(rawURL, entry.SHA256)
			return RevalidateResult{Outcome: FallbackToNetwork, Entry: entry}, nil
		}
		if serr != nil {
			c.markRevalidated(rawURL, entry.SHA256)
			return RevalidateResult{Outcome: ServedCachedOriginUnreachable, Entry: entry, Body: cachedBody}, nil
		}
		if sumHex == entry.SHA256 {
			discardPart(part)
			atomic.AddInt64(&c.stats.bytesDownloaded, n)
			atomic.AddInt64(&c.stats.revalidated, 1)
			if refreshed, ok := c.refreshMeta(rawURL, entry.SHA256, meta); ok {
				entry = refreshed
			}
			return RevalidateResult{Outcome: ServedUnchanged, Entry: entry, Body: cachedBody}, nil
		}
		newEntry, _, cerr := c.commitPart(rawURL, part, sumHex, n, meta)
		if errors.Is(cerr, errBodyTooLarge) {
			_ = c.deleteEntry(rawURL, entry.SHA256)
			return RevalidateResult{Outcome: FallbackToNetwork, Entry: entry}, nil
		}
		if cerr != nil {
			return RevalidateResult{Outcome: FallbackToNetwork, Entry: entry}, nil
		}
		atomic.AddInt64(&c.stats.updated, 1)
		if !wantBody {
			if verr := c.VerifyEntry(newEntry); verr != nil {
				// Just-written blob failed verification (should not happen);
				// fall back to normal loading rather than serving bad bytes.
				// Drop the fresh store stamp commitPart just set, so it can
				// never mask this corruption on a later loopback serve.
				c.forgetValidated(rawURL)
				return RevalidateResult{Outcome: FallbackToNetwork, Entry: newEntry}, nil
			}
			return RevalidateResult{Outcome: ServedUpdated, Entry: newEntry}, nil
		}
		body, rerr := c.readVerified(newEntry)
		if rerr != nil {
			// Just-written blob failed verification (should not happen);
			// fall back to normal loading rather than serving bad bytes.
			c.forgetValidated(rawURL)
			return RevalidateResult{Outcome: FallbackToNetwork, Entry: newEntry}, nil
		}
		return RevalidateResult{Outcome: ServedUpdated, Entry: newEntry, Body: body}, nil
	default:
		_, _ = io.Copy(io.Discard, resp.Body)
		return RevalidateResult{Outcome: FallbackToNetwork, Entry: entry}, nil
	}
}

// touchEntry refreshes LastUsed for an entry that still has wantSHA and
// records the 304 revalidation (see markRevalidated).
func (c *Cache) touchEntry(rawURL, wantSHA string) {
	if _, ok := c.editEntry(touchLockWait, rawURL, wantSHA, nil); ok {
		c.markRevalidated(rawURL, wantSHA)
	}
}

// --- validity stamps (verified / revalidated freshness) ---
//
// The *Locked helpers require c.mu. Stamps are keyed by stored URL and
// carry the sha256 they describe: a stamp for a superseded blob never
// counts for its replacement (the replacement's own store sets a fresh
// stamp under the same URL).

func (c *Cache) stampLocked(rawURL, sha256Hex string) validityStamp {
	sha := strings.ToLower(strings.TrimSpace(sha256Hex))
	stamp, ok := c.validated[rawURL]
	if !ok || stamp.sha256 != sha {
		stamp = validityStamp{sha256: sha}
	}
	return stamp
}

// markVerifiedLocked records a successful streaming sha256 verification
// of rawURL's blob (sha256Hex) at now, preserving any revalidation stamp
// for the same blob.
func (c *Cache) markVerifiedLocked(rawURL, sha256Hex string) {
	if c.validated == nil {
		c.validated = map[string]validityStamp{}
	}
	stamp := c.stampLocked(rawURL, sha256Hex)
	stamp.verifiedAt = time.Now()
	c.validated[rawURL] = stamp
}

// markVerified is markVerifiedLocked for a caller that does not hold c.mu.
func (c *Cache) markVerified(rawURL, sha256Hex string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.markVerifiedLocked(rawURL, sha256Hex)
}

// markRevalidatedLocked records a successful (or unreachable-origin)
// revalidation of rawURL at now, preserving any verified stamp for the
// same blob.
func (c *Cache) markRevalidatedLocked(rawURL, sha256Hex string) {
	if c.validated == nil {
		c.validated = map[string]validityStamp{}
	}
	stamp := c.stampLocked(rawURL, sha256Hex)
	stamp.revalidatedAt = time.Now()
	c.validated[rawURL] = stamp
}

// markStored records a just-stored blob: hashed while streaming
// (verified) from an origin contacted moments ago (revalidated).
func (c *Cache) markStored(rawURL, sha256Hex string, at time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.validated == nil {
		c.validated = map[string]validityStamp{}
	}
	c.validated[rawURL] = validityStamp{
		sha256:        strings.ToLower(strings.TrimSpace(sha256Hex)),
		verifiedAt:    at,
		revalidatedAt: at,
	}
}

// markRevalidated records a revalidation outcome that served the cached
// copy because the origin was unreachable (see revalidate).
func (c *Cache) markRevalidated(rawURL, sha256Hex string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.markRevalidatedLocked(rawURL, sha256Hex)
}

// forgetValidated drops rawURL's stamps (used when a just-stored blob
// fails its post-store verification, so the fresh store stamp can never
// mask corruption).
func (c *Cache) forgetValidated(rawURL string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.validated, rawURL)
}

// RecentlyVerified reports whether rawURL's indexed blob with sha256Hex
// was streaming-verified (or stored) within window. window <= 0 always
// reports false. A stamp recorded for a different (superseded) blob
// never counts.
func (c *Cache) RecentlyVerified(rawURL, sha256Hex string, window time.Duration) bool {
	if window <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	stamp, ok := c.validated[rawURL]
	return ok && strings.EqualFold(stamp.sha256, sha256Hex) &&
		!stamp.verifiedAt.IsZero() && time.Since(stamp.verifiedAt) < window
}

// RecentlyRevalidated reports whether rawURL's indexed entry with
// sha256Hex was stored or revalidated against the origin (304,
// identical/changed 200, or unreachable-origin serve-cached) within
// window. window <= 0 always reports false. A stamp recorded for a
// different (superseded) blob never counts.
func (c *Cache) RecentlyRevalidated(rawURL, sha256Hex string, window time.Duration) bool {
	if window <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	stamp, ok := c.validated[rawURL]
	return ok && strings.EqualFold(stamp.sha256, sha256Hex) &&
		!stamp.revalidatedAt.IsZero() && time.Since(stamp.revalidatedAt) < window
}
