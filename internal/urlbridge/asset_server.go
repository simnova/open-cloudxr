package urlbridge

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simnova/open-cloudxr/internal/assetcache"
)

// Loopback asset server (IS-82 follow-up 3).
//
// Asset bodies used to be fulfilled over CDP as one base64-encoded
// Fetch.fulfillRequest message. That does not scale: the two largest
// full GLBs (86 MB and 96 MB) failed live with "write: connection reset
// by peer" / "broken pipe" at ~115-128 MB of base64 on the CDP socket
// (Chromium's incoming-message handling chokes long before the transfer
// completes), and the page then re-downloaded both from the origin.
//
// Instead, a paused cacheable request is now answered with a tiny
// Fetch.fulfillRequest: status 302, Location pointing at this server.
// The browser follows the redirect to loopback and streams the blob
// from disk (http.ServeContent: Range/HEAD supported, no base64, no
// whole-body buffering on either side). The one exception is JSON
// (see asset_fetch.go): a paused JSON response at or under the inline
// size cap is fulfilled with its tiny body instead of a redirect, so
// the browser keeps the original response.url for root-relative
// resolutions; this server still serves JSON past the cap via the
// redirect fallback, plus every non-JSON blob.
//
//   - Bound to 127.0.0.1 only, ephemeral port, started when the asset
//     cache is enabled (before Fetch.enable, so a redirect never points
//     at a server that is not up yet) and shut down by Bridge.Close.
//   - Blob URLs are unguessable per run and preserve the original
//     URL's layout:
//     /ocx-asset/<256-bit random token>/<b64url origin>/<original
//     path>[?<original query>], where <b64url origin> is base64url
//     (no padding) of the origin "scheme://host[:port]" and the path
//     is the original escaped path (extensions and percent-encoding
//     kept). Preserving the layout is load-bearing: fetch() exposes
//     the post-redirect response.url to the page, and loaders resolve
//     relative URLs against it (OpenClinXR's LOD catalog loader does
//     new URL(response.url), then new URL("tiers/approach.glb", that)).
//     With the old extension-free /<sha256> form those resolutions
//     produced /ocx-asset/<token>/tiers/approach.glb, which 404ed, so
//     the approach-tier GLBs were never requested (live smoke3 cached
//     19 assets/287 MB vs 22/490 MB with body fulfilment). Now new
//     URL("tiers/approach.glb", blobURL) yields the tier's blob URL
//     under the same prefix, with the same relative directory layout
//     as the origin. The Fetch patterns (*.glb*, ...) WILL match the
//     redirected request again (the path has its .glb back), so
//     handlePausedRequest's guard — continue any URL under
//     baseURL+"/ocx-asset/", query string included — is what lets it
//     reach this server; the server is started before Fetch.enable,
//     so the guard is armed before any redirect can be issued.
//   - Only blobs still indexed in the asset cache are served. The
//     server reconstructs the original URL (decoded origin + escaped
//     path + query) and looks it up by that exact URL string — the
//     cache index key, query included (see assetcache.EntryByURL) —
//     then opens the blob through assetcache.OpenBlob
//     (content-addressed name inside the cache dir via os.OpenInRoot,
//     regular file, size matches the entry). Unknown token, invalid origin segment,
//     path traversal (".." / "." segments, plain or percent-encoded,
//     or a path path.Clean would change) or non-GET/HEAD/OPTIONS all
//     fail closed (404/405) without touching the filesystem outside
//     the cache. The legacy /<sha256> form is still accepted
//     (token-gated, indexed-only, one segment) because supporting it
//     is a single branch; nothing mints it any more.
//   - A follow-up relative request for a URL that is not in the cache
//     (e.g. an approach tier prefetch never reached), or whose indexed
//     entry fails OpenBlob/verification below, is obtained
//     through the cache exactly like the paused-request miss path
//     (DownloadOnceEntry: singleflighted, stream-hashed/sha-verified,
//     CacheableURL allowlist enforced so learner bundles, /api/, HTML
//     and audio are never cached), then served. If the URL is not
//     cacheable or the download fails, the server answers 302 to the
//     reconstructed origin URL (GET/HEAD only) so the browser loads
//     it normally — through the paused handler, which will refuse
//     (non-cacheable miss) or retry it (failed download) and then
//     continue the request, so there is no redirect loop: a stored
//     entry serves 200 here, an unstorable one continues to the
//     origin. The redirect target is only ever the token-decoded,
//     validated http/https origin plus the validated path — never a
//     host outside the decoded origin segment.
//   - Origin policy: only origins this server has issued a URL for are
//     accepted; any other decoded origin is a 404. A legitimate
//     follow-up is relative to an issued URL, so it carries the same
//     origin segment. A cross-origin CDN sibling goes through the
//     paused handler, which issues a URL for its origin first. So a
//     leaked token cannot turn the server into an open redirect or
//     make it download from an arbitrary host.
//   - Revalidation + integrity on indexed hits: relative follow-ups
//     resolved against the redirected response.url reach this server
//     directly and bypass the CDP Fetch handler, so an indexed hit here
//     must not be served blindly — a changed approach-tier GLB would
//     otherwise be served stale forever, and sha256 verification was
//     skipped. GET/HEAD hits therefore go through ensureIndexedFresh:
//     inside assetFreshnessWindow (10 s) of the entry's store or last
//     origin revalidation AND its last streaming verification (cache
//     validity stamps, updated by the paused handler's GetEntry +
//     RevalidateEntry, by stores, and by this server's own checks) the
//     entry is served as-is — the common case right after a paused
//     redirect, with no duplicate conditional GET and no 96 MB re-hash.
//     Outside the window the server streaming-verifies the blob
//     (VerifiedEntry; a mismatch deletes the entry and falls into the
//     follow-up miss path, never serving corrupt bytes, at ~100-200 ms
//     per 96 MB once per window) and revalidates against the origin
//     exactly like the paused-hit path (RevalidateEntry under
//     revalidateTimeout, singleflight-coalesced per URL in the cache):
//     304/identical serves, changed 200 replaces and serves the new
//     blob, unreachable origin serves the verified cached copy, and any
//     other origin status (e.g. 404) falls back with a 302 to the
//     reconstructed origin URL like the non-cacheable case (the paused
//     handler then continues that origin request, so no loop). The
//     legacy sha form gets the same when-stale verification (no origin
//     fallback: a corrupt/unknown blob is a 404).
//   - Observability + client revalidation: asset responses carry
//     X-OpenCloudXR-Cache — HIT (indexed blob served from disk),
//     FOLLOWUP (downloaded on demand through the cache and served),
//     REVALIDATED (304) or REDIRECT (302 to the origin) — and the
//     server keeps atomic counters (AssetServerStats: CacheHits,
//     FollowUpDownloads, Redirects, NotModified304, Errors,
//     BytesServed) exposed via Stats(), Bridge.AssetServerStats() and
//     GET /__opencloudxr/stats (loopback RemoteAddr only, counters
//     only — no token, URLs or filesystem paths). Blob responses
//     carry a strong ETag derived from the entry's verified SHA-256
//     (`"<sha256>"`; the origin ETag is still used upstream for cache
//     revalidation against the origin), and a matching If-None-Match
//     (weak comparison, "*" or a list included; the recorded origin
//     ETag and a bare unquoted SHA are also accepted) short-circuits
//     to a bodiless 304 REVALIDATED without streaming the body.
//   - Mixed content: an https page redirecting to http://127.0.0.1 is
//     NOT blocked by Chromium's mixed-content checker in the way a
//     plain-http origin would be, because loopback (127.0.0.1 /
//     localhost) is a potentially trustworthy origin under the Secure
//     Contexts spec and Chromium treats requests to it as secure.
//     Two bridge launch flags already in effect cover the adjacent
//     Private Network Access checks for public->loopback requests
//     (--disable-features=LocalNetworkAccessChecks,
//     PrivateNetworkAccessSendPreflights,
//     BlockInsecurePrivateNetworkRequests, see chromeLaunchArgs), and
//     Page.setBypassCSP is issued before navigation. An HTTPS loopback
//     server with a self-signed cert would be worse (cert errors are
//     fatal to subresource loads) and is deliberately not done. The
//     live https-target case still needs the coordinator's smoke: the
//     observed failure/fix was on an http loopback target, where the
//     redirect is plain http->http and unaffected either way.
//   - CSP: checked in the OpenClinXR tree (apps/ui-xr index.html has
//     no CSP meta, vite.config.ts sets no server headers, no
//     Content-Security-Policy anywhere under apps/ui-xr, and the built
//     dist index served in the smoke has none either), so no
//     connect-src/img-src restriction stands in the way today. If an
//     origin later adds one, Page.setBypassCSP (already enabled by
//     this bridge before navigation) bypasses it in host Chromium.

