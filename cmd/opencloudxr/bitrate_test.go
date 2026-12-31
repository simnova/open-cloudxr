package main

import (
	"errors"
	"flag"
	"github.com/simnova/open-cloudxr/internal/encoder"
	"sync/atomic"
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

func TestNativeBitrateOverrides(t *testing.T) {
	for _, bps := range []uint32{13_000_000, 17_000_000, 18_000_000} {
		var last atomic.Uint32
		last.Store(15_000_000)
		calls := 0
		set := func(eye, rate, drl int, window float64) error {
			if eye != calls%2 || rate != int(last.Load()) || window != .066 {
				t.Fatal("incorrect encoder update")
			}
			calls++
			return nil
		}
		applyNativeBitrate(&last, bps, true, set)
		if calls != 2 {
			t.Fatal("override must update both eyes")
		}
		applyNativeBitrate(&last, bps*110/100, false, set)
		if calls != 2 {
			t.Fatal("small automatic change applied")
		}
		applyNativeBitrate(&last, bps*79/100, false, set)
		if calls != 4 {
			t.Fatal("large automatic change skipped")
		}
	}
}

func TestBitrateCallbackRouting(t *testing.T) {
	var live atomic.Pointer[encoder.Session]
	var last atomic.Uint32
	var got uint32
	for _, operator := range []bool{false, true} {
		nativeBitrateCallback(true, func(bps uint32) bool { got = bps; return true }, &live, &last, operator)(13_000_000)
		if got != 13_000_000 {
			t.Fatal("bridge update lost")
		}
		nativeBitrateCallback(false, nil, &live, &last, operator)(17_000_000)
		if last.Load() != 0 {
			t.Fatal("absent encoder changed baseline")
		}
	}
}
func TestNativeBitrateErrorAttemptsBothEyes(t *testing.T) {
	var last atomic.Uint32
	calls := 0
	applyNativeBitrate(&last, 18_000_000, true, func(eye, rate, drl int, window float64) error {
		calls++
		if rate != 18_000_000 || drl != 371250 || window != .066 {
			t.Fatal("incorrect DRL contract")
		}
		return errors.New("encoder unavailable")
	})
	if calls != 2 {
		t.Fatal("failed first eye prevented second eye attempt")
	}
}
