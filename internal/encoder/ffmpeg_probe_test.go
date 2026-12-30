package encoder

// Encoder selection tests. A fake ffmpeg shell script plays each encoder, so no
// GPU is needed; one test runs the real libx265 when ffmpeg is installed.

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Shell bodies for the fake encoders. fakeWorks emits one access unit at EOF if it
// got any frames, like ffmpeg. The sleep lets the live reader take the data: the
// session closes the pipe as soon as the process exits.
const (
	fakeWorks         = `if [ "$(wc -c)" -gt 0 ]; then cat "$dir/au.hevc"; sleep 0.1; fi`
	fakeExitsAtOnce   = `echo "[$enc @ 0x1] no capable devices" >&2; echo "Conversion failed!" >&2; exit 1`
	fakeDiesOnFrame   = `head -c 1000 >/dev/null; echo "$enc died on a frame" >&2; exit 234`
	fakeHangs         = `exec sleep 60`
	fakeOutputsNoData = `cat >/dev/null`
	fakeOnlyHeaders   = `cat >/dev/null; cat "$dir/headers.hevc"`
	fakeFailsAtEnd    = `cat >/dev/null; cat "$dir/au.hevc"; echo "$enc failed late" >&2; exit 1`
)

type fakeFFmpeg struct {
	dir string
	det backendDetector
}

// newFakeFFmpeg installs a fake ffmpeg that lists the encoders in bodies.
func newFakeFFmpeg(t *testing.T, bodies map[string]string) fakeFFmpeg {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake ffmpeg is a shell script")
	}
	dir := t.TempDir()
	headers := appendNAL(appendNAL(appendNAL(nil, syntheticVPS()), syntheticSPS(1792, 1792)), syntheticPPS())
	au := appendNAL(slices.Clone(headers), []byte{19 << 1, 0x01, 0x80, 0x55, 0xAA})

	var list, cases strings.Builder
	for enc, body := range bodies {
		fmt.Fprintf(&list, " V....D %s fake\n", enc)
		fmt.Fprintf(&cases, "%s) %s ;;\n", enc, body)
	}
	script := fmt.Sprintf(`#!/bin/sh
dir='%s'
case "$*" in *-encoders*) cat "$dir/list"; exit 0 ;; esac
while [ $# -gt 1 ]; do
  [ "$1" = "-c:v" ] && enc=$2
  shift
done
echo "$enc $$" >>"$dir/started"
case "$enc" in
%sesac
`, dir, cases.String())
	for name, data := range map[string][]byte{
		"ffmpeg": []byte(script), "list": []byte(list.String()), "au.hevc": au, "headers.hevc": headers, "started": nil,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(dir, "ffmpeg")
	return fakeFFmpeg{dir: dir, det: backendDetector{lookPath: func(string) (string, error) { return path, nil }}}
}

// started returns the encoder name of every encode process, in start order, and
// fails the test if any of those processes still exists (running or unreaped).
func (f fakeFFmpeg) started(t *testing.T) []string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(f.dir, "started"))
	if err != nil {
		t.Fatal(err)
	}
	var encs []string
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		enc, pidText, _ := strings.Cut(line, " ")
		pid, err := strconv.Atoi(pidText)
		if err != nil {
			t.Fatalf("bad process record %q", line)
		}
		if p, err := os.FindProcess(pid); err == nil && p.Signal(syscall.Signal(0)) == nil {
			t.Errorf("%s process %d is still there", enc, pid)
		}
		encs = append(encs, enc)
	}
	return encs
}

