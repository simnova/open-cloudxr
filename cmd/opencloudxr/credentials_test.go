package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestResolveSessionTokenPrecedence(t *testing.T) {
	dir := t.TempDir()
	tokenFile := filepath.Join(dir, "session.token")
	if err := os.WriteFile(tokenFile, []byte("  file-token  \n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envSessionToken, "env-token")

	if tok, origin, err := resolveSessionToken("flag-token", tokenFile); err != nil || tok != "file-token" || origin != tokenOriginFile {
		t.Fatalf("token-file precedence = (%q,%v,%v), want (file-token,file,nil)", tok, origin, err)
	}
	if tok, origin, err := resolveSessionToken("flag-token", ""); err != nil || tok != "flag-token" || origin != tokenOriginFlag {
		t.Fatalf("flag precedence = (%q,%v,%v), want (flag-token,flag,nil)", tok, origin, err)
	}
	if tok, origin, err := resolveSessionToken("", ""); err != nil || tok != "env-token" || origin != tokenOriginEnv {
		t.Fatalf("env precedence = (%q,%v,%v), want (env-token,env,nil)", tok, origin, err)
	}
}

func TestResolveSessionTokenRejectsOpenTokenFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits are not meaningful on Windows")
	}
	path := filepath.Join(t.TempDir(), "open.token")
	if err := os.WriteFile(path, []byte("0123456789abcdef"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := resolveSessionToken("", path); err == nil {
		t.Fatal("expected group/world-readable token file to be rejected by serve")
	}
}

func TestResolveMetricsTokenPrecedence(t *testing.T) {
	t.Setenv(envMetricsToken, "env-metrics")
	if got := resolveMetricsToken(""); got != "env-metrics" {
		t.Fatalf("metrics env = %q, want env-metrics", got)
	}
	if got := resolveMetricsToken("flag-metrics"); got != "flag-metrics" {
		t.Fatalf("metrics flag = %q, want flag-metrics", got)
	}
}
