package main

import (
	"strings"
	"testing"
)

func TestChooseServeAudio(t *testing.T) {
	for _, tt := range []struct {
		name                      string
		enabled, url, system, tap bool
		source, banner            string
		open, warn                bool
	}{
		{"page wins", true, true, true, true, "url-bridge", "Page Audio", false, true},
		{"page", true, true, false, false, "url-bridge", "Page Audio", false, false},
		{"tap", true, false, true, true, "system-tap", "System Audio", true, false},
		{"fallback", true, false, true, false, "spatial (system-audio fallback)", "Spatial Audio", true, false},
		{"spatial", true, false, false, false, "spatial", "Spatial Audio", false, false},
		{"disabled", false, true, true, true, "off", "", false, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			c := chooseServeAudio(tt.enabled, tt.url, tt.system, tt.tap)
			if c.source != tt.source || !strings.HasPrefix(c.banner, tt.banner) || c.openTap != tt.open || (c.warning != "") != tt.warn {
				t.Fatalf("unexpected choice: %+v", c)
			}
			if !tt.enabled && c.banner != "" {
				t.Fatal("disabled audio has banner")
			}
		})
	}
}