func TestOpenTriesNextEncoder(t *testing.T) {
	// An accepted encoder starts three times: the probe and two live eyes.
	x265 := []string{"libx265", "libx265", "libx265"}
	cases := []struct {
		name        string
		bodies      map[string]string
		wantBackend Backend
		wantStarted []string
		wantReasons []string // "encoder|text in the reason", in order
	}{
		{
			"first works",
			map[string]string{"hevc_nvenc": fakeWorks, "hevc_vaapi": fakeWorks, "libx265": fakeWorks},
			BackendNVENC, []string{"hevc_nvenc", "hevc_nvenc", "hevc_nvenc"}, nil,
		},
		{
			"exits at once",
			map[string]string{"hevc_nvenc": fakeExitsAtOnce, "libx265": fakeWorks},
			BackendLibX265, append([]string{"hevc_nvenc"}, x265...), []string{"hevc_nvenc|no capable devices"},
		},
		{
			"dies on the first frame",
			map[string]string{"hevc_nvenc": fakeDiesOnFrame, "libx265": fakeWorks},
			BackendLibX265, append([]string{"hevc_nvenc"}, x265...), []string{"hevc_nvenc|died on a frame"},
		},
		{
			"hangs",
			map[string]string{"hevc_nvenc": fakeHangs, "libx265": fakeWorks},
			BackendLibX265, append([]string{"hevc_nvenc"}, x265...), []string{"hevc_nvenc|killed after 3s"},
		},
		{
			"no usable output",
			map[string]string{"hevc_nvenc": fakeOutputsNoData, "hevc_vaapi": fakeOnlyHeaders, "hevc_qsv": fakeFailsAtEnd, "libx265": fakeWorks},
			BackendLibX265, append([]string{"hevc_nvenc", "hevc_vaapi", "hevc_qsv"}, x265...),
			[]string{"hevc_nvenc|no HEVC access unit", "hevc_vaapi|no HEVC access unit", "hevc_qsv|failed late"},
		},
		{
			"none works",
			map[string]string{"hevc_nvenc": fakeExitsAtOnce, "hevc_vaapi": fakeDiesOnFrame, "hevc_qsv": fakeOutputsNoData, "libx265": fakeExitsAtOnce},
			BackendSoftware, []string{"hevc_nvenc", "hevc_vaapi", "hevc_qsv", "libx265"},
			[]string{"hevc_nvenc|no capable devices", "hevc_vaapi|died on a frame", "hevc_qsv|no HEVC access unit", "libx265|no capable devices"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeFFmpeg(t, tc.bodies)
			col := &frameCollector{}
			begin := time.Now()
			core, err := openCrossPlatformWithDetector(DefaultConfig(), col.handler, fake.det)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = core.close() }()
			if took := time.Since(begin); took > openBudget {
				t.Errorf("Open took %v, more than %v", took, openBudget)
			}
			if n := len(col.snapshot()); n != 0 {
				t.Errorf("the handler got %d probe frames", n)
			}

			if core.info.Backend != tc.wantBackend {
				t.Fatalf("backend = %v, want %v (%s)", core.info.Backend, tc.wantBackend, core.info.Detail)
			}
			if _, synthetic := core.engine.(*syntheticEncoder); synthetic != (tc.wantBackend == BackendSoftware) {
				t.Fatalf("engine = %T for backend %v", core.engine, tc.wantBackend)
			}
			report := core.startupReport()
			if !strings.Contains(report, "backend="+tc.wantBackend.String()) {
				t.Errorf("report does not name %v: %s", tc.wantBackend, report)
			}
			if got := strings.Contains(report, "fell back to synthetic"); got != (tc.wantBackend == BackendSoftware) {
				t.Errorf("report mentions the synthetic fallback = %v: %s", got, report)
			}
			checkRejections(t, tc.wantReasons, core.info.Rejected, report)

			// The first live pair keeps its own metadata and the first epoch.
			if err := core.submitPair(7, 777); err != nil {
				t.Fatal(err)
			}
			if err := core.close(); err != nil {
				t.Fatal(err)
			}
			frames := col.snapshot()
			if len(frames) != 2 {
				t.Fatalf("got %d frames for one pair, want 2", len(frames))
			}
			for _, f := range frames {
				if f.PairID != 7 || f.PTSMicros != 777 || f.CodecEpoch != 1 || !f.IsKey {
					t.Errorf("eye %d: pair %d pts %d epoch %d key %v, want 7 777 1 true", f.Eye, f.PairID, f.PTSMicros, f.CodecEpoch, f.IsKey)
				}
			}
			if got := fake.started(t); !slices.Equal(got, tc.wantStarted) {
				t.Errorf("started %v, want %v", got, tc.wantStarted)
			}
		})
	}
}

func checkRejections(t *testing.T, want []string, got []RejectedBackend, report string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("rejected %+v, want %v", got, want)
	}
	for i, w := range want {
		enc, text, _ := strings.Cut(w, "|")
		if got[i].Encoder != enc || !strings.Contains(got[i].Reason, text) {
			t.Errorf("rejection %d = %+v, want %s with %q", i, got[i], enc, text)
		}
		if !strings.Contains(report, enc+": "+got[i].Reason) {
			t.Errorf("report lacks the reason for %s: %s", enc, report)
		}
	}
}

