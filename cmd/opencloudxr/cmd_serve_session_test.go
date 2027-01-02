package main

import (
	"bytes"
	"encoding/binary"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simnova/open-cloudxr/internal/audio"
	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/transport"
)

// clearServeEnv keeps the caller's own OpenCloudXR settings out of a test.
func clearServeEnv(t *testing.T) {
	t.Helper()
	for _, name := range []string{envAdvertiseIP, envSessionToken, envMetricsToken, "OPENCLOUDXR_ASSET_CACHE_DIR", "Q72E_LTR_RECOVERY"} {
		t.Setenv(name, "")
	}
}

// newServeSession is a session with parsed flags, before any startup step.
func newServeSession(t *testing.T, args ...string) *serveSession {
	t.Helper()
	clearServeEnv(t)
	flags, err := parseServeFlags(args)
	if err != nil {
		t.Fatal(err)
	}
	s := &serveSession{serveFlags: flags, logger: slog.New(slog.DiscardHandler)}
	t.Cleanup(s.cleanup.run)
	return s
}

// startedSession also has a running server on loopback ports.
func startedSession(t *testing.T, args ...string) *serveSession {
	t.Helper()
	s := newServeSession(t, args...)
	srv, err := transport.NewServer(transport.ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0", Logger: s.logger})
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Shutdown(t.Context()) })
	s.srv = srv
	return s
}

func assertServerStopped(t *testing.T, addr string) {
	t.Helper()
	l, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatalf("the server still holds %s: %v", addr, err)
	}
	_ = l.Close()
}

func TestServeRejectsBadFlagsBeforeListening(t *testing.T) {
	clearServeEnv(t)
	// The port is taken, so a check that came after listening would report that.
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	missing := filepath.Join(t.TempDir(), "missing", "file")

	for _, tc := range []struct {
		name string
		args []string
		want string
	}{
		{"unknown flag", []string{"--no-such-flag"}, "no-such-flag"},
		{"negative cache size", []string{"--asset-cache-max-mb", "-1"}, "--asset-cache-max-mb"},
		{"geometry error out of range", []string{"--lod-error-px", "9"}, "--lod-error-px"},
		{"certificate without key", []string{"--cert", "c.pem"}, "--cert and --key"},
		{"key without certificate", []string{"--key", "k.pem"}, "--cert and --key"},
		{"missing token file", []string{"--token-file", missing}, "token file"},
		{"recording while trace is off", []string{"--no-trace", "--record-trace", missing}, "--no-trace"},
		{"raster size", []string{"--raster", "1000"}, "--raster 1000"},
		{"microphone file", []string{"--mic-out", missing}, "--mic-out"},
		{"page address", []string{"--url", "file:///etc/hosts"}, "target URL"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := captureStdoutStderr(t, func() error {
				return runServe(append([]string{"--audio=false", "--http", busy.Addr().String(), "--wt", "127.0.0.1:0"}, tc.args...))
			})
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %v, want one about %q", err, tc.want)
			}
		})
	}
}

// The advertised address is exported for the transport package. A later startup
// error must put the caller's environment back.
func TestServeRestoresAdvertiseIPAfterStartupError(t *testing.T) {
	clearServeEnv(t)
	t.Setenv(envAdvertiseIP, "10.9.9.9")
	s := newServeSession(t, "--advertise-ip", "192.168.77.5", "--raster", "1000")
	t.Setenv(envAdvertiseIP, "10.9.9.9")
	if err := s.resolveInputs(); err == nil {
		t.Fatal("raster 1000 was accepted")
	}
	if got := os.Getenv(envAdvertiseIP); got != "192.168.77.5" {
		t.Fatalf("during startup %s = %q", envAdvertiseIP, got)
	}
	s.cleanup.run()
	if got := os.Getenv(envAdvertiseIP); got != "10.9.9.9" {
		t.Fatalf("after cleanup %s = %q, want the caller's value", envAdvertiseIP, got)
	}
}

