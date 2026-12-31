package urlbridge

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/simnova/open-cloudxr/internal/assetcache"
)

// IS-82 asset pre-download serving path.
//
// When Config.AssetCache is set, Start enables the CDP Fetch domain (Request
// stage, patterns limited to asset extensions) BEFORE Page.navigate, so every
// asset request the page issues — regardless of which loader issued it
// (three.js GLTFLoader, xr-asset-loading, TextureLoader, fetch) — pauses at
// the network layer in host Chromium. The pause handler runs on its own
// goroutine (never the CDP pump, never the 90 Hz pose/frame path):
//
//   - cacheable GET with a verified cached entry: revalidate against the
//     origin (conditional GET), then answer it straight from the verified
//     entry — JSON responses (see isJSONEntry) are fulfilled inline with
//     their body, everything else with a 302 redirect to the loopback
//     asset server (asset_server.go), which streams the cached/updated
//     blob from disk with the origin's Content-Type / Content-Encoding /
//     CORS headers preserved, so loaders decode bytes identically.
//   - cacheable GET on a miss: keep the request paused, download the asset
//     exactly once through the cache (singleflighted, streaming to .part
//     with sha256 recorded), then answer it the same way. Downloading
//     in Go instead of continuing the request avoids fetching every miss
//     twice from the origin (once by Chromium, once by a background
//     cache warm). If the download fails or the response is not
//     cacheable (404, no-store, ...), fall back to Fetch.continueRequest
//     so the page's normal loading and its own fallbacks (e.g. missing
//     LOD sibling -> high tier) are preserved.
//   - anything else (non-GET, Range, Authorization-bearing, non-asset URL,
//     a request for the loopback server itself, any error):
//     Fetch.continueRequest. Cache trouble can never break page loading,
//     and a paused request is never held past its bounded
//     download/revalidation timeout.
//
// Non-JSON bodies never travel over CDP: they are answered with a 302
// to the loopback server (below). JSON is the deliberate exception,
// because a redirect rewrites response.url to the loopback origin and
// any root-relative follow-up resolved against it then keeps the
// loopback origin with the original path (live smoke4: the body-LOD
// full-tier swap resolved "/generated-humanoids/<actor>.glb" against
// the loopback manifest URL, 404ed there, and the 56/86/96 MB full
// GLBs were never loaded or prefetched). JSON manifests/catalogs are
// tiny (hundreds of bytes to a few KB), so — capped at
// jsonBodyFulfillMaxBytes, past which the 302 path is used — they are
// fulfilled inline (200 + base64 body), keeping the original
// response.url. The earlier base64 Fetch.fulfillRequest failure still
// bounds this: it failed live on the largest GLBs (86/96 MB ->
// ~115-128 MB base64: "write: connection reset by peer" / "broken
// pipe" on the CDP socket), which is exactly why large/non-JSON bodies
// keep the 302 form (a few hundred bytes regardless of asset size; the
// browser streams the blob from the loopback server instead).
// Integrity is unchanged in both forms: the entry's sha256 is verified
// (streaming) before anything is served — GetEntry on a hit, the .part
// stream hash plus a streaming verify on a miss/update, and cache.Get
// re-verifying the bytes read for a JSON body fulfilment — and the
// loopback server then serves the immutable, content-addressed blob
// named by that hash. Relative follow-up requests resolved against a
// redirected (non-JSON) response.url reach the loopback server
// directly (bypassing this handler), so the server
// revalidates/re-verifies stale indexed hits itself inside the same
// freshness window — see asset_server.go. See asset_server.go for the
// loopback server's mixed-content/CSP/credential reasoning.

// revalidateTimeout bounds one paused-request revalidation. On expiry the
// origin counts as unreachable and the verified cached copy is served; a
// hung origin therefore stalls a paused asset request by at most this long
// (a changed large body that cannot transfer within it likewise serves the
// previous verified copy this session, with the partial stream discarded).
const revalidateTimeout = 5 * time.Second

// assetFreshnessWindow is the loopback asset server's freshness window
// (see asset_server.go): an indexed hit whose entry was stored or
// revalidated against the origin — and streaming-verified — within this
// window is served as-is, so the browser's redirect follow-up to the
// loopback server does not duplicate the paused handler's just-completed
// revalidation (and 96 MB re-hash). Outside the window the loopback
// server verifies (unless recently verified) and revalidates exactly
// like the paused-hit path above. The paused handler itself never
// consults the window: it always revalidates unconditionally.
const assetFreshnessWindow = 10 * time.Second

