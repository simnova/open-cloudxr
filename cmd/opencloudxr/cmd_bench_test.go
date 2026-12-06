package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

func TestExecuteBenchAudioAndWire(t *testing.T) {
	rep := executeBench(benchOptions{
		Raster:    encoder.Raster1792x1792,
		Bitrate:   24,
		Frames:    30,
		SkipVideo: true,
	})
	if !rep.OK {
		t.Fatalf("expected OK benchmark report, got notes=%v", rep.Notes)
	}
	if !rep.Audio.RealtimeOK || rep.Audio.MeanUs <= 0 || rep.Audio.HeadroomPct <= 0 {
		t.Fatalf("unexpected audio bench metrics: %+v", rep.Audio)
	}
	if rep.Wire.Q72FMops <= 0 || rep.Wire.Q72AMops <= 0 || rep.Wire.Q72IMops <= 0 || rep.Wire.Q72HMops <= 0 {
		t.Fatalf("unexpected wire bench metrics: %+v", rep.Wire)
	}
	b, err := json.Marshal(rep)
	if err != nil || !strings.Contains(string(b), `"q72f_ns_op"`) {
		t.Fatalf("json marshal failed: %v", err)
	}
	md := formatBenchMarkdown(rep)
	if !strings.Contains(md, "48 kHz Binaural Spatial Audio") || !strings.Contains(md, "Q72 Wire Codecs") {
		t.Fatalf("markdown output missing expected rows: %s", md)
	}
	tbl := formatBenchTable(rep)
	if !strings.Contains(tbl, "[Audio]") || !strings.Contains(tbl, "[Wire]") {
		t.Fatalf("table output missing expected sections: %s", tbl)
	}
}

func TestParseBenchRaster(t *testing.T) {
	for _, tc := range []struct {
		in   int
		want encoder.Raster
	}{
		{1680, encoder.Raster1680x1760},
		{1792, encoder.Raster1792x1792},
		{2048, encoder.Raster2048x2048},
		{2176, encoder.Raster2176x2176},
	} {
		got, err := parseBenchRaster(tc.in)
		if err != nil || got != tc.want {
			t.Fatalf("parseBenchRaster(%d) = (%v, %v), want %v", tc.in, got, err, tc.want)
		}
	}
	if _, err := parseBenchRaster(1024); err == nil {
		t.Fatal("expected error for unsupported raster 1024")
	}
}