// A page that cannot start must not leave the server running. The browser path
// does not exist, so nothing is launched.
func TestServeStopsServerWhenBrowserCannotStart(t *testing.T) {
	clearServeEnv(t)
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := free.Addr().String()
	_ = free.Close()

	_, _, err = captureStdoutStderr(t, func() error {
		return runServe([]string{
			"--url", "https://example.com/", "--chrome-bin", filepath.Join(t.TempDir(), "no-browser"),
			"--http", addr, "--wt", "127.0.0.1:0",
		})
	})
	if err == nil || !strings.Contains(err.Error(), "start URL bridge") || !strings.Contains(err.Error(), "no-browser") {
		t.Fatalf("error = %v, want the missing browser", err)
	}
	assertServerStopped(t, addr)
}

func TestServeEncodeSize(t *testing.T) {
	const page = "https://example.com/"
	for _, tc := range []struct {
		name             string
		args             []string
		renderW, renderH int
		encW, encH       int
		fovK             float64
		foveated         bool
	}{
		{"default", nil, 2048, 2048, 2048, 2048, 0, false},
		{"smallest raster", []string{"--raster", "1680"}, 1680, 1760, 1680, 1760, 0, false},
		{"largest raster", []string{"--raster", "2176"}, 2176, 2176, 2176, 2176, 0, false},
		{"1792 without a scene", []string{"--raster", "1792", "--test-pattern"}, 1792, 1792, 1792, 1792, 0, false},
		{"1792 scene", []string{"--raster", "1792", "--scene", "w.cxrscene"}, 1792, 1792, 1536, 1536, 0, true},
		{"1792 scene, foveation off", []string{"--raster", "1792", "--scene", "w.cxrscene", "--foveation", "off"}, 1792, 1792, 1792, 1792, 0, false},
		{"2048 scene", []string{"--scene", "w.cxrscene"}, 2048, 2048, 2048, 2048, 0, false},
		{"page", []string{"--url", page}, 2048, 2048, 1664, 1664, transport.FovK, false},
		{"page, foveation off", []string{"--url", page, "--foveation", "off"}, 2048, 2048, 2048, 2048, 0, false},
		{"page wins over scene", []string{"--url", page, "--scene", "w.cxrscene", "--raster", "1792"}, 1792, 1792, 1472, 1472, transport.FovK, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newServeSession(t, tc.args...)
			if err := s.resolveInputs(); err != nil {
				t.Fatal(err)
			}
			s.fovMode = *s.foveation
			s.resolveEncodeSize()
			if s.renderW != tc.renderW || s.renderH != tc.renderH {
				t.Errorf("render %dx%d, want %dx%d", s.renderW, s.renderH, tc.renderW, tc.renderH)
			}
			if s.encW != tc.encW || s.encH != tc.encH {
				t.Errorf("encode %dx%d, want %dx%d", s.encW, s.encH, tc.encW, tc.encH)
			}
			if s.urlFovK != tc.fovK || s.foveatedEncode != tc.foveated {
				t.Errorf("fovK=%v foveated=%v, want %v %v", s.urlFovK, s.foveatedEncode, tc.fovK, tc.foveated)
			}
		})
	}
}

func TestServeSceneLabel(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{nil, ""},
		{[]string{"--test-pattern"}, "demo-room"},
		{[]string{"--url", "https://example.com/", "--test-pattern"}, "https://example.com/"},
		{[]string{"--scene", "w.cxrscene", "--url", "https://example.com/"}, "w.cxrscene"},
	} {
		s := newServeSession(t, tc.args...)
		s.resolveSceneLabel()
		if s.sceneLabel != tc.want {
			t.Errorf("%v: label %q, want %q", tc.args, s.sceneLabel, tc.want)
		}
	}
}