const assetServerPathPrefix = "/ocx-asset/"

// assetStatsPath is the loopback-only telemetry endpoint served by
// assetLoopbackServer (GET only, loopback RemoteAddr only).
const assetStatsPath = "/__opencloudxr/stats"

// assetCacheHeader reports how a response was satisfied (see the file
// comment). Values are the assetCacheStatus constants below.
const assetCacheHeader = "X-OpenCloudXR-Cache"

// assetCacheStatus is the X-OpenCloudXR-Cache response value.
type assetCacheStatus string

const (
	assetCacheHit         assetCacheStatus = "HIT"
	assetCacheFollowUp    assetCacheStatus = "FOLLOWUP"
	assetCacheRevalidated assetCacheStatus = "REVALIDATED"
	assetCacheRedirect    assetCacheStatus = "REDIRECT"
)

// AssetServerStats is a snapshot of the loopback asset server's
// cumulative telemetry counters. It contains counts only — never
// secrets, URLs or filesystem paths — so it is safe to expose on the
// loopback stats endpoint. Counters are cumulative for the server's
// lifetime (per Bridge run).
type AssetServerStats struct {
	CacheHits         uint64 `json:"cache_hits"`         // indexed blobs served (200/206, GET or HEAD)
	FollowUpDownloads uint64 `json:"followup_downloads"` // uncached cacheable URLs downloaded on demand and returned for serving
	Redirects         uint64 `json:"redirects"`          // 302 fallbacks to the reconstructed origin URL
	NotModified304    uint64 `json:"not_modified_304"`   // conditional requests answered 304 (no body)
	Errors            uint64 `json:"errors"`             // 404/405 and other failed asset responses (redirects are not errors)
	BytesServed       uint64 `json:"bytes_served"`       // blob body bytes actually written (HEAD/304 contribute 0)
}

// assetServerCounters holds the atomic counters backing
// AssetServerStats. Loads in Stats() are per-field atomic, so a
// snapshot taken under load may mix instants across fields; once
// serving quiesces the snapshot is exact.
type assetServerCounters struct {
	cacheHits         atomic.Uint64
	followUpDownloads atomic.Uint64
	redirects         atomic.Uint64
	notModified304    atomic.Uint64
	errors            atomic.Uint64
	bytesServed       atomic.Uint64
}

// assetLoopbackServer is the loopback-only HTTP server streaming cached
// blobs to host Chromium after a 302 fulfilment.
type assetLoopbackServer struct {
	cache    *assetcache.Cache
	log      *slog.Logger
	token    string // 64 hex chars (32 random bytes), per server run
	baseURL  string // http://127.0.0.1:<ephemeral port>
	srv      *http.Server
	closed   atomic.Bool
	counters assetServerCounters

	// freshnessWindow bounds how long a stored/revalidated + verified
	// indexed hit is served without re-verifying or revalidating (see
	// assetFreshnessWindow). Tests shrink it to make entries stale
	// without waiting out the production window.
	freshnessWindow time.Duration

	mu      sync.Mutex
	entries map[string]assetcache.Entry // sha256 -> entry snapshot issued via URLForEntry (legacy form)
	byURL   map[string]assetcache.Entry // reconstructed original URL -> entry snapshot
	origins map[string]string           // origins URLForEntry has issued URLs for (key == value)
}

// startAssetLoopbackServer binds 127.0.0.1:0 and serves in the background.
func startAssetLoopbackServer(cache *assetcache.Cache, log *slog.Logger) (*assetLoopbackServer, error) {
	if cache == nil {
		return nil, fmt.Errorf("urlbridge: asset cache is nil")
	}
	if log == nil {
		log = slog.Default()
	}
	var tok [32]byte
	if _, err := rand.Read(tok[:]); err != nil {
		return nil, fmt.Errorf("urlbridge: asset server token: %w", err)
	}
	ln, baseURL, err := listenLoopbackHTTP()
	if err != nil {
		return nil, fmt.Errorf("urlbridge: asset server listen: %w", err)
	}
	s := &assetLoopbackServer{
		cache:           cache,
		log:             log,
		token:           hex.EncodeToString(tok[:]),
		baseURL:         baseURL,
		freshnessWindow: assetFreshnessWindow,
		entries:         map[string]assetcache.Entry{},
		byURL:           map[string]assetcache.Entry{},
		origins:         map[string]string{},
	}
	s.srv = &http.Server{
		Handler:           http.HandlerFunc(s.serveHTTP),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		if serveErr := s.srv.Serve(ln); serveErr != nil && serveErr != http.ErrServerClosed {
			s.log.Warn("urlbridge asset server: serve failed", "err", serveErr)
		}
	}()
	return s, nil
}

