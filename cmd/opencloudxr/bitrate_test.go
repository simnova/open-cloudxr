package main

import (
	"flag"
	"testing"
)

func TestResolveBitrateMbpsPerEye(t *testing.T) {
	for _, tc := range []struct {
		name       string
		targetURL  string
		bitrate    int
		bitrateSet bool
		want       int
	}{
		{"url omitted promotes to 35", "https://example.com", 15, false, 35},
		{"url explicit 15 respected", "https://example.com", 15, true, 15},
		{"url explicit 25 respected", "https://example.com", 25, true, 25},
		{"url explicit 35 respected", "https://example.com", 35, true, 35},
		{"native omitted stays 15", "", 15, false, 15},
		{"native explicit 15 respected", "", 15, true, 15},
		{"native explicit 25 respected", "", 25, true, 25},
	} {
		if got := resolveBitrateMbpsPerEye(tc.targetURL, tc.bitrate, tc.bitrateSet); got != tc.want {
			t.Fatalf("%s: got %d, want %d", tc.name, got, tc.want)
		}
	}
}

func TestServeBitrateFlagVisit(t *testing.T) {
	newBitrateSet := func(args ...string) bool {
		fs := flag.NewFlagSet("serve", flag.ContinueOnError)
		fs.Int("bitrate", 15, "")
		_ = fs.Parse(args)
		set := false
		fs.Visit(func(f *flag.Flag) {
			if f.Name == "bitrate" {
				set = true
			}
		})
		return set
	}
	if newBitrateSet() {
		t.Fatal("omitted --bitrate must be unvisited")
	}
	if !newBitrateSet("--bitrate", "15") {
		t.Fatal("explicit --bitrate 15 must be visited")
	}
}
