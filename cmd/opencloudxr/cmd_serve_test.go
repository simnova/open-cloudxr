package main

import (
	"bytes"
	"log/slog"
	"net"
	"reflect"
	"strings"
	"testing"
)

func TestResolveAdvertiseIPValidation(t *testing.T) {
	for _, tc := range []struct {
		in   string
		want string // "" means no override (nil IP)
	}{
		{"", ""},
		{"   ", ""},
		{"192.168.1.42", "192.168.1.42"},
		{"fd00::42", "fd00::42"},
		{"[fd00::42]", "fd00::42"},
	} {
		ip, err := resolveAdvertiseIP(tc.in)
		if err != nil {
			t.Fatalf("resolveAdvertiseIP(%q) err: %v", tc.in, err)
		}
		if tc.want == "" {
			if ip != nil {
				t.Fatalf("resolveAdvertiseIP(%q) = %v, want nil", tc.in, ip)
			}
			continue
		}
		if ip == nil || ip.String() != tc.want {
			t.Fatalf("resolveAdvertiseIP(%q) = %v, want %s", tc.in, ip, tc.want)
		}
	}
	for _, in := range []string{"bogus", "example.com", "1.2.3.4:8080", "0.0.0.0", "224.0.0.1"} {
		if _, err := resolveAdvertiseIP(in); err == nil {
			t.Fatalf("resolveAdvertiseIP(%q) expected error", in)
		} else if !strings.Contains(err.Error(), "--advertise-ip") {
			t.Fatalf("resolveAdvertiseIP(%q) error %q must name --advertise-ip", in, err)
		}
	}
}

// TestRunServeRejectsInvalidAdvertiseIP proves the flag is validated before
// any server binds: an invalid value fails fast instead of starting.
func TestRunServeRejectsInvalidAdvertiseIP(t *testing.T) {
	err := runServe([]string{"--advertise-ip", "not-an-ip", "--http", "127.0.0.1:0", "--wt", "127.0.0.1:0"})
	if err == nil {
		t.Fatal("runServe(--advertise-ip not-an-ip) expected error")
	}
	if !strings.Contains(err.Error(), "--advertise-ip") {
		t.Fatalf("error %q must name --advertise-ip", err)
	}
}

func TestPrioritizedPairingURLs(t *testing.T) {
	urls := []string{
		"http://192.168.1.10:8080/?wt=https%3A%2F%2F192.168.1.10%3A4433%2Fq72b&hash=abc",
		"http://10.0.0.5:8080/?wt=https%3A%2F%2F10.0.0.5%3A4433%2Fq72b&hash=abc",
		"http://[fd00::42]:8080/?wt=https%3A%2F%2F%5Bfd00%3A%3A42%5D%3A4433%2Fq72b&hash=abc",
	}
	orig := append([]string(nil), urls...)

	got := prioritizedPairingURLs(urls, net.ParseIP("10.0.0.5"))
	want := []string{urls[1], urls[0], urls[2]}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("prioritized = %v, want %v", got, want)
	}
	// IPv6 host in the URL matches the pinned IPv6 address.
	got = prioritizedPairingURLs(urls, net.ParseIP("fd00::42"))
	want = []string{urls[2], urls[0], urls[1]}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("IPv6 prioritized = %v, want %v", got, want)
	}
	// No pin / unmatched pin: order unchanged, input unmutated.
	if got := prioritizedPairingURLs(urls, nil); !reflect.DeepEqual(got, urls) {
		t.Fatalf("nil pin changed order: %v", got)
	}
	if got := prioritizedPairingURLs(urls, net.ParseIP("192.0.2.1")); !reflect.DeepEqual(got, urls) {
		t.Fatalf("unmatched pin changed order: %v", got)
	}
	if !reflect.DeepEqual(urls, orig) {
		t.Fatalf("input mutated: %v, want %v", urls, orig)
	}
}