// Close stops the server (idempotent). In-flight responses get a short
// grace period, then are cut off.
func (s *assetLoopbackServer) Close() {
	if s == nil || !s.closed.CompareAndSwap(false, true) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.srv.Shutdown(ctx); err != nil {
		_ = s.srv.Close()
	}
}

// BaseURL returns the loopback base URL (no trailing slash).
func (s *assetLoopbackServer) BaseURL() string {
	if s == nil {
		return ""
	}
	return s.baseURL
}

// Stats returns a snapshot of the server's telemetry counters. Safe
// for concurrent use with serving; a nil server reports zeroes.
func (s *assetLoopbackServer) Stats() AssetServerStats {
	if s == nil {
		return AssetServerStats{}
	}
	return AssetServerStats{
		CacheHits:         s.counters.cacheHits.Load(),
		FollowUpDownloads: s.counters.followUpDownloads.Load(),
		Redirects:         s.counters.redirects.Load(),
		NotModified304:    s.counters.notModified304.Load(),
		Errors:            s.counters.errors.Load(),
		BytesServed:       s.counters.bytesServed.Load(),
	}
}

// URLForEntry registers entry's metadata snapshot and returns its
// loopback URL in the path-preserving form
// /ocx-asset/<token>/<b64url origin>/<original escaped path>[?<query>]
// (see the package comment). It fails for a closed server, an entry
// without a well-formed content hash, or an entry URL that is not a
// clean http/https asset URL — callers must then Fetch.continueRequest.
func (s *assetLoopbackServer) URLForEntry(entry assetcache.Entry) (string, bool) {
	if s == nil || s.closed.Load() {
		return "", false
	}
	sha := strings.ToLower(strings.TrimSpace(entry.SHA256))
	if !isSHA256Hex(sha) {
		return "", false
	}
	parts, ok := splitOriginalURL(entry.URL)
	if !ok {
		return "", false
	}
	e := cloneEntry(entry)
	e.SHA256 = sha
	s.registerEntry(parts.reconstructed, e)
	if entry.URL != parts.reconstructed {
		// The stored key may differ textually from the reconstruction
		// (e.g. scheme case); index the snapshot under both so a
		// lookup by either string hits.
		s.registerEntry(entry.URL, e)
	}
	s.issueOrigin(parts.origin)
	location := s.baseURL + assetServerPathPrefix + s.token + "/" +
		base64.RawURLEncoding.EncodeToString([]byte(parts.origin)) + parts.escapedPath
	if parts.rawQuery != "" {
		location += "?" + parts.rawQuery
	}
	return location, true
}

// issueOrigin records origin as one this server hands out URLs for.
func (s *assetLoopbackServer) issueOrigin(origin string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.origins[origin] = origin
}

// issuedOrigin returns the server's own copy of a requested origin, or
// false if no URL was ever issued for it.
func (s *assetLoopbackServer) issuedOrigin(requested string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	origin, ok := s.origins[requested]
	return origin, ok
}

// registerEntry snapshots entry under reconstructedURL (and under its
// sha for the legacy form). Safe for concurrent use.
func (s *assetLoopbackServer) registerEntry(reconstructedURL string, entry assetcache.Entry) {
	e := cloneEntry(entry)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.entries == nil {
		s.entries = map[string]assetcache.Entry{}
	}
	if s.byURL == nil {
		s.byURL = map[string]assetcache.Entry{}
	}
	if sha := strings.ToLower(strings.TrimSpace(e.SHA256)); isSHA256Hex(sha) {
		e.SHA256 = sha
		s.entries[sha] = e
	}
	if reconstructedURL != "" {
		s.byURL[reconstructedURL] = e
	}
}

// originalURLParts is a validated http/https URL split for minting and
// reconstructing loopback blob URLs.
type originalURLParts struct {
	origin        string // "scheme://host[:port]", scheme lower-case
	escapedPath   string // starts with '/', percent-encoding preserved
	rawQuery      string
	reconstructed string // origin + escapedPath [+ "?" + rawQuery]
}

// splitOriginalURL parses rawURL into its origin / escaped path /
// query parts, rejecting anything that is not a clean http/https URL
// with a host, no userinfo, and a traversal-free path (see
// validOriginalEscapedPath). Fragments are dropped: they are never
// sent to a server, so they cannot be reconstructed on the far side.
func splitOriginalURL(rawURL string) (originalURLParts, bool) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.User != nil || u.Host == "" || u.Hostname() == "" {
		return originalURLParts{}, false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return originalURLParts{}, false
	}
	escapedPath := u.EscapedPath()
	if escapedPath == "" {
		escapedPath = "/"
	}
	if !validOriginalEscapedPath(escapedPath) {
		return originalURLParts{}, false
	}
	parts := originalURLParts{
		origin:      scheme + "://" + u.Host,
		escapedPath: escapedPath,
		rawQuery:    u.RawQuery,
	}
	parts.reconstructed = parts.origin + parts.escapedPath
	if parts.rawQuery != "" {
		parts.reconstructed += "?" + parts.rawQuery
	}
	return parts, true
}

// validOriginalEscapedPath reports whether escapedPath (an absolute,
// percent-encoded URL path) is free of traversal tricks: it must
// start with '/', contain no backslash, no literal '?'/'#' (those
// belong to the query/fragment split), no control characters, and no
// "." or ".." segment — plain or percent-encoded (segments are
// checked after percent-decoding, so "%2e%2e", ".%2e" and
// "%2e%2e%2f" all decode to dot segments and are rejected). Finally
// path.Clean(decoded) must equal the decoded path, which also
// rejects "//", "/./" and trailing slashes: asset URLs name files,
// and a minted blob URL whose path the browser would normalize on
// resolution must round-trip byte-for-byte to the cache key.
func validOriginalEscapedPath(escapedPath string) bool {
	if !strings.HasPrefix(escapedPath, "/") || strings.Contains(escapedPath, "\\") || strings.ContainsAny(escapedPath, "?#") {
		return false
	}
	decoded, err := url.PathUnescape(escapedPath)
	if err != nil {
		return false
	}
	for i := 0; i < len(decoded); i++ {
		if decoded[i] < 0x20 || decoded[i] == 0x7f {
			return false
		}
	}
	if strings.Contains(decoded, "\\") {
		return false
	}
	for _, seg := range strings.Split(decoded, "/") {
		if seg == "." || seg == ".." {
			return false
		}
	}
	return path.Clean(decoded) == decoded
}