// missDownloadTimeout bounds one paused-request miss download. The page
// would block on Chromium's own fetch for roughly the same transfer, so
// the bound is generous enough for a large GLB over a slow link, while a
// hung origin still unpauses (via Fetch.continueRequest) within it.
const missDownloadTimeout = 2 * time.Minute

// jsonBodyFulfillMaxBytes caps the stored size of a JSON body fulfilled
// inline over CDP (200 + base64). At 8 MiB stored the base64 CDP message
// is ~10.7 MiB — orders of magnitude below the ~115-128 MiB messages
// that failed live on the largest GLBs — and real LOD/skin manifests
// are hundreds of bytes to a few KB. A JSON body larger than this is
// not loaded for fulfilment: it falls back to the 302-to-loopback path
// (with the response.url change that implies), because pushing an
// arbitrarily large body through one CDP message is the failure mode
// the redirect exists to avoid.
const jsonBodyFulfillMaxBytes int64 = 8 << 20

// assetURLPatterns limit Fetch pauses to asset-looking URLs. The precise
// eligibility decision (extensions, learner-bundle/API/HTML/audio denies)
// is re-checked in Go via assetcache.CacheableURL before anything is
// cached or served; over-matched pauses are continued immediately.
var assetURLPatterns = []string{
	"*.glb*", "*.gltf*", "*.bin*", "*.ktx2*",
	"*.png*", "*.jpg*", "*.jpeg*", "*.webp*",
	"*.cxrhair*", "*.hdr*", "*.wasm*",
	"*generated-humanoids*",
}

// fetchEnableParams builds the Fetch.enable parameters.
func fetchEnableParams() map[string]any {
	patterns := make([]any, 0, len(assetURLPatterns))
	for _, p := range assetURLPatterns {
		patterns = append(patterns, map[string]any{
			"urlPattern":   p,
			"requestStage": "Request",
		})
	}
	return map[string]any{"patterns": patterns}
}

// pausedRequest is the subset of a Fetch.requestPaused event we act on.
type pausedRequest struct {
	RequestID string
	URL       string
	Method    string
	Headers   map[string]string
}

func parsePausedRequest(raw json.RawMessage) (pausedRequest, bool) {
	var p struct {
		RequestID string `json:"requestId"`
		Request   struct {
			URL     string            `json:"url"`
			Method  string            `json:"method"`
			Headers map[string]string `json:"headers"`
		} `json:"request"`
	}
	if err := json.Unmarshal(raw, &p); err != nil || p.RequestID == "" {
		return pausedRequest{}, false
	}
	return pausedRequest{
		RequestID: p.RequestID,
		URL:       p.Request.URL,
		Method:    p.Request.Method,
		Headers:   p.Request.Headers,
	}, true
}

// headerValue looks up a header case-insensitively.
func headerValue(headers map[string]string, name string) (string, bool) {
	for k, v := range headers {
		if strings.EqualFold(k, name) {
			return v, true
		}
	}
	return "", false
}

