package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simnova/open-cloudxr/internal/transport"
)

// captureStdoutStderr swaps os.Stdout/os.Stderr for pipes while fn runs and
// returns what was written to each. runReplay writes its scorecard to stdout
// (fmt) and warnings to stderr.
func captureStdoutStderr(t *testing.T, fn func() error) (stdout, stderr string, err error) {
	t.Helper()
	rOut, wOut, pipeErr := os.Pipe()
	if pipeErr != nil {
		t.Fatalf("os.Pipe: %v", pipeErr)
	}
	rErr, wErr, pipeErr := os.Pipe()
	if pipeErr != nil {
		t.Fatalf("os.Pipe: %v", pipeErr)
	}
	oldOut, oldErr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = wOut, wErr
	runErr := fn()
	_ = wOut.Close()
	_ = wErr.Close()
	os.Stdout, os.Stderr = oldOut, oldErr
	outBytes, readErr := io.ReadAll(rOut)
	if readErr != nil {
		t.Fatalf("read stdout pipe: %v", readErr)
	}
	errBytes, readErr := io.ReadAll(rErr)
	if readErr != nil {
		t.Fatalf("read stderr pipe: %v", readErr)
	}
	return string(outBytes), string(errBytes), runErr
}

func TestRunReplayTruncatedTraceRecoversAndNotes(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "truncated.jsonl.gz")

	// Stream a valid sway trace (known to produce an OK scorecard), then
	// cut the gzip footer to simulate a server killed mid-recording.
	// All 270 samples survive; the stream still ends early.
	tr, err := transport.NewTraceRecorder(1024, transport.TraceMeta{
		Version: "truncated-test", Width: 1792, Height: 1792, Bitrate: 18, Scene: "sponza",
	}, path)
	if err != nil {
		t.Fatalf("NewTraceRecorder: %v", err)
	}
	const total = 270
	for _, s := range gateSwaySamples(total) {
		tr.Record(s)
	}
	tr.Close()

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if len(raw) <= 4 {
		t.Fatalf("trace unexpectedly small: %d bytes", len(raw))
	}
	truncPath := filepath.Join(dir, "truncated-cut.jsonl.gz")
	if err := os.WriteFile(truncPath, raw[:len(raw)-4], 0o600); err != nil {
		t.Fatalf("WriteFile(truncated): %v", err)
	}

	// Precondition: this cut really is reported as ErrTraceTruncated with
	// enough samples to replay.
	_, recovered, loadErr := transport.LoadTrace(truncPath)
	if !errors.Is(loadErr, transport.ErrTraceTruncated) {
		t.Fatalf("precondition: LoadTrace(truncated) err = %v, want ErrTraceTruncated", loadErr)
	}
	if len(recovered) < 10 {
		t.Fatalf("precondition: recovered %d samples, want >= 10", len(recovered))
	}

	stdout, stderr, runErr := captureStdoutStderr(t, func() error {
		return runReplay([]string{"--json", truncPath})
	})
	if runErr != nil {
		t.Fatalf("runReplay(truncated) err = %v (stderr=%q), want nil (stdout=%q)", runErr, stderr, stdout)
	}

	// Stdout must remain valid JSON under --json despite the stderr warning.
	var rep ReplayReport
	if err := json.Unmarshal(bytes.TrimSpace([]byte(stdout)), &rep); err != nil {
		t.Fatalf("stdout is not valid JSON: %v (stdout=%q stderr=%q)", err, stdout, stderr)
	}
	if !rep.OK {
		t.Fatalf("scorecard not OK for recovered sway trace (notes=%v)", rep.Notes)
	}
	found := false
	for _, note := range rep.Notes {
		if strings.Contains(strings.ToLower(note), "truncat") {
			found = true
		}
	}
	if !found {
		t.Fatalf("scorecard Notes %v do not mention truncation", rep.Notes)
	}
	if !strings.Contains(strings.ToLower(stderr), "truncat") {
		t.Fatalf("stderr %q does not warn about truncation (want recovered-sample warning)", stderr)
	}
}

func TestRunReplayTruncatedTooFewSamplesStillFails(t *testing.T) {
	// Existing minimum-sample checks still apply on a truncated trace:
	// a cut that recovers < 10 samples must fail rather than replay.
	dir := t.TempDir()
	// Build a clean trace with only a handful of samples, then cut footer.
	path := filepath.Join(dir, "tiny.jsonl.gz")
	tr, err := transport.NewTraceRecorder(64, transport.TraceMeta{
		Version: "truncated-tiny", Width: 1792, Height: 1792, Bitrate: 18, Scene: "sponza",
	}, path)
	if err != nil {
		t.Fatalf("NewTraceRecorder: %v", err)
	}
	for _, s := range gateSwaySamples(5) {
		tr.Record(s)
	}
	tr.Close()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	truncPath := filepath.Join(dir, "tiny-cut.jsonl.gz")
	if err := os.WriteFile(truncPath, raw[:len(raw)-4], 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	_, stderr, runErr := captureStdoutStderr(t, func() error {
		return runReplay([]string{"--json", truncPath})
	})
	if runErr == nil {
		t.Fatalf("runReplay(truncated, %d samples) succeeded, want minimum-sample failure (stderr=%q)", 5, stderr)
	}
}
