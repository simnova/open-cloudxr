package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"

	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/transport"
)

// scriptedSession is a stand-in encoder that can be busy, drop a frame, or fail
// for good.
type scriptedSession struct {
	onFrame encoder.FrameHandler

	mu       sync.Mutex
	epoch    uint32
	forceKey bool
	submits  int
	good     int
	bad      bool
}

func (s *scriptedSession) SubmitDemoPair(pairID uint64, pts int64, _ encoder.DemoSceneParams, _, _, _, _ [16]float32) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.bad {
		return errors.New("submit failed")
	}
	s.submits++
	status := 0
	switch s.submits % 10 {
	case 3:
		return encoder.ErrBusy
	case 5:
		status = -12908 // VideoToolbox dropped the frame
	case 7:
		return errors.New("render failed") // not an encoder fault
	default:
		s.good++
	}
	key := s.forceKey && status == 0
	if key {
		s.forceKey = false
	}
	for eye := range 2 {
		f := encoder.EncodedFrame{Eye: eye, PairID: pairID, PTSMicros: pts, IsKey: key, CodecEpoch: s.epoch, Status: status}
		if status == 0 {
			f.AU = []byte{0, 0, 0, 1, 0x26}
		}
		if key {
			f.HVCC = []byte{1}
		}
		s.onFrame(f)
	}
	return nil
}

func (s *scriptedSession) SubmitScenePair(uint64, int64, encoder.DemoSceneParams, [16]float32, [16]float32, [16]float32, [16]float32) error {
	return errors.New("no scene")
}
func (s *scriptedSession) StartupReport() string                                   { return "" }
func (s *scriptedSession) LoadSceneWithOptions(string, encoder.SceneOptions) error { return nil }
func (s *scriptedSession) SetBitrateDRL(int, int, int, float64) error              { return nil }
func (s *scriptedSession) AckLTRToken(int, int64) bool                             { return false }
func (s *scriptedSession) RequestLTRRecovery(int) bool                             { return false }
func (s *scriptedSession) Close() error                                            { return nil }

func (s *scriptedSession) RequestKeyframe() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.epoch++
	s.forceKey = true
}

func (s *scriptedSession) Stats() encoder.Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	return encoder.Stats{Epoch: s.epoch, Bad: s.bad}
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.String()
}

type receivedFrame struct {
	eye   int
	key   bool
	epoch uint32
}

// readFrames parses Q72F records off one Q72S stream.
func readFrames(str io.Reader, out chan<- receivedFrame) {
	if _, err := io.CopyN(io.Discard, str, 4); err != nil {
		return
	}
	var hdr [transport.FrameHdrLen]byte
	for {
		if _, err := io.ReadFull(str, hdr[:]); err != nil {
			return
		}
		size := int64(binary.LittleEndian.Uint32(hdr[28:32])) + int64(binary.LittleEndian.Uint32(hdr[32:36]))
		if _, err := io.CopyN(io.Discard, str, size); err != nil {
			return
		}
		out <- receivedFrame{eye: int(hdr[12]), key: hdr[13]&1 != 0, epoch: binary.LittleEndian.Uint32(hdr[36:40])}
	}
}

// TestFrameLoopReopensFaultedEncoder streams through the real frame loop and
// WebTransport server, and fails the encoder while a headset is connected.
func TestFrameLoopReopensFaultedEncoder(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	srv, err := transport.NewServer(transport.ServerConfig{
		HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0", Width: 1792, Height: 1792,
		Logger: slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err = srv.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = srv.Shutdown(context.Background()) }()

	var logs syncBuffer
	log := slog.New(slog.NewTextHandler(&logs, nil))
	opened := make(chan *scriptedSession, 16)
	refuse := make(chan struct{})
	live, err := encoder.OpenLive(encoder.DefaultConfig(), srv.SendEyeFrame,
		func(_ encoder.Config, onFrame encoder.FrameHandler) (encoder.LiveSession, error) {
			select {
			case <-refuse:
				return nil, errors.New("no encoder")
			default:
			}
			s := &scriptedSession{onFrame: onFrame, epoch: 1, forceKey: true}
			opened <- s
			return s, nil
		}, log)
	if err != nil {
		t.Fatal(err)
	}
	first := <-opened
	loopCtx, stopLoop := context.WithCancel(ctx)
	defer stopLoop()
	loopDone := make(chan struct{})
	go func() {
		defer close(loopDone)
		runTestPatternLoop(loopCtx, srv, live, false, log)
	}()

	tr := &webtransport.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"h3"}}}
	defer func() { _ = tr.Close() }()
	_, sess, err := tr.Dial(ctx, "https://"+srv.WTAddr()+"/q72b", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sess.CloseWithError(0, "done") }()
	frames := make(chan receivedFrame, 4096)
	go func() {
		for {
			str, aErr := sess.AcceptUniStream(ctx)
			if aErr != nil {
				return
			}
			go readFrames(str, frames)
		}
	}()

	// waitKeys returns the epoch at which both eyes have a key above after.
	waitKeys := func(after uint32) uint32 {
		t.Helper()
		var keys [2]uint32
		for {
			select {
			case f := <-frames:
				if f.key && f.epoch > after {
					keys[f.eye] = f.epoch
				}
				if keys[0] != 0 && keys[0] == keys[1] {
					return keys[0]
				}
			case <-ctx.Done():
				t.Fatalf("no key frames for both eyes above epoch %d; logs:\n%s", after, logs.String())
			}
		}
	}
	waitKeys(0)

	// Busy pairs, dropped frames and render errors are not faults.
	for {
		first.mu.Lock()
		good := first.good
		first.mu.Unlock()
		if good >= 40 {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("frame loop stalled")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if len(opened) != 0 || strings.Contains(logs.String(), "reopening it") {
		t.Fatalf("a healthy encoder was reopened; logs:\n%s", logs.String())
	}

	first.mu.Lock()
	first.bad = true
	epoch := first.epoch
	first.mu.Unlock()
	waitKeys(epoch)
	second := <-opened
	select {
	case <-sess.Context().Done():
		t.Fatal("the headset session ended")
	default:
	}

	// With no encoder to be had, stopping the loop must not wait for one.
	close(refuse)
	second.mu.Lock()
	second.bad = true
	second.mu.Unlock()
	for !strings.Contains(logs.String(), "still down") {
		if ctx.Err() != nil {
			t.Fatal("failed reopen was not logged")
		}
		time.Sleep(5 * time.Millisecond)
	}
	stopLoop()
	select {
	case <-loopDone:
	case <-time.After(time.Second):
		t.Fatal("frame loop did not stop while the encoder was down")
	}
	if n := strings.Count(logs.String(), "render/submit failed"); n > 5 {
		t.Errorf("%d per-frame failure lines", n)
	}
}