// handlePausedRequest decides fulfill vs. continue for one paused request.
// send issues one CDP command (production: Bridge.cdpCall; tests: a fake).
// It never panics on bad input and always resolves the pause exactly once.
func (b *Bridge) handlePausedRequest(ctx context.Context, pr pausedRequest, send func(method string, params map[string]any) error) {
	continueRequest := func() {
		_ = send("Fetch.continueRequest", map[string]any{"requestId": pr.RequestID})
	}

	cache := b.cfg.AssetCache
	if cache == nil {
		continueRequest()
		return
	}
	// Never intercept our own loopback redirect target: the browser's
	// follow-up GET to the asset server is a real request and must reach
	// it directly. The blob path preserves the original path — extension
	// (.glb, .json, ...) and query string (?v=...) included — so the
	// Fetch patterns DO match it again; this prefix guard is what keeps
	// it out of the cache path (a HasPrefix test covers the query too:
	// it follows the path). The server is started before Fetch.enable
	// (see loopbackAssetServer), so the guard is armed before any
	// redirect can be issued.
	if srv := b.assetServerIfStarted(); srv != nil && strings.HasPrefix(pr.URL, srv.baseURL+assetServerPathPrefix) {
		continueRequest()
		return
	}
	if !strings.EqualFold(pr.Method, http.MethodGet) {
		continueRequest()
		return
	}
	if _, ok := headerValue(pr.Headers, "Range"); ok {
		continueRequest()
		return
	}
	if _, ok := headerValue(pr.Headers, "Authorization"); ok {
		// Never cache or serve credentialed responses from the shared cache.
		continueRequest()
		return
	}
	if !assetcache.CacheableURL(pr.URL) {
		continueRequest()
		return
	}

	// The loopback asset server is only needed for the redirect form:
	// a JSON body fulfilment hands the bytes to the browser directly
	// and works even if the server never started (or was shut down),
	// while a redirect with no server falls back to plain network
	// loading exactly as before.
	srv := b.loopbackAssetServer()
	// fulfillRedirect answers the paused request with a tiny 302 to the
	// loopback blob URL for a verified entry. Any failure (no/closed
	// server, malformed entry hash, CDP write error) continues the
	// request so normal page loading proceeds.
	fulfillRedirect := func(entry assetcache.Entry) {
		if srv == nil {
			continueRequest()
			return
		}
		location, ok := srv.URLForEntry(entry)
		if !ok {
			continueRequest()
			return
		}
		params := buildRedirectFulfillParams(pr, entry, location)
		if ferr := send("Fetch.fulfillRequest", params); ferr != nil {
			b.log.Warn("urlbridge asset cache: fulfillRequest (302) failed, falling back to network", "err", ferr, "url", withoutQuery(pr.URL))
			continueRequest()
		}
	}
	// fulfillEntry answers the paused request for one verified entry:
	// JSON at or under jsonBodyFulfillMaxBytes is fulfilled inline
	// (200 + verified body) so the browser keeps the original
	// response.url — a 302 would move it to the loopback origin and
	// break root-relative resolutions against it. Everything else
	// (non-JSON, or JSON past the cap) uses the redirect. If the JSON
	// body cannot be read back verified (evicted/corrupt concurrently,
	// or grown past the cap), fall through to the redirect, whose
	// loopback server re-obtains the blob or bounces to the origin
	// (and, with no server, continues to the network).
	fulfillEntry := func(entry assetcache.Entry) {
		if isJSONEntry(pr.URL, entry) && entry.Bytes <= jsonBodyFulfillMaxBytes {
			// cache.Get re-verifies size+sha256 of the bytes it returns
			// (and drops the entry on mismatch), so what is fulfilled
			// here is verified at read time, not just earlier.
			if bodyEntry, body, ok := cache.Get(entry.URL); ok && int64(len(body)) <= jsonBodyFulfillMaxBytes {
				params := buildBodyFulfillParams(pr, bodyEntry, body)
				if ferr := send("Fetch.fulfillRequest", params); ferr != nil {
					b.log.Warn("urlbridge asset cache: fulfillRequest (JSON body) failed, falling back to network", "err", ferr, "url", withoutQuery(pr.URL))
					continueRequest()
				}
				return
			}
		}
		fulfillRedirect(entry)
	}

	// GetEntry verifies the blob's sha256 by streaming it (no whole-body
	// load) before any fulfilment names or reads it.
	entry, hit := cache.GetEntry(pr.URL)
	if !hit {
		// Miss: keep the request paused and download it once through the
		// cache (singleflighted across concurrent requests for the same
		// URL), then fulfil with the stored blob. Any failure — network
		// error, timeout, non-cacheable response (404/no-store/...) —
		// continues the request so normal page loading proceeds.
		missCtx, cancel := context.WithTimeout(ctx, missDownloadTimeout)
		missEntry, stored, err := cache.DownloadOnceEntry(missCtx, pr.URL)
		cancel()
		if err != nil {
			b.log.Warn("urlbridge asset cache: miss download failed, falling back to network", "err", err, "url", withoutQuery(pr.URL))
			continueRequest()
			return
		}
		if !stored {
			continueRequest()
			return
		}
		fulfillEntry(missEntry)
		return
	}

	rvCtx, cancel := context.WithTimeout(ctx, revalidateTimeout)
	res, err := cache.RevalidateEntry(rvCtx, pr.URL, entry)
	cancel()
	if err != nil {
		b.log.Warn("urlbridge asset cache: revalidate error, falling back to network", "err", err, "url", withoutQuery(pr.URL))
		continueRequest()
		return
	}
	if res.Outcome == assetcache.FallbackToNetwork {
		continueRequest()
		return
	}
	// res.Entry is verified: unchanged/unreachable serves the entry
	// GetEntry verified above; an updated 200 was stream-hashed on store
	// and streaming-verified by RevalidateEntry before fulfilment.
	fulfillEntry(res.Entry)
}