// An explicit --bitrate equal to the default must not be taken for the default.
func TestServeFlagsReportExplicitBitrate(t *testing.T) {
	if newServeSession(t, "--audio=false").bitrateSet {
		t.Error("default bitrate reported as explicit")
	}
	if !newServeSession(t, "--bitrate", "15").bitrateSet {
		t.Error("explicit --bitrate 15 not reported")
	}
}

func TestServeCleanupRunsInReverseOrder(t *testing.T) {
	var ran []string
	func() {
		defer func() { _ = recover() }()
		var c cleanupStack
		c.add(func() { ran = append(ran, "first") })
		c.add(func() { ran = append(ran, "second"); panic("close failed") })
		c.add(func() { ran = append(ran, "third") })
		c.run()
	}()
	if want := []string{"third", "second", "first"}; !slices.Equal(ran, want) {
		t.Fatalf("ran %v, want %v, also past a panic", ran, want)
	}
}

// The server can ask for a key frame or a recovery before the encoder opens.
func TestServeEncoderCallbacksBeforeEncoderOpens(t *testing.T) {
	var live atomic.Pointer[encoder.Live]
	requestIDR(&live, nil)()
	ack, recoverEye := ltrCallbacks(true, &live)
	ack(0, 7)
	if recoverEye(1) {
		t.Error("recovery reported as handled without an encoder; no key frame would follow")
	}
	// The server sends key frames on its own when it has no recovery hook.
	if ack, recoverEye := ltrCallbacks(false, &live); ack != nil || recoverEye != nil {
		t.Error("recovery hooks installed with --ltr-recovery off")
	}
}

func pcm16(samples ...int16) []byte {
	var out []byte
	for _, v := range samples {
		out = binary.LittleEndian.AppendUint16(out, uint16(v))
	}
	return out
}

func TestDecodeMicMono(t *testing.T) {
	muLaw := make([]byte, 3)
	transport.EncodeMuLawStereo(muLaw, []int16{0, 8000, -8000})
	mono := make([]int16, 4)

	if n := decodeMicMono(mono, transport.AudioCodecPCM16, pcm16(1, -2, 32767, -32768)); n != 4 || !slices.Equal(mono, []int16{1, -2, 32767, -32768}) {
		t.Errorf("PCM16: %d samples %v", n, mono)
	}
	if n := decodeMicMono(mono, transport.AudioCodecPCM16, pcm16(1, 2, 3, 4, 5, 6)); n != 4 {
		t.Errorf("PCM16 longer than the buffer: %d samples, want 4", n)
	}
	n := decodeMicMono(mono, transport.AudioCodecMuLaw, muLaw)
	if n != 3 || mono[0] != 0 || mono[1] < 7700 || mono[1] > 8300 || mono[2] != -mono[1] {
		t.Errorf("u-law: %d samples %v", n, mono)
	}
	if n := decodeMicMono(mono, transport.AudioCodecOpus, []byte{1, 2, 3}); n != 0 {
		t.Errorf("Opus cannot be decoded here, got %d samples", n)
	}
}

// Muted speech must never reach the recording, and the recording must keep its
// length. Speaker audio is off, which must not stop the recording.
func TestMicMuteKeepsSpeechOutOfRecording(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mic.pcm")
	s := startedSession(t, "--audio=false", "--mic-out", path)
	if err := s.openMicOut(); err != nil {
		t.Fatal(err)
	}
	send := func(seq uint32, value int16) {
		s.onMicAudio(transport.AudioHeader{Seq: seq, RTPTs: seq * 4, Codec: transport.AudioCodecPCM16, SamplesPerCh: 4},
			pcm16(value, value, value, value))
	}
	send(2, 1000)
	if s.srv.MicRMS() == 0 {
		t.Error("the level meter shows nothing for live speech")
	}
	s.srv.SetMicMuted(true)
	send(3, 2000)
	if got := s.srv.MicRMS(); got != 0 {
		t.Errorf("the level meter shows %v while muted", got)
	}
	s.srv.SetMicMuted(false)
	send(4, 3000)

	s.cleanup.run() // closes the recording
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	want := pcm16(1000, 1000, 1000, 1000, 0, 0, 0, 0, 3000, 3000, 3000, 3000)
	if !bytes.Equal(got, want) {
		t.Fatalf("recording = %v\nwant        %v (silence where muted)", got, want)
	}
}