// decodeOriginSegment decodes and validates a base64url (no padding)
// origin segment. The decoded bytes must be exactly
// "scheme://host[:port]" with an http/https scheme (lower-case, as
// minted), a non-empty host, a valid numeric port when present, and
// no userinfo, path, query or fragment.
func decodeOriginSegment(seg string) (string, bool) {
	if seg == "" || strings.Contains(seg, "=") {
		return "", false
	}
	raw, err := base64.RawURLEncoding.DecodeString(seg)
	if err != nil {
		return "", false
	}
	origin := string(raw)
	if strings.ContainsAny(origin, " \t\r\n%\\@?#") {
		return "", false
	}
	u, err := url.Parse(origin)
	if err != nil || u.User != nil || u.Host == "" || u.Hostname() == "" || u.Opaque != "" ||
		u.Path != "" || u.RawPath != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	if scheme+"://"+u.Host != origin {
		return "", false
	}
	if port := u.Port(); port != "" {
		n, perr := strconv.Atoi(port)
		if perr != nil || n < 0 || n > 65535 {
			return "", false
		}
	}
	return origin, true
}

func isSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, r := range s {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') {
			return false
		}
	}
	return true
}

func cloneEntry(e assetcache.Entry) assetcache.Entry {
	if e.Headers != nil {
		h := make(map[string]string, len(e.Headers))
		for k, v := range e.Headers {
			h[k] = v
		}
		e.Headers = h
	}
	return e
}

// loopbackAssetServer returns the bridge's loopback asset server,
// starting it on first use when the asset cache is enabled. Start()
// calls it eagerly before Fetch.enable so redirects never race server
// startup; the lazy path covers paused-request handlers in tests and
// any future call site. A failed start is remembered: callers then fall
// back to Fetch.continueRequest for the bridge's lifetime instead of
// retrying a listen on every asset request.
func (b *Bridge) loopbackAssetServer() *assetLoopbackServer {
	if b.cfg.AssetCache == nil {
		return nil
	}
	b.assetSrvMu.Lock()
	defer b.assetSrvMu.Unlock()
	if b.assetSrvTried {
		return b.assetSrv
	}
	b.assetSrvTried = true
	srv, err := startAssetLoopbackServer(b.cfg.AssetCache, b.log)
	if err != nil {
		b.log.Warn("urlbridge asset cache: loopback asset server unavailable; assets fall back to network", "err", err)
		return nil
	}
	b.assetSrv = srv
	return srv
}

// assetServerIfStarted returns the already-started loopback server (or
// nil) without starting one.
func (b *Bridge) assetServerIfStarted() *assetLoopbackServer {
	b.assetSrvMu.Lock()
	defer b.assetSrvMu.Unlock()
	return b.assetSrv
}

// shutdownAssetServer stops the loopback asset server, if started. It
// is called from Bridge.Close; a later loopbackAssetServer call returns
// nil rather than resurrecting a server during teardown.
func (b *Bridge) shutdownAssetServer() {
	b.assetSrvMu.Lock()
	srv := b.assetSrv
	b.assetSrv = nil
	b.assetSrvTried = true
	b.assetSrvMu.Unlock()
	if srv != nil {
		srv.Close()
	}
}

// AssetLoopbackBaseURL returns this bridge's loopback asset server base
// URL (http://127.0.0.1:<port>), starting the server if the asset cache
// is enabled, or "" when there is no asset cache / startup failed.
func (b *Bridge) AssetLoopbackBaseURL() string {
	if srv := b.loopbackAssetServer(); srv != nil {
		return srv.BaseURL()
	}
	return ""
}

// AssetServerStats returns a snapshot of the bridge's loopback asset
// server telemetry (see AssetServerStats). It reports zeroes when no
// asset server has been started (asset cache disabled, startup failed,
// or the server has been shut down); it never starts a server — Start
// starts one eagerly before Fetch.enable when the cache is enabled.
func (b *Bridge) AssetServerStats() AssetServerStats {
	if b == nil {
		return AssetServerStats{}
	}
	if srv := b.assetServerIfStarted(); srv != nil {
		return srv.Stats()
	}
	return AssetServerStats{}
}

// resolveEntry returns the entry to serve for sha (legacy form): the
// snapshot issued for a redirect when one exists (it carries the exact
// Content-Type / replay headers of the URL the page asked for),
// revalidated against the cache index so an evicted blob is never
// served. Without a snapshot it falls back to the indexed entry for
// the sha.
func (s *assetLoopbackServer) resolveEntry(sha string) (assetcache.Entry, bool) {
	s.mu.Lock()
	snap, issued := s.entries[sha]
	s.mu.Unlock()
	indexed, ok := s.cache.EntryBySHA256(sha)
	if !ok {
		return assetcache.Entry{}, false
	}
	if issued {
		// Same sha means same immutable bytes; only trust the snapshot
		// while its blob still resolves inside the cache.
		if _, ok := s.cache.BlobPath(snap); ok {
			return snap, true
		}
	}
	return indexed, true
}

// resolveEntryByURL returns the indexed entry for the reconstructed
// original URL: the snapshot issued for that URL when one exists and
// still matches the indexed sha (it carries the exact Content-Type /
// replay headers of the URL the page asked for), else the indexed
// entry itself. Both paths require BlobPath to resolve (regular file,
// size matches), so a truncated or evicted blob is a miss, not a
// stale serve. This lookup alone neither re-hashes nor revalidates;
// ensureIndexedFresh layers those on for GET/HEAD hits outside the
// freshness window (see the file comment), and DownloadOnceEntry on
// the miss path verifies by streaming before anything is served.
func (s *assetLoopbackServer) resolveEntryByURL(reconstructedURL string) (assetcache.Entry, bool) {
	s.mu.Lock()
	snap, issued := s.byURL[reconstructedURL]
	s.mu.Unlock()
	indexed, ok := s.cache.EntryByURL(reconstructedURL)
	if !ok {
		return assetcache.Entry{}, false
	}
	if issued && strings.EqualFold(snap.SHA256, indexed.SHA256) {
		if _, ok := s.cache.BlobPath(snap); ok {
			return snap, true
		}
	}
	if _, ok := s.cache.BlobPath(indexed); ok {
		return indexed, true
	}
	return assetcache.Entry{}, false
}

