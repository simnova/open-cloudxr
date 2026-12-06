package audio

import (
	"errors"
	"time"
)

// ErrSystemAudioTimeout is returned when macOS CoreAudio Process Tap blocks
// waiting for an interactive TCC System Audio Recording dialog.
var ErrSystemAudioTimeout = errors.New("audio: timed out waiting for macOS System Audio Recording permission (grant access in System Settings -> Privacy & Security -> Screen & System Audio Recording)")

// OpenSystemTapTimeout attempts to open the native system audio tap with a
// bounded wait so unattended/headless launches never hang on a macOS TCC prompt.
func OpenSystemTapTimeout(timeout time.Duration) (*SystemTap, error) {
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	type res struct {
		tap *SystemTap
		err error
	}
	ch := make(chan res, 1)
	go func() {
		t, err := OpenSystemTap()
		ch <- res{tap: t, err: err}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case r := <-ch:
		return r.tap, r.err
	case <-timer.C:
		// If the OS dialog is later accepted after timeout, close cleanly to avoid leaking the tap.
		go func() {
			if r := <-ch; r.tap != nil {
				r.tap.Close()
			}
		}()
		return nil, ErrSystemAudioTimeout
	}
}
