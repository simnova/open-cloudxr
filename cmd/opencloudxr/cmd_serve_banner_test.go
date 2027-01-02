//go:build !windows

package main

import (
	"bufio"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// serveOutput runs the real serve command until it is ready, interrupts it, and
// returns everything it printed.
func serveOutput(t *testing.T, args ...string) string {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	oldOut, oldErr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = w, w
	defer func() { os.Stdout, os.Stderr = oldOut, oldErr }()

	output := make(chan string, 1)
	go func() {
		var all strings.Builder
		lines := bufio.NewReader(r)
		for {
			line, err := lines.ReadString('\n')
			all.WriteString(line)
			// serve handles the signal from before this line until it returns.
			if strings.HasPrefix(line, "Press Ctrl-C") {
				_ = syscall.Kill(syscall.Getpid(), syscall.SIGINT)
			}
			if err != nil {
				if err != io.EOF {
					all.WriteString(err.Error())
				}
				output <- all.String()
				return
			}
		}
	}()
	runErr := runServe(append([]string{"--http", "127.0.0.1:0", "--wt", "127.0.0.1:0"}, args...))
	_ = w.Close()
	out := <-output
	if runErr != nil {
		t.Fatalf("serve: %v\n%s", runErr, out)
	}
	return out
}

func TestServeBannerHidesSecrets(t *testing.T) {
	const secret, metricsSecret = "s3cret-session", "s3cret-metrics"
	dir := t.TempDir()
	tokenFile := filepath.Join(dir, "token")
	if err := os.WriteFile(tokenFile, []byte(secret), 0o600); err != nil {
		t.Fatal(err)
	}
	mic := filepath.Join(dir, "patient-42.wav")

	for _, tc := range []struct {
		name   string
		env    string
		args   []string
		hidden []string
		shown  []string
	}{
		{
			name:   "token file",
			args:   []string{"--audio=false", "--token-file", tokenFile, "--metrics-token", metricsSecret, "--mic-out", mic},
			hidden: []string{secret, metricsSecret},
			shown:  []string{"source: token-file", "not printed to stdout", "Metrics Auth:", "RIFF/WAVE -> " + mic},
		},
		{
			name:   "token from the environment",
			env:    secret,
			args:   []string{"--audio=false", "--record-trace", filepath.Join(dir, "poses.jsonl")},
			hidden: []string{secret},
			shown:  []string{"source: env", "not printed to stdout", "poses.jsonl"},
		},
		{
			name:   "no-trace",
			args:   []string{"--no-trace", "--token", secret, "--mic-out", mic},
			hidden: []string{secret, mic, "patient-42"},
			shown:  []string{"source: flag", "hidden by --no-trace", "(redacted by --no-trace)", "disabled (--no-trace"},
		},
		{
			// A token typed on the command line is printed once, in the pairing
			// link the headset opens, so that the link works.
			name:  "token flag",
			args:  []string{"--audio-loopback", "--asset-cache", "--token", secret},
			shown: []string{"&token=" + secret, "/ ?token=)", "prefer --token-file", "loopback=true", "only apply in --url mode"},
		},
		{
			name:   "no token",
			args:   []string{"--advertise-ip", "192.168.77.5"},
			hidden: []string{"Auth:", "token="},
			shown:  []string{"192.168.77.5 (--advertise-ip)", "https://192.168.77.5:", "Cert SHA-256 pin:"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			clearServeEnv(t)
			t.Setenv(envSessionToken, tc.env)
			out := serveOutput(t, tc.args...)
			for _, text := range tc.hidden {
				if strings.Contains(out, text) {
					t.Errorf("printed %q:\n%s", text, out)
				}
			}
			for _, text := range tc.shown {
				if !strings.Contains(out, text) {
					t.Errorf("did not print %q:\n%s", text, out)
				}
			}
		})
	}
}