func (s *assetLoopbackServer) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == assetStatsPath {
		s.serveStats(w, r)
		return
	}
	parsed, ok := s.parseAssetPath(r.URL.EscapedPath(), r.URL.RawQuery)
	if !ok {
		s.counters.errors.Add(1)
		http.NotFound(w, r)
		return
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		// handled below
	default:
		s.counters.errors.Add(1)
		w.Header().Set("Allow", "GET, HEAD, OPTIONS")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Legacy /<sha256> form: indexed-only, no origin to fall back to.
	if parsed.oldSHA != "" {
		entry, ok := s.resolveEntry(parsed.oldSHA)
		if !ok {
			s.counters.errors.Add(1)
			http.NotFound(w, r)
			return
		}
		if r.Method == http.MethodOptions {
			s.writePreflight(w, r, &entry)
			return
		}
		// Same when-stale integrity check as the path-preserving form
		// (see ensureIndexedFresh), minus origin revalidation: nothing
		// mints this form any more, and it has no origin to fall back
		// to, so a failed verification is a 404 (VerifiedEntry has
		// already deleted the corrupt entry).
		if !s.cache.RecentlyVerified(entry.URL, entry.SHA256, s.freshness()) {
			verified, verifiedOK := s.cache.VerifiedEntry(entry.URL)
			if !verifiedOK {
				s.counters.errors.Add(1)
				http.NotFound(w, r)
				return
			}
			if !strings.EqualFold(verified.SHA256, entry.SHA256) {
				entry = verified
			}
		}
		s.serveBlob(w, r, entry, func() (assetcache.Entry, bool) {
			return s.cache.EntryBySHA256(parsed.oldSHA)
		})
		return
	}

	if r.Method == http.MethodOptions {
		// A preflight must neither trigger a download nor be
		// redirected (redirects on preflight break CORS). Answer
		// from the indexed entry when there is one; otherwise answer
		// generically and let the following GET/HEAD decide (it will
		// download, serve, or 302 to the origin).
		if entry, found := s.resolveEntryByURL(parsed.reconstructed); found {
			s.writePreflight(w, r, &entry)
		} else {
			s.writePreflight(w, r, nil)
		}
		return
	}

	entry, found := s.resolveEntryByURL(parsed.reconstructed)
	status := assetCacheHit
	if !found {
		// Follow-up relative request (or a blob whose entry was
		// evicted/corrupted since issue): obtain it through the
		// cache like the paused-request miss path, or 302 to the
		// origin when that is not possible. downloadFollowUp writes
		// the redirect itself on failure.
		entry, found = s.downloadFollowUp(w, r, parsed)
		if !found {
			return
		}
		status = assetCacheFollowUp
	} else {
		// Indexed hit reached directly (the fetched blob URL itself,
		// or a relative follow-up resolved against it) bypassing the
		// paused handler: re-verify/revalidate when stale instead of
		// serving blindly (see ensureIndexedFresh).
		fresh, action := s.ensureIndexedFresh(w, r, parsed, entry)
		switch action {
		case freshServe:
			entry = fresh
		case freshRedirect:
			return // redirect already written
		case freshMiss:
			entry, found = s.downloadFollowUp(w, r, parsed)
			if !found {
				return
			}
			status = assetCacheFollowUp
		}
	}
	s.serveBlobWithStatus(w, r, entry, func() (assetcache.Entry, bool) {
		return s.resolveEntryByURL(parsed.reconstructed)
	}, status)
}

// freshness returns the effective freshness window (test override or
// the production default).
func (s *assetLoopbackServer) freshness() time.Duration {
	if s.freshnessWindow > 0 {
		return s.freshnessWindow
	}
	return assetFreshnessWindow
}

// freshEntryAction tells serveHTTP what ensureIndexedFresh decided.
type freshEntryAction int

const (
	freshServe    freshEntryAction = iota // serve the returned entry
	freshRedirect                         // response already written (302 to origin)
	freshMiss                             // obtain via downloadFollowUp (corrupt/evicted)
)

// ensureIndexedFresh applies the paused-hit integrity + revalidation
// semantics to a path-preserving indexed hit that reached this server
// directly (relative follow-ups bypass the CDP Fetch handler):
//
//   - Recently stored/revalidated AND recently streaming-verified
//     (cache stamps within s.freshness()): serve as-is. This is the
//     redirect follow-up right after the paused handler revalidated,
//     so no duplicate conditional GET or 96 MB re-hash is issued.
//   - Not recently verified: streaming-verify via VerifiedEntry. A
//     mismatch deletes the corrupt entry (existing corrupt-removal
//     semantics) and reports freshMiss, so the caller obtains the blob
//     through downloadFollowUp and corrupt bytes are never served.
//   - Not recently revalidated: RevalidateEntry under
//     revalidateTimeout (concurrent calls coalesced in the cache).
//     Unchanged/unreachable serve the (verified) entry — unreachable
//     includes the timeout case — a changed 200 serves the replaced
//     entry, and FallbackToNetwork (e.g. origin 404) or an error
//     answers 302 to the reconstructed origin URL exactly like the
//     non-cacheable follow-up case; the browser's origin request then
//     re-enters the paused handler, which continues it, so there is no
//     loop. A successful revalidation refreshes the issued snapshot.
func (s *assetLoopbackServer) ensureIndexedFresh(w http.ResponseWriter, r *http.Request, parsed parsedAssetRequest, entry assetcache.Entry) (assetcache.Entry, freshEntryAction) {
	reconstructed := parsed.reconstructed
	window := s.freshness()
	if s.cache.RecentlyVerified(reconstructed, entry.SHA256, window) &&
		s.cache.RecentlyRevalidated(reconstructed, entry.SHA256, window) {
		return entry, freshServe
	}

	current := entry
	if !s.cache.RecentlyVerified(reconstructed, entry.SHA256, window) {
		verified, ok := s.cache.VerifiedEntry(reconstructed)
		if !ok {
			return assetcache.Entry{}, freshMiss
		}
		if !strings.EqualFold(verified.SHA256, entry.SHA256) {
			// Indexed blob changed under the snapshot: serve indexed.
			current = verified
		}
		// Same sha: keep the snapshot entry (its replay headers are
		// the ones issued for this URL).
	}

	if s.cache.RecentlyRevalidated(reconstructed, current.SHA256, window) {
		return current, freshServe
	}
	ctx, cancel := context.WithTimeout(r.Context(), revalidateTimeout)
	res, err := s.cache.RevalidateEntry(ctx, reconstructed, current)
	cancel()
	if err != nil {
		s.log.Warn("urlbridge asset server: indexed-hit revalidation failed, redirecting to origin", "err", err, "url", withoutQuery(reconstructed))
		s.redirectToOrigin(w, r, reconstructed)
		return assetcache.Entry{}, freshRedirect
	}
	switch res.Outcome {
	case assetcache.ServedUnchanged, assetcache.ServedUpdated, assetcache.ServedCachedOriginUnreachable:
		s.registerEntry(reconstructed, res.Entry)
		return res.Entry, freshServe
	default: // FallbackToNetwork (origin 404 and other non-cacheable statuses)
		s.redirectToOrigin(w, r, reconstructed)
		return assetcache.Entry{}, freshRedirect
	}
}

