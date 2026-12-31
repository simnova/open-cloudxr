package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/simnova/open-cloudxr/internal/assetcache"
	"github.com/simnova/open-cloudxr/internal/urlbridge"
)

// The prefetch tests launch this test binary as the "browser". With
// prefetchBrowserEnv set it serves a minimal CDP endpoint and, once told to
// navigate, plays one page load.
const (
	prefetchBrowserEnv = "OPENCLOUDXR_TEST_PREFETCH_BROWSER"
	prefetchAssetEnv   = "OPENCLOUDXR_TEST_PREFETCH_ASSET"
)

func TestMain(m *testing.M) {
	if mode := os.Getenv(prefetchBrowserEnv); mode != "" {
		runPrefetchBrowser(mode, os.Getenv(prefetchAssetEnv))
	}
	os.Exit(m.Run())
}

func runPrefetchBrowser(mode, asset string) {
	var port string
	for _, arg := range os.Args[1:] {
		if v, ok := strings.CutPrefix(arg, "--remote-debugging-port="); ok {
			port = v
		}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/json", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprintf(w, `[{"type":"page","webSocketDebuggerUrl":"ws://127.0.0.1:%s/cdp"}]`, port)
	})
	mux.HandleFunc("/cdp", func(w http.ResponseWriter, r *http.Request) {
		ws, err := urlbridge.UpgradeWS(w, r)
		if err != nil {
			os.Exit(91)
		}
		page := prefetchPage{mode: mode, asset: asset, ws: ws}
		for {
			_, msg, err := ws.ReadMessage()
			if err != nil {
				os.Exit(0) // the bridge closed the session
			}
			var cmd struct {
				Method string `json:"method"`
			}
			_ = json.Unmarshal(msg, &cmd)
			page.handle(cmd.Method)
		}
	})
	_ = http.ListenAndServe("127.0.0.1:"+port, mux) //nolint:gosec // loopback test fake
	os.Exit(92)
}

// prefetchPage plays one page load over CDP.
type prefetchPage struct {
	mode, asset string
	ws          *urlbridge.WSConn
}

func (p prefetchPage) emit(method string, params map[string]any) {
	raw, _ := json.Marshal(map[string]any{"method": method, "params": params})
	_ = p.ws.WriteText(raw)
}

func (p prefetchPage) finished() {
	p.emit("Network.loadingFinished", map[string]any{"requestId": "net-1"})
}

func (p prefetchPage) handle(method string) {
	switch method {
	case "Page.navigate":
		p.navigate()
	case "Fetch.fulfillRequest", "Fetch.continueRequest", "Fetch.failRequest":
		p.finished()
	}
}

func (p prefetchPage) navigate() {
	if p.mode == "crash" {
		os.Exit(3)
	}
	p.emit("Network.requestWillBeSent", map[string]any{
		"requestId": "net-1", "request": map[string]any{"url": p.asset},
	})
	switch p.mode {
	case "asset":
		p.emit("Fetch.requestPaused", map[string]any{
			"requestId": "fetch-1", "networkId": "net-1", "resourceType": "Fetch",
			"request": map[string]any{"url": p.asset, "method": "GET", "headers": map[string]any{}},
		})
	case "empty":
		p.finished()
	}
}

func TestRunPrefetch(t *testing.T) {
	const body = "glTF-test-bytes"
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/models/actor.glb" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "model/gltf-binary")
		_, _ = fmt.Fprint(w, body)
	}))
	defer origin.Close()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name, mode, timeout string
		wantErr             string // empty means success
		wantCached          int
	}{
		{"downloads the page's assets", "asset", "30s", "", 1},
		{"fails when the page loads no assets", "empty", "30s", "no asset was downloaded or confirmed", 0},
		{"fails when the browser stops early", "crash", "30s", "browser stopped before prefetch finished", 0},
		{"times out on a page that never settles", "hang", "1s", "prefetch timed out after 1s", 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv(prefetchBrowserEnv, tc.mode)
			t.Setenv(prefetchAssetEnv, origin.URL+"/models/actor.glb")
			dir := t.TempDir()
			idle := "300ms"
			if tc.mode == "hang" {
				idle = "1m"
			}
			err := runPrefetch([]string{
				"--url", origin.URL + "/", "--chrome-bin", self, "--asset-cache-dir", dir,
				"--idle", idle, "--min-observe", "0s", "--timeout", tc.timeout, "--no-auto-enter-vr",
			})
			requireErrorContains(t, err, tc.wantErr)
			cache, err := assetcache.Open(dir, origin.URL+"/", assetcache.Options{})
			if err != nil {
				t.Fatal(err)
			}
			if got := cache.Len(); got != tc.wantCached {
				t.Fatalf("cached assets = %d, want %d", got, tc.wantCached)
			}
			if _, got, _ := cache.Get(origin.URL + "/models/actor.glb"); string(got) != strings.Repeat(body, tc.wantCached) {
				t.Fatalf("cached body = %q", got)
			}
		})
	}
}

// requireErrorContains checks for success when want is empty.
func requireErrorContains(t *testing.T, err error, want string) {
	t.Helper()
	if want == "" {
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		return
	}
	if err == nil || !strings.Contains(err.Error(), want) {
		t.Fatalf("error = %v, want %q", err, want)
	}
}

func TestRunPrefetchReportsSetupErrors(t *testing.T) {
	if err := runPrefetch(nil); err == nil || !strings.Contains(err.Error(), "--url is required") {
		t.Fatalf("no url: err = %v", err)
	}
	err := runPrefetch([]string{
		"--url", "https://example.com/", "--asset-cache-dir", t.TempDir(), "--chrome-bin", "/does/not/exist",
	})
	if err == nil || !strings.Contains(err.Error(), "start bridge") {
		t.Fatalf("missing browser: err = %v", err)
	}
}