func TestResolvePreferredMicCodecURLModeIsMulaw(t *testing.T) {
	// URL mode used to advertise opus; it must now be mulaw like native.
	if got := resolvePreferredMicCodec(true); got != "mulaw" {
		t.Fatalf("URL-mode PreferredMicCodec = %q, want mulaw", got)
	}
	if got := resolvePreferredMicCodec(false); got != "mulaw" {
		t.Fatalf("native PreferredMicCodec = %q, want mulaw", got)
	}
}

func TestAdvertisedWebTransportURLIPv6(t *testing.T) {
	if got := advertisedWebTransportURL(net.ParseIP("fd00::42"), "[::]:4433"); got != "https://[fd00::42]:4433/q72b" {
		t.Fatalf("IPv6 advertised WT = %q", got)
	}
	if got := advertisedWebTransportURL(net.ParseIP("192.168.1.10"), "127.0.0.1:54433"); got != "https://192.168.1.10:54433/q72b" {
		t.Fatalf("IPv4 advertised WT = %q", got)
	}
	if got := advertisedWebTransportURL(nil, ":4433"); got != "" {
		t.Fatalf("nil advertised WT = %q, want empty", got)
	}
}

func TestLogEncoderStartupReport(t *testing.T) {
	newLogger := func(buf *bytes.Buffer) *slog.Logger {
		return slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	}

	// Real report forms: the synthetic encoder, and a lower-priority encoder.
	fallback := "cross-platform synthetic encoder: backend=software raster=64x64 fps=72 bitrate_bps=[1 2] gop=72 (synthetic test-double; no GPU renderer on this platform)"
	var buf bytes.Buffer
	for _, report := range []string{
		fallback,
		"encoder fell back to synthetic",
		"ffmpeg hevc: backend=libx265 [ffmpeg=/usr/bin/ffmpeg; rejected hevc_nvenc: no GPU]",
	} {
		buf.Reset()
		logEncoderStartupReport(newLogger(&buf), report)
		if !strings.Contains(buf.String(), "level=WARN") {
			t.Fatalf("must log at WARN, got:\n%s", buf.String())
		}
		if !strings.Contains(buf.String(), report) {
			t.Fatalf("report must reach the logger, got:\n%s", buf.String())
		}
	}

	// An ordinary report reaches the logger at info level.
	buf.Reset()
	normal := "videotoolbox hevc 1792x1792 [hardware encoder selected]"
	logEncoderStartupReport(newLogger(&buf), normal)
	if !strings.Contains(buf.String(), "level=INFO") {
		t.Fatalf("ordinary report must log at INFO, got:\n%s", buf.String())
	}
	if !strings.Contains(buf.String(), normal) {
		t.Fatalf("ordinary report must reach the logger, got:\n%s", buf.String())
	}
	if strings.Contains(buf.String(), "level=WARN") {
		t.Fatalf("ordinary report must not log at WARN, got:\n%s", buf.String())
	}

	// An empty report (and a nil logger) logs nothing and cannot panic.
	buf.Reset()
	logEncoderStartupReport(newLogger(&buf), "")
	logEncoderStartupReport(nil, fallback)
	if buf.Len() != 0 {
		t.Fatalf("empty report must log nothing, got:\n%s", buf.String())
	}
}

func TestRendererLinkLogsTransitionsOnce(t *testing.T) {
	var buf bytes.Buffer
	link := rendererLink{logger: slog.New(slog.NewTextHandler(&buf, nil))}
	for _, delivered := range []bool{false, false, true, true, false, false, false, true, true} {
		link.note(delivered)
	}
	if n := strings.Count(buf.String(), "is not connected"); n != 1 {
		t.Fatalf("logged %d losses, want 1:\n%s", n, buf.String())
	}
	if n := strings.Count(buf.String(), "taking poses again"); n != 1 {
		t.Fatalf("logged %d recoveries, want 1:\n%s", n, buf.String())
	}
}