// writePreflight answers a CORS preflight for a blob URL. entry may be
// nil (no indexed entry): the CORS grant then comes from the request
// Origin alone (setCORSHeaders with no stored headers).
func (s *assetLoopbackServer) writePreflight(w http.ResponseWriter, r *http.Request, entry *assetcache.Entry) {
	s.setCORSHeaders(w, r, entry)
	w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
	if reqHeaders := r.Header.Get("Access-Control-Request-Headers"); reqHeaders != "" {
		w.Header().Set("Access-Control-Allow-Headers", reqHeaders)
	}
	w.Header().Set("Access-Control-Max-Age", "86400")
	w.WriteHeader(http.StatusNoContent)
}

// downloadFollowUp handles a GET/HEAD for a reconstructed URL with no
// servable indexed entry. Cacheable URLs are obtained once through the
// cache (DownloadOnceEntry: singleflighted, stream-hashed and
// streaming-verified, CacheableURL allowlist enforced inside, so
// learner bundles, /api/, HTML and audio are never cached) and the
// verified entry is returned for serving. Non-cacheable URLs and any
// download failure answer 302 to the reconstructed origin URL instead
// and report found=false. The redirect is written here; the caller
// must return without serving.
func (s *assetLoopbackServer) downloadFollowUp(w http.ResponseWriter, r *http.Request, parsed parsedAssetRequest) (assetcache.Entry, bool) {
	reconstructed := parsed.reconstructed
	if !assetcache.CacheableURL(reconstructed) {
		s.redirectToOrigin(w, r, reconstructed)
		return assetcache.Entry{}, false
	}
	ctx, cancel := context.WithTimeout(r.Context(), missDownloadTimeout)
	entry, stored, err := s.cache.DownloadOnceEntry(ctx, reconstructed)
	cancel()
	if err != nil {
		s.log.Warn("urlbridge asset server: follow-up download failed, redirecting to origin", "err", err, "url", withoutQuery(reconstructed))
		s.redirectToOrigin(w, r, reconstructed)
		return assetcache.Entry{}, false
	}
	if !stored {
		s.redirectToOrigin(w, r, reconstructed)
		return assetcache.Entry{}, false
	}
	if _, ok := s.cache.BlobPath(entry); !ok {
		s.redirectToOrigin(w, r, reconstructed)
		return assetcache.Entry{}, false
	}
	s.registerEntry(reconstructed, entry)
	s.counters.followUpDownloads.Add(1)
	return entry, true
}

// redirectToOrigin answers a follow-up GET/HEAD with a 302 to the
// reconstructed origin URL so the browser loads it normally. The
// target is an origin this server issued a URL for plus the validated
// path, so it can never point outside those origins. The
// CORS grant mirrors the blob responses (echoed request Origin, never
// "*" with credentials) so CORS-mode fetches accept the redirect, and
// no-store keeps the browser from caching the loopback->origin hop.
func (s *assetLoopbackServer) redirectToOrigin(w http.ResponseWriter, r *http.Request, reconstructed string) {
	s.counters.redirects.Add(1)
	s.setCORSHeaders(w, r, nil)
	w.Header().Set(assetCacheHeader, string(assetCacheRedirect))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Location", reconstructed)
	w.WriteHeader(http.StatusFound)
}

// serveBlob streams entry's blob for a GET/HEAD as an indexed cache
// hit (HIT); serveBlobWithStatus is the status-aware form.
func (s *assetLoopbackServer) serveBlob(w http.ResponseWriter, r *http.Request, entry assetcache.Entry, retry func() (assetcache.Entry, bool)) {
	s.serveBlobWithStatus(w, r, entry, retry, assetCacheHit)
}

// serveBlobWithStatus streams entry's blob for a GET/HEAD, replaying
// the recorded headers and letting retry supply a fresh indexed entry
// once if the snapshot's blob no longer opens (eviction race). The
// blob is opened through assetcache.OpenBlob, which confines the
// open to the cache directory (os.OpenInRoot) after validating the
// content-addressed name, so no request-derived path is ever passed
// to os.Open.
//
// status (HIT or FOLLOWUP) is reported in X-OpenCloudXR-Cache and
// drives telemetry: a served HIT increments CacheHits here (a
// FOLLOWUP was already counted by downloadFollowUp when the blob was
// obtained), BytesServed grows by the body bytes actually written,
// and a conditional request answered 304 increments NotModified304
// instead. The ETag is derived from the entry's verified SHA-256
// (etagForEntry); a matching If-None-Match (or If-Modified-Since when
// no If-None-Match is present) short-circuits to a bodiless 304 with
// CORS headers intact before ServeContent sees the request.
func (s *assetLoopbackServer) serveBlobWithStatus(w http.ResponseWriter, r *http.Request, entry assetcache.Entry, retry func() (assetcache.Entry, bool), status assetCacheStatus) {
	f, ok := s.cache.OpenBlob(entry)
	if !ok && retry != nil {
		if fresh, freshOK := retry(); freshOK {
			entry = fresh
			f, ok = s.cache.OpenBlob(entry)
		}
	}
	if !ok {
		s.counters.errors.Add(1)
		http.NotFound(w, r)
		return
	}
	defer func() { _ = f.Close() }()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		s.counters.errors.Add(1)
		http.NotFound(w, r)
		return
	}

	s.setCORSHeaders(w, r, &entry)
	if ct := entryContentType(entry); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	// Empty here means "let http.ServeContent sniff the first bytes".
	if entry.ContentEncoding != "" {
		w.Header().Set("Content-Encoding", entry.ContentEncoding)
	}
	// Replay the recorded CORS allowlist (minus the headers this server
	// owns: ACAO/ACAC are recomputed per request, CORP is forced below,
	// ETag and X-OpenCloudXR-Cache are set by this server afterwards).
	for name, value := range entry.Headers {
		switch strings.ToLower(name) {
		case "access-control-allow-origin", "access-control-allow-credentials", "cross-origin-resource-policy", "vary", "etag", "x-opencloudxr-cache":
			continue
		}
		w.Header().Set(name, value)
	}
	if v := varyWithOrigin(entry.Headers); v != "" {
		w.Header().Set("Vary", v)
	}
	w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
	// The Go cache is authoritative; never let the browser HTTP cache
	// store (or revalidate) a loopback blob URL.
	w.Header().Set("Cache-Control", "no-store")
	if etag := etagForEntry(entry); etag != "" {
		w.Header().Set("ETag", etag)
	}

	// Conditional fast-path: a matching If-None-Match (weak
	// comparison) needs no body bytes from disk at all. Handling it
	// here (rather than relying on ServeContent) also covers the
	// recorded origin ETag and a bare SHA, and lets the 304 carry the
	// REVALIDATED marker. CORS / ETag / Cache-Control above are
	// already in place, as a 304 response requires.
	if (r.Method == http.MethodGet || r.Method == http.MethodHead) && notModifiedForRequest(r, entry, fi.ModTime()) {
		s.counters.notModified304.Add(1)
		w.Header().Set(assetCacheHeader, string(assetCacheRevalidated))
		w.Header().Del("Content-Length")
		w.WriteHeader(http.StatusNotModified)
		return
	}

	w.Header().Set(assetCacheHeader, string(status))
	cw := &countingResponseWriter{ResponseWriter: w}
	// ServeContent provides Range, HEAD and any remaining conditional
	// handling and streams from disk; the modtime is the blob's own.
	// entry.File is the validated content-addressed base name
	// (OpenBlob rejected anything else), so it needs no path.Base.
	// The counting wrapper implements io.ReaderFrom by delegating to
	// the underlying writer when it has one, so ServeContent keeps
	// its sendfile path for large blobs while bytes stay counted.
	http.ServeContent(cw, r, entry.File, fi.ModTime(), f)
	code := cw.status
	if code == 0 {
		code = http.StatusOK
	}
	switch code {
	case http.StatusOK, http.StatusPartialContent:
		if status == assetCacheHit {
			s.counters.cacheHits.Add(1)
		}
		if cw.bytes > 0 {
			s.counters.bytesServed.Add(uint64(cw.bytes))
		}
	case http.StatusNotModified:
		// ServeContent answered a conditional form we did not
		// pre-empt above.
		s.counters.notModified304.Add(1)
	default:
		s.counters.errors.Add(1)
	}
}