// TestLiveStartFailureTriesNextEncoder: the probe passes but the live processes
// do not start, as when the GPU is taken in between.
func TestLiveStartFailureTriesNextEncoder(t *testing.T) {
	onlyOnce := `if [ -e "$dir/used" ]; then echo "$enc busy" >&2; exit 1; fi; : >"$dir/used"; ` + fakeWorks
	fake := newFakeFFmpeg(t, map[string]string{"hevc_nvenc": onlyOnce, "libx265": fakeWorks})
	core, err := openCrossPlatformWithDetector(DefaultConfig(), func(EncodedFrame) {}, fake.det)
	if err != nil {
		t.Fatal(err)
	}
	if core.info.Backend != BackendLibX265 {
		t.Errorf("backend = %v, want libx265", core.info.Backend)
	}
	checkRejections(t, []string{"hevc_nvenc|busy"}, core.info.Rejected, core.startupReport())
	_ = core.close()
	fake.started(t)
}

// TestLastEncoderTriedAfterDeadline: slow failures must not cost libx265 its turn.
func TestLastEncoderTriedAfterDeadline(t *testing.T) {
	fake := newFakeFFmpeg(t, map[string]string{"hevc_nvenc": fakeWorks, "libx265": fakeWorks})
	info := fake.det.detect().firstWorkingBy(time.Now(), DefaultConfig(), nil)
	if info.Backend != BackendLibX265 {
		t.Errorf("backend = %v, want libx265", info.Backend)
	}
	checkRejections(t, []string{"hevc_nvenc|not tried"}, info.Rejected, info.Detail)
	if got := fake.started(t); !slices.Equal(got, []string{"libx265"}) {
		t.Errorf("started %v, want only libx265", got)
	}
}

func TestCrossCapabilityProfileNamesWorkingEncoder(t *testing.T) {
	fake := newFakeFFmpeg(t, map[string]string{"hevc_nvenc": fakeExitsAtOnce, "libx265": fakeWorks})
	prof := crossCapabilityProfile(fake.det.detect().firstWorking(DefaultConfig(), nil))
	if prof.GPU.Present || !prof.HEVC1792.Available || prof.Topology.Verdict != BackendLibX265.String() {
		t.Errorf("profile does not describe libx265: %+v", prof)
	}
	data, err := json.Marshal(prof)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"rejected_encoders":[{"encoder":"hevc_nvenc","reason":"probe failed`) {
		t.Errorf("JSON lacks the rejection: %s", data)
	}
	if got := fake.started(t); !slices.Equal(got, []string{"hevc_nvenc", "libx265"}) {
		t.Errorf("started %v, want one probe each", got)
	}

	fake = newFakeFFmpeg(t, map[string]string{"libx265": fakeExitsAtOnce})
	prof = crossCapabilityProfile(fake.det.detect().firstWorking(DefaultConfig(), nil))
	if prof.HEVC1792.Available || prof.HEVC1792.CreateStatus != -1 || len(prof.RejectedEncoders) != 1 {
		t.Errorf("profile hides that no encoder works: %+v", prof)
	}
}

// TestProbeRealLibX265 runs the probe against the installed ffmpeg.
func TestProbeRealLibX265(t *testing.T) {
	path, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skipf("ffmpeg not in PATH: %v", err)
	}
	encs, err := probeFFmpegEncoders(path)
	if err != nil || !encs["libx265"] {
		t.Skipf("ffmpeg without libx265 (err=%v)", err)
	}
	w, h, err := DefaultConfig().EncodeDimensions()
	if err != nil {
		t.Fatal(err)
	}
	args := FFmpegArgs(DefaultConfig(), BackendLibX265, w, h)
	const timeout = 30 * time.Second // the subject is the verdict, not speed on a busy test machine
	if err = probeFFmpeg(path, args, w, h, timeout); err != nil {
		t.Errorf("working libx265 rejected: %v", err)
	}
	// ffmpeg reports this profile only once frames arrive.
	bad := slices.Insert(slices.Clone(args), len(args)-3, "-profile:v", "no-such-profile")
	err = probeFFmpeg(path, bad, w, h, timeout)
	if err == nil {
		t.Fatal("libx265 with an invalid profile accepted")
	}
	t.Logf("rejected: %v", err)
}