func TestServeLogsFailedMicWrite(t *testing.T) {
	s := startedSession(t, "--mic-out", filepath.Join(t.TempDir(), "mic.pcm"))
	if err := s.openMicOut(); err != nil {
		t.Fatal(err)
	}
	s.spatialAudio = audio.NewSpatialEngine(false)
	var log bytes.Buffer
	s.logger = slog.New(slog.NewTextHandler(&log, nil))
	_ = s.micSink.Close()
	s.onMicAudio(transport.AudioHeader{Seq: 1, Codec: transport.AudioCodecPCM16}, pcm16(5, 5))
	if !strings.Contains(log.String(), "mic-out write failed") {
		t.Fatalf("a lost recording must be logged, got %q", log.String())
	}
}

// writeTrace records n poses. A cut file ends like one from a killed server.
func writeTrace(t *testing.T, n int, cut bool) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "trace.jsonl.gz")
	rec, err := transport.NewTraceRecorder(1024, transport.TraceMeta{Scene: "sponza"}, path)
	if err != nil {
		t.Fatal(err)
	}
	for _, sample := range gateSwaySamples(n) {
		rec.Record(sample)
	}
	rec.Close()
	if cut {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Truncate(path, info.Size()-4); err != nil {
			t.Fatal(err)
		}
	}
	return path
}

func TestTraceReplayErrorStopsServer(t *testing.T) {
	for _, tc := range []struct{ name, path, want string }{
		{"missing file", filepath.Join(t.TempDir(), "missing.jsonl"), "load --replay-trace"},
		{"one pose", writeTrace(t, 1, false), "only 1 poses"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := startedSession(t, "--replay-trace", tc.path)
			err := s.startTraceReplay(t.Context())
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %v, want %q", err, tc.want)
			}
			assertServerStopped(t, s.srv.HTTPAddr())
		})
	}
}

func TestTraceReplayStarts(t *testing.T) {
	for _, tc := range []struct {
		name, scene       string
		cut, movedToScene bool
	}{
		{"same scene", "/worlds/sponza", false, false},
		{"another scene", "/worlds/clinic", false, true},
		{"cut recording", "", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := startedSession(t, "--replay-trace", writeTrace(t, 30, tc.cut))
			s.sceneLabel = tc.scene
			stdout, stderr, err := captureStdoutStderr(t, func() error { return s.startTraceReplay(t.Context()) })
			if err != nil {
				t.Fatal(err)
			}
			if moved := strings.Contains(stdout, "crossSceneNormalized=true"); moved != tc.movedToScene || !strings.Contains(stdout, "(30 poses") {
				t.Errorf("stdout = %q, want 30 poses, moved=%v", stdout, tc.movedToScene)
			}
			if warned := strings.Contains(stderr, "is truncated; recovered 30 samples"); warned != tc.cut {
				t.Errorf("stderr = %q, want warning=%v", stderr, tc.cut)
			}
		})
	}
}

func TestKeptMicPathRedacted(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private-mic.pcm")
	if err := os.WriteFile(path, []byte("previous"), 0600); err != nil {
		t.Fatal(err)
	}
	s := startedSession(t, "--no-trace", "--mic-out", path)
	stdout, stderr, err := captureStdoutStderr(t, func() error { return s.openMicOut() })
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(stdout, "Earlier recording kept") {
		t.Fatal(stdout)
	}
	for _, secret := range []string{path, s.micSink.KeptPath, "private-mic"} {
		if strings.Contains(stdout+stderr, secret) {
			t.Fatal("recording path leaked")
		}
	}
	s.cleanup.run()
}