// etagForEntry derives the loopback response ETag from the entry's
// verified SHA-256: a strong validator `"<sha256>"`. The origin ETag
// recorded at store time is deliberately not replayed here — the
// SHA-256 is a validator for the exact bytes this server serves, so
// it changes iff the blob changes — it falls back to the recorded
// origin ETag only for an entry without a well-formed SHA-256.
func etagForEntry(entry assetcache.Entry) string {
	if sha := strings.ToLower(strings.TrimSpace(entry.SHA256)); isSHA256Hex(sha) {
		return `"` + sha + `"`
	}
	return strings.TrimSpace(entry.ETag)
}

// normalizeETag strips surrounding whitespace and any "W/" weak
// prefix for weak comparison (RFC 9110 §8.8.3.2).
func normalizeETag(v string) string {
	v = strings.TrimSpace(v)
	if len(v) >= 2 && (v[:2] == "W/" || v[:2] == "w/") {
		v = strings.TrimSpace(v[2:])
	}
	return v
}

// ifNoneMatchMatches reports whether an If-None-Match header value
// matches entry's current validator under weak comparison. The
// value may be "*" (matches any current representation), a single
// entity-tag, or a comma-separated list. Besides the server's
// SHA-derived ETag, the recorded origin ETag is accepted (clients
// that conditionalised against the origin response keep working),
// as is the bare unquoted SHA-256.
func ifNoneMatchMatches(header string, entry assetcache.Entry) bool {
	if strings.TrimSpace(header) == "" {
		return false
	}
	sha := strings.ToLower(strings.TrimSpace(entry.SHA256))
	current := normalizeETag(etagForEntry(entry))
	origin := normalizeETag(entry.ETag)
	for _, part := range strings.Split(header, ",") {
		cand := normalizeETag(part)
		if cand == "" {
			continue
		}
		if cand == "*" {
			return true
		}
		if current != "" && cand == current {
			return true
		}
		if origin != "" && cand == origin {
			return true
		}
		if bare := strings.Trim(cand, `"`); bare != "" {
			if sha != "" && bare == sha {
				return true
			}
			if origin != "" && bare == strings.Trim(origin, `"`) {
				return true
			}
		}
	}
	return false
}

// notModifiedForRequest reports whether r's conditional headers are
// satisfied by the blob as of modtime: a matching If-None-Match, or
// (only when no If-None-Match is present, per RFC 9110 §13.2.2) an
// If-Modified-Since at or after the blob's modtime truncated to
// seconds, mirroring http.ServeContent.
func notModifiedForRequest(r *http.Request, entry assetcache.Entry, modtime time.Time) bool {
	if ifNoneMatchMatches(r.Header.Get("If-None-Match"), entry) {
		return true
	}
	if r.Header.Get("If-None-Match") != "" {
		return false
	}
	ims := strings.TrimSpace(r.Header.Get("If-Modified-Since"))
	if ims == "" {
		return false
	}
	t, err := http.ParseTime(ims)
	if err != nil {
		return false
	}
	return !modtime.Truncate(time.Second).After(t)
}

// countingResponseWriter records the status code and body byte count
// written through it, for telemetry. It is used only by the serving
// goroutine for one request, so no synchronisation is needed.
type countingResponseWriter struct {
	http.ResponseWriter
	status int
	bytes  int64
}

func (w *countingResponseWriter) WriteHeader(code int) {
	if w.status != 0 {
		return
	}
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *countingResponseWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	n, err := w.ResponseWriter.Write(p)
	w.bytes += int64(n)
	return n, err
}

// ReadFrom delegates to the underlying writer's ReaderFrom when it
// has one (the real server's sendfile path for large blobs),
// counting the bytes either way. The generic fallback copies
// through Write, which counts.
func (w *countingResponseWriter) ReadFrom(r io.Reader) (int64, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	if rf, ok := w.ResponseWriter.(io.ReaderFrom); ok {
		n, err := rf.ReadFrom(r)
		w.bytes += n
		return n, err
	}
	var written int64
	var buf [32 * 1024]byte
	for {
		nr, readErr := r.Read(buf[:])
		if nr > 0 {
			nw, writeErr := w.Write(buf[:nr])
			written += int64(nw)
			if writeErr != nil {
				return written, writeErr
			}
			if nw != nr {
				return written, io.ErrShortWrite
			}
		}
		if readErr == io.EOF {
			return written, nil
		}
		if readErr != nil {
			return written, readErr
		}
	}
}