// buildRedirectFulfillParams builds Fetch.fulfillRequest parameters
// answering the paused request with a 302 redirect to location (a
// loopback asset-server blob URL). The message carries no body, so its
// size is independent of the asset's — this is the fix for the large-GLB
// CDP failures. The browser reads the final response (status, headers,
// bytes) from the loopback server, which replays the origin's
// Content-Type/Content-Encoding/CORS headers; the 302 itself carries
// Location and the CORS grant (ACAO echoed per resolveAllowOrigin, with
// ACAC only alongside a specific echoed/recorded origin — never "*")
// so CORS-mode fetches accept the redirect, plus Cache-Control:
// no-store so the redirect is never stored by the browser cache.
func buildRedirectFulfillParams(pr pausedRequest, entry assetcache.Entry, location string) map[string]any {
	origin := requestOrigin(pr)
	acao, credentials := resolveAllowOrigin(origin, entry.Headers)
	headers := []any{
		map[string]any{"name": "Location", "value": location},
		map[string]any{"name": "Access-Control-Allow-Origin", "value": acao},
	}
	if credentials {
		headers = append(headers, map[string]any{"name": "Access-Control-Allow-Credentials", "value": "true"})
	}
	if origin != "" {
		headers = append(headers, map[string]any{"name": "Vary", "value": "Origin"})
	}
	headers = append(headers, map[string]any{"name": "Cache-Control", "value": "no-store"})
	return map[string]any{
		"requestId":       pr.RequestID,
		"responseCode":    302,
		"responseHeaders": headers,
	}
}

// isJSONEntry reports whether a response must be body-fulfilled rather
// than redirected to keep the browser's response.url at the original
// origin (see the package comment): the request/entry path ends in
// .json (e.g. /generated-humanoids/**.json manifests, query excluded),
// or the stored Content-Type is a JSON media type (application/json,
// text/json, or any "+json" suffix such as application/vnd.api+json).
// The size cap is applied by the caller (fulfillEntry).
func isJSONEntry(rawURL string, entry assetcache.Entry) bool {
	for _, candidate := range []string{rawURL, entry.URL} {
		if candidate == "" {
			continue
		}
		if u, err := url.Parse(candidate); err == nil && strings.EqualFold(path.Ext(u.Path), ".json") {
			return true
		}
	}
	ct := entry.ContentType
	if ct == "" {
		ct = entryContentType(entry)
	}
	mediaType := strings.ToLower(strings.TrimSpace(strings.Split(ct, ";")[0]))
	return mediaType == "application/json" ||
		strings.HasSuffix(mediaType, "/json") ||
		strings.HasSuffix(mediaType, "+json")
}

