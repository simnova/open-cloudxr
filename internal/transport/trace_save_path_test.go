package transport

import (
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func postTraceSave(t *testing.T, srv *Server, body string, origin string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/trace/save", strings.NewReader(body))
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	rr := httptest.NewRecorder()
	srv.handleTraceSave(rr, req)
	return rr
}

func assertPathMissing(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("expected %q to not exist (stat err = %v)", path, err)
	}
}

func assertDirEmpty(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir(%q): %v", dir, err)
	}
	if len(entries) != 0 {
		names := make([]string, len(entries))
		for i, e := range entries {
			names[i] = e.Name()
		}
		t.Fatalf("expected no entries in %q, got %v", dir, names)
	}
}

func decodeTraceSaveResponse(t *testing.T, rr *httptest.ResponseRecorder) struct {
	OK      bool   `json:"ok"`
	Path    string `json:"path"`
	Samples int    `json:"samples"`
} {
	t.Helper()
	var resp struct {
		OK      bool   `json:"ok"`
		Path    string `json:"path"`
		Samples int    `json:"samples"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response %q: %v", rr.Body.String(), err)
	}
	return resp
}

func TestHandleTraceSaveRejectsNonPlainPaths(t *testing.T) {
	cases := []struct {
		name string
		path func(base string) string
	}{
		{"absolute", func(base string) string { return filepath.Join(base, "evil.jsonl") }},
		{"traversal", func(string) string { return "../evil.jsonl" }},
		{"deep_traversal", func(string) string { return "../../evil.jsonl.gz" }},
		{"nested", func(string) string { return "nested/evil.jsonl" }},
		{"nested_deep", func(string) string { return "a/b/c.jsonl.gz" }},
		{"backslash", func(string) string { return `nested\evil.jsonl` }},
		{"backslash_traversal", func(string) string { return `..\evil.jsonl.gz` }},
		{"wrong_extension_txt", func(string) string { return "evil.txt" }},
		{"wrong_extension_json", func(string) string { return "evil.json" }},
		{"wrong_extension_after_jsonl", func(string) string { return "evil.jsonl.txt" }},
		{"no_extension", func(string) string { return "evil" }},
		{"dot", func(string) string { return "." }},
		{"dotdot", func(string) string { return ".." }},
		{"empty_stem_jsonl", func(string) string { return ".jsonl" }},
		{"empty_stem_jsonl_gz", func(string) string { return ".jsonl.gz" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			snapshotDir := filepath.Join(base, "snapshots")
			srv, _ := newTraceTestServer(t, snapshotDir)

			body := `{"path":` + string(mustJSONString(t, tc.path(base))) + `}`
			rr := postTraceSave(t, srv, body, "")
			if rr.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400 (body = %s)", rr.Code, rr.Body.String())
			}
			// Rejected before touching the filesystem: no snapshot dir, no
			// file at the named (absolute) location, nothing under base.
			assertPathMissing(t, snapshotDir)
			assertDirEmpty(t, base)
		})
	}
}

func TestHandleTraceSaveMalformedJSON(t *testing.T) {
	for _, body := range []string{"{not json", `{"path":}`, `{"path":123}`} {
		base := t.TempDir()
		snapshotDir := filepath.Join(base, "snapshots")
		srv, _ := newTraceTestServer(t, snapshotDir)

		rr := postTraceSave(t, srv, body, "")
		if rr.Code != http.StatusBadRequest {
			t.Fatalf("body %q: status = %d, want 400 (resp = %s)", body, rr.Code, rr.Body.String())
		}
		assertPathMissing(t, snapshotDir)
		assertDirEmpty(t, base)
	}
}

func TestHandleTraceSaveForeignOrigin(t *testing.T) {
	base := t.TempDir()
	snapshotDir := filepath.Join(base, "snapshots")
	srv, _ := newTraceTestServer(t, snapshotDir)
	srv.tokenSet = true
	srv.tokenHash = sha256.Sum256([]byte("trace-save-test-token"))

	rr := postTraceSave(t, srv, `{"path":"ok.jsonl.gz"}`, "https://evil.example")
	if rr.Code != http.StatusForbidden {
		t.Fatalf("foreign Origin status = %d, want 403 (body = %s)", rr.Code, rr.Body.String())
	}
	assertPathMissing(t, snapshotDir)
	assertDirEmpty(t, base)

	// Requests without an Origin keep working even with a token configured.
	rr2 := postTraceSave(t, srv, `{"path":"ok.jsonl.gz"}`, "")
	if rr2.Code != http.StatusOK {
		t.Fatalf("no-Origin status = %d, want 200 (body = %s)", rr2.Code, rr2.Body.String())
	}
	resp := decodeTraceSaveResponse(t, rr2)
	want := filepath.Join(snapshotDir, "ok.jsonl.gz")
	if !resp.OK || resp.Path != want {
		t.Fatalf("unexpected response %+v, want path %q", resp, want)
	}
	if _, err := os.Stat(want); err != nil {
		t.Fatalf("snapshot missing: %v", err)
	}
}

func TestHandleTraceSaveExistingFileConflict(t *testing.T) {
	base := t.TempDir()
	snapshotDir := filepath.Join(base, "snapshots")
	if err := os.MkdirAll(snapshotDir, 0o700); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	existing := filepath.Join(snapshotDir, "exists.jsonl.gz")
	original := []byte("keep me\n")
	if err := os.WriteFile(existing, original, 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	srv, _ := newTraceTestServer(t, snapshotDir)

	rr := postTraceSave(t, srv, `{"path":"exists.jsonl.gz"}`, "")
	if rr.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (body = %s)", rr.Code, rr.Body.String())
	}
	got, err := os.ReadFile(existing)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if string(got) != string(original) {
		t.Fatalf("existing file contents = %q, want unchanged %q", got, original)
	}
	entries, err := os.ReadDir(snapshotDir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "exists.jsonl.gz" {
		t.Fatalf("unexpected snapshot dir entries after 409: %v", entries)
	}
}

func TestHandleTraceSaveValidPlainName(t *testing.T) {
	for _, name := range []string{"custom.jsonl", "custom.jsonl.gz"} {
		base := t.TempDir()
		snapshotDir := filepath.Join(base, "snapshots")
		srv, _ := newTraceTestServer(t, snapshotDir)

		body := `{"path":` + string(mustJSONString(t, name)) + `}`
		rr := postTraceSave(t, srv, body, "")
		if rr.Code != http.StatusOK {
			t.Fatalf("%s: status = %d, want 200 (body = %s)", name, rr.Code, rr.Body.String())
		}
		resp := decodeTraceSaveResponse(t, rr)
		want := filepath.Join(snapshotDir, name)
		if !resp.OK || resp.Samples != 1 || resp.Path != want {
			t.Fatalf("%s: unexpected response %+v, want path %q", name, resp, want)
		}
		if _, err := os.Stat(want); err != nil {
			t.Fatalf("%s: snapshot missing: %v", name, err)
		}
	}
}

func TestHandleTraceSavePlainNameUnsetSnapshotDir(t *testing.T) {
	srv, _ := newTraceTestServer(t, "")

	rr := postTraceSave(t, srv, `{"path":"named.jsonl.gz"}`, "")
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body = %s)", rr.Code, rr.Body.String())
	}
	resp := decodeTraceSaveResponse(t, rr)
	dir := filepath.Dir(resp.Path)
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	if !strings.HasPrefix(filepath.Base(dir), "opencloudxr-traces-") {
		t.Fatalf("snapshot dir = %q, want opencloudxr-traces-* prefix", dir)
	}
	if filepath.Base(resp.Path) != "named.jsonl.gz" {
		t.Fatalf("snapshot path = %q, want plain name inside the temp dir", resp.Path)
	}
	if _, err := os.Stat(resp.Path); err != nil {
		t.Fatalf("snapshot missing: %v", err)
	}
}

func TestHandleTraceSaveObjectAndEmptyBodyDefaults(t *testing.T) {
	cases := []struct {
		name    string
		body    string
		nilBody bool
	}{
		{name: "object", body: "{}"},
		{name: "empty", body: ""},
		{name: "nil_body", nilBody: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			snapshotDir := filepath.Join(base, "snapshots")
			srv, _ := newTraceTestServer(t, snapshotDir)

			var req *http.Request
			if tc.nilBody {
				req = httptest.NewRequest(http.MethodPost, "/api/trace/save", nil)
			} else {
				req = httptest.NewRequest(http.MethodPost, "/api/trace/save", strings.NewReader(tc.body))
			}
			rr := httptest.NewRecorder()
			srv.handleTraceSave(rr, req)
			if rr.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200 (body = %s)", rr.Code, rr.Body.String())
			}
			resp := decodeTraceSaveResponse(t, rr)
			if !resp.OK || resp.Samples != 1 {
				t.Fatalf("unexpected response %+v", resp)
			}
			if filepath.Dir(resp.Path) != snapshotDir {
				t.Fatalf("default snapshot path = %q, want inside %q", resp.Path, snapshotDir)
			}
			if !strings.HasPrefix(filepath.Base(resp.Path), "motion-trace-") || !strings.HasSuffix(resp.Path, ".jsonl.gz") {
				t.Fatalf("unexpected default snapshot name: %q", resp.Path)
			}
			if _, err := os.Stat(resp.Path); err != nil {
				t.Fatalf("default snapshot missing: %v", err)
			}
		})
	}
}

func TestHandleTraceSaveNoTraceReturns503(t *testing.T) {
	srv, err := NewServer(ServerConfig{
		HTTPAddr:     "127.0.0.1:0",
		WTAddr:       "127.0.0.1:0",
		DisableTrace: true,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	if srv.trace != nil {
		t.Fatal("precondition: srv.trace must be nil under DisableTrace")
	}

	rr := postTraceSave(t, srv, "{}", "")
	if rr.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 (body = %s)", rr.Code, rr.Body.String())
	}
}