// serveStats answers GET /__opencloudxr/stats with the counters
// snapshot as JSON. Loopback-only is enforced per request (loopback
// RemoteAddr) on top of the listener being bound to 127.0.0.1, no
// token is required, and the body contains counts only. Requests to
// this endpoint never move the counters they report.
func (s *assetLoopbackServer) serveStats(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRemoteAddr(r.RemoteAddr) {
		http.Error(w, "stats endpoint is loopback-only", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(s.Stats())
}

// isLoopbackRemoteAddr reports whether remote ("host:port") belongs
// to a loopback IP (127.0.0.0/8 or ::1).
func isLoopbackRemoteAddr(remote string) bool {
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		host = remote
	}
	ip := net.ParseIP(strings.Trim(strings.TrimSpace(host), "[]"))
	return ip != nil && ip.IsLoopback()
}

// parsedAssetRequest is a validated /ocx-asset/ path: either the
// legacy sha form (oldSHA set, nothing else) or the path-preserving
// form (origin + escapedPath + rawQuery, with reconstructed the exact
// cache-index key they rebuild).
type parsedAssetRequest struct {
	oldSHA        string
	origin        string
	escapedPath   string
	reconstructed string
}

// parseAssetPath validates an escaped /ocx-asset/ path strictly:
// /ocx-asset/<token>/<sha256> (legacy), or /ocx-asset/<token><b64url
// origin>/<original path> where the path passes
// validOriginalEscapedPath. The token is compared in constant time.
// rawQuery is the request's raw query string, folded into the
// reconstructed URL (cache keys include the query). Anything else —
// wrong prefix, wrong token, invalid base64/origin, traversal — is
// not a match.
func (s *assetLoopbackServer) parseAssetPath(escapedPath, rawQuery string) (parsedAssetRequest, bool) {
	rest, ok := strings.CutPrefix(escapedPath, assetServerPathPrefix)
	if !ok {
		return parsedAssetRequest{}, false
	}
	token, remainder, found := strings.Cut(rest, "/")
	if !found || remainder == "" {
		return parsedAssetRequest{}, false
	}
	if len(token) != len(s.token) || subtle.ConstantTimeCompare([]byte(token), []byte(s.token)) != 1 {
		return parsedAssetRequest{}, false
	}
	if !strings.Contains(remainder, "/") {
		sha := strings.ToLower(remainder)
		if !isSHA256Hex(sha) {
			return parsedAssetRequest{}, false
		}
		return parsedAssetRequest{oldSHA: sha}, true
	}
	originSeg, origPath, found := strings.Cut(remainder, "/")
	if !found {
		return parsedAssetRequest{}, false
	}
	requested, ok := decodeOriginSegment(originSeg)
	if !ok {
		return parsedAssetRequest{}, false
	}
	origin, ok := s.issuedOrigin(requested)
	if !ok {
		return parsedAssetRequest{}, false
	}
	origEscapedPath := "/" + origPath
	if !validOriginalEscapedPath(origEscapedPath) {
		return parsedAssetRequest{}, false
	}
	reconstructed := origin + origEscapedPath
	if rawQuery != "" {
		reconstructed += "?" + rawQuery
	}
	return parsedAssetRequest{
		origin:        origin,
		escapedPath:   origEscapedPath,
		reconstructed: reconstructed,
	}, true
}

// setCORSHeaders applies the per-request CORS policy shared with the 302
// fulfilment (see resolveAllowOrigin): echo a specific Origin, never
// combine "*" with credentials. entry may be nil (defensive; callers
// pass the resolved entry).
func (s *assetLoopbackServer) setCORSHeaders(w http.ResponseWriter, r *http.Request, entry *assetcache.Entry) {
	origin := ""
	if r != nil {
		origin = r.Header.Get("Origin")
	}
	var headers map[string]string
	if entry != nil {
		headers = entry.Headers
	}
	acao, credentials := resolveAllowOrigin(origin, headers)
	if acao != "" {
		w.Header().Set("Access-Control-Allow-Origin", acao)
	}
	if credentials {
		w.Header().Set("Access-Control-Allow-Credentials", "true")
	}
	if origin != "" && origin != "null" {
		w.Header().Add("Vary", "Origin")
	}
}

// resolveAllowOrigin picks the Access-Control-Allow-Origin value for a
// request/response pair, reporting whether Access-Control-Allow-
// Credentials: true should accompany it.
//
//   - A specific request Origin is echoed exactly (never "*"), and
//     because the loopback server is token-gated, stores no cookies
//     and only serves cacheable static blobs (Authorization-bearing
//     requests are never cached or served — see handlePausedRequest),
//     credentialed reads are accompanied by ACAC "true". Echo+ACAC is
//     what a credentials:"include" fetch needs after the cross-origin
//     redirect to loopback; cookies are never needed by, stored in, or
//     leaked through this server. OpenClinXR's own loaders run
//     same-origin (three FileLoader default) or anonymous CORS
//     (ImageLoader) with no withCredentials opt-in, so in practice no
//     cookie crosses — echoing simply keeps other pages correct.
//   - Without a request Origin, the origin's recorded ACAO is replayed
//     (with its recorded ACAC), and with neither, "*" without
//     credentials — the permissive default for same-origin loopback
//     dev servers whose responses needed no ACAO at all.
func resolveAllowOrigin(requestOrigin string, entryHeaders map[string]string) (acao string, credentials bool) {
	if o := strings.TrimSpace(requestOrigin); o != "" && o != "null" {
		return o, true
	}
	stored := headerFromMap(entryHeaders, "Access-Control-Allow-Origin")
	if stored != "" {
		acac := headerFromMap(entryHeaders, "Access-Control-Allow-Credentials")
		return stored, stored != "*" && strings.EqualFold(strings.TrimSpace(acac), "true")
	}
	return "*", false
}

func headerFromMap(headers map[string]string, name string) string {
	for k, v := range headers {
		if strings.EqualFold(k, name) {
			return v
		}
	}
	return ""
}

// varyWithOrigin merges a stored Vary value with Origin (this server's
// ACAO varies by request Origin, so caches must key on it).
func varyWithOrigin(headers map[string]string) string {
	v := headerFromMap(headers, "Vary")
	if v == "" {
		return ""
	}
	for _, tok := range strings.Split(v, ",") {
		if strings.EqualFold(strings.TrimSpace(tok), "Origin") {
			return v
		}
	}
	return v + ", Origin"
}

// entryContentType resolves the Content-Type to serve for entry: the
// origin's recorded value, else the type implied by the original URL's
// extension. Empty means the caller should let ServeContent sniff.
func entryContentType(entry assetcache.Entry) string {
	if entry.ContentType != "" {
		return entry.ContentType
	}
	if u, err := url.Parse(entry.URL); err == nil {
		if ct := mime.TypeByExtension(path.Ext(u.Path)); ct != "" {
			return ct
		}
	}
	return ""
}