// buildBodyFulfillParams builds Fetch.fulfillRequest parameters
// answering the paused request inline: status 200 with body as base64
// (the CDP form). No Location: the browser's response.url stays the
// original request URL, so root-relative and relative resolutions
// against it keep the origin origin — the smoke4 full-tier bug. The
// caller guarantees len(body) <= jsonBodyFulfillMaxBytes and that body
// is the verified stored bytes for entry.
//
// Headers replay the origin response as the loopback server would,
// minus the loopback ownings: Content-Type (entryContentType), the
// stored Content-Encoding when the stored body carries one (the cache
// client sends no gzip Accept-Encoding, so bodies are normally
// identity with none recorded — but whatever encoding was stored is
// replayed matching the stored bytes either way), ETag, and the
// recorded replay allowlist (Allow-Methods/Expose-Headers/TAO/CORP as
// stored) in name order. ACAO/ACAC are recomputed per request exactly
// like the redirect path (resolveAllowOrigin: a specific Origin is
// echoed, credentials only alongside a specific echoed/recorded
// origin, never "*"; no request Origin replays the recorded grant or
// defaults to "*" without credentials), Vary merges the recorded
// value with Origin, and Cache-Control: no-store keeps the fulfilled
// response out of the browser cache (the Go cache is authoritative).
func buildBodyFulfillParams(pr pausedRequest, entry assetcache.Entry, body []byte) map[string]any {
	origin := requestOrigin(pr)
	acao, credentials := resolveAllowOrigin(origin, entry.Headers)
	headers := []any{}
	add := func(name, value string) {
		if value != "" {
			headers = append(headers, map[string]any{"name": name, "value": value})
		}
	}
	add("Content-Type", entryContentType(entry))
	add("Content-Encoding", entry.ContentEncoding)
	add("ETag", entry.ETag)
	names := make([]string, 0, len(entry.Headers))
	for name := range entry.Headers {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		switch strings.ToLower(name) {
		case "access-control-allow-origin", "access-control-allow-credentials", "vary",
			"content-type", "content-encoding", "etag", "cache-control", "content-length", "location":
			continue
		}
		add(name, entry.Headers[name])
	}
	add("Access-Control-Allow-Origin", acao)
	if credentials {
		add("Access-Control-Allow-Credentials", "true")
	}
	if v := varyWithOrigin(entry.Headers); v != "" {
		add("Vary", v)
	} else if origin != "" {
		add("Vary", "Origin")
	}
	add("Cache-Control", "no-store")
	return map[string]any{
		"requestId":       pr.RequestID,
		"responseCode":    200,
		"responseHeaders": headers,
		"body":            base64.StdEncoding.EncodeToString(body),
	}
}

// requestOrigin extracts the page origin for a paused request: the
// Origin header when present, else the origin of Referer, else "".
// "null" (sandboxed/opaque origins) is treated as absent so it is
// never echoed back with credentials.
func requestOrigin(pr pausedRequest) string {
	if o, ok := headerValue(pr.Headers, "Origin"); ok {
		if o = strings.TrimSpace(o); o != "" && o != "null" {
			return o
		}
	}
	if ref, ok := headerValue(pr.Headers, "Referer"); ok {
		if u, err := url.Parse(strings.TrimSpace(ref)); err == nil && u.Scheme != "" && u.Host != "" {
			return u.Scheme + "://" + u.Host
		}
	}
	return ""
}

// --- Network-domain idle tracking (prefetch completion) ---

type networkWillBeSentParams struct {
	RequestID string `json:"requestId"`
	Request   struct {
		URL    string `json:"url"`
		Method string `json:"method"`
	} `json:"request"`
}

type networkRequestIDParams struct {
	RequestID string `json:"requestId"`
}

// onNetworkWillBeSent records an outgoing http/https request. WebSocket,
// data: and blob: URLs are ignored so a permanent shim socket can never
// block "network idle" detection.
func (b *Bridge) onNetworkWillBeSent(raw json.RawMessage) {
	var p networkWillBeSentParams
	if err := json.Unmarshal(raw, &p); err != nil || p.RequestID == "" {
		return
	}
	u, err := url.Parse(p.Request.URL)
	if err != nil {
		return
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return
	}
	b.netMu.Lock()
	if b.netPending == nil {
		b.netPending = map[string]bool{}
	}
	if !b.netPending[p.RequestID] {
		b.netPending[p.RequestID] = true
		b.netTotal++
	}
	b.netLastEvent = time.Now()
	b.netMu.Unlock()
}

// onNetworkFinished handles Network.loadingFinished / loadingFailed.
func (b *Bridge) onNetworkFinished(raw json.RawMessage) {
	var p networkRequestIDParams
	if err := json.Unmarshal(raw, &p); err != nil || p.RequestID == "" {
		return
	}
	b.netMu.Lock()
	if b.netPending != nil && b.netPending[p.RequestID] {
		delete(b.netPending, p.RequestID)
		b.netLastEvent = time.Now()
	}
	b.netMu.Unlock()
}

// NetworkSnapshot returns pending/total counts and the last tracked network
// event time (zero if none yet).
func (b *Bridge) NetworkSnapshot() (pending, total int, lastEvent time.Time) {
	b.netMu.Lock()
	defer b.netMu.Unlock()
	return len(b.netPending), b.netTotal, b.netLastEvent
}

// withoutQuery drops a URL's query and fragment for logging: a CDN may put a
// signed access token there.
func withoutQuery(rawURL string) string {
	if i := strings.IndexAny(rawURL, "?#"); i >= 0 {
		return rawURL[:i]
	}
	return rawURL
}
