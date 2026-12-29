// mic_stream.go -- Track 2: auth-gated real-time Quest 3 microphone PCM
// stream (GET /api/mic/stream) for OpenClinXR STT / voice agents.
//
// Architecture (never touches the 90 Hz video media hot path):
//
//   - Q72M datagrams arrive on the existing WebTransport receive path. When
//     (and only when) this hub has subscribers, the server decodes PCM16 /
//     mu-law frames to mono 48 kHz int16 and fans them out here.
//   - PublishMicPCM is a clean exported feeder (tests, host capture, a
//     future --mic-out tap) that injects deterministic 48 kHz PCM directly.
//   - Each HTTP subscriber owns a bounded channel; Publish never blocks: a
//     slow subscriber simply drops that chunk (bounded memory, capture
//     never stalls). The hub lock is held only for brief in-memory encode +
//     non-blocking channel sends -- never across any HTTP Write/Flush.
//   - Clinician mute: muted frames publish all-zero PCM16LE silence of the
//     same (downsampled, at 16 kHz) sample count, so an open HTTP stream
//     stays open and silent within one chunk, while MicSink / URL bridge /
//     spatial audio remain untouched (they already drop muted Q72M).
package transport

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// Mic-stream subscriber limits and rates. The registry is bounded so a
// flood of stream clients can neither grow memory nor starve capture.
const (
	maxMicStreamSubscribers    = 16
	micStreamSubscriberChanCap = 32

	micStreamRate48k = 48000
	micStreamRate16k = 16000

	// defaultMicStreamAuthRecheckInterval bounds how long a stream opened
	// with a browser session may keep flowing after that session is logged
	// out or expires (acceptance: ends within 2s).
	defaultMicStreamAuthRecheckInterval = time.Second
)

// micStreamAuthRecheckIntervalNanos overrides the credential recheck
// interval (in nanoseconds) for tests: zero means
// defaultMicStreamAuthRecheckInterval. It is atomic so a test storing a
// shorter interval never races with streaming handlers loading it.
// Handlers read it once when the stream opens, so tests should store the
// value before opening a stream.
var micStreamAuthRecheckIntervalNanos atomic.Int64

func micStreamAuthRecheckDuration() time.Duration {
	if ns := micStreamAuthRecheckIntervalNanos.Load(); ns > 0 {
		return time.Duration(ns)
	}
	return defaultMicStreamAuthRecheckInterval
}

var (
	errMicStreamFull    = errors.New("transport: mic stream subscriber limit reached")
	errMicStreamClosed  = errors.New("transport: mic stream hub closed")
	errMicStreamBadRate = errors.New("transport: mic stream rate must be 16000 or 48000")
)

// micSubscriber is one HTTP (or direct hub) consumer of 48 kHz PCM.
type micSubscriber struct {
	rate int
	ch   chan []byte

	// Downsample leftover-carry for 16 kHz subscribers: the trailing
	// carryN (< 3) samples of the 48 kHz timeline not yet emitted as one
	// 16 kHz sample. Guarded exclusively by micStreamHub.mu (Publish,
	// Subscribe and Unsubscribe all run under it) -- HTTP handlers only
	// ever read from ch, never touch these fields.
	carry  [2]int16
	carryN int
}

// Chan returns the subscriber's receive channel (PCM16LE chunks).
func (sub *micSubscriber) Chan() <-chan []byte { return sub.ch }

// Rate returns the subscriber's requested sample rate (16000 or 48000).
func (sub *micSubscriber) Rate() int { return sub.rate }

// encodeDownsampledLocked downsamples one 48 kHz frame to this 16 kHz
// subscriber via a clean 3-sample boxcar average (int32 sum / 3, Go
// truncation toward zero), carrying any 1-2 leftover samples into the next
// chunk. It must be called with the hub lock held; it updates the carry
// even if the caller then drops the chunk for a slow consumer, so the
// 48k->16k phase stays aligned to the capture timeline regardless of drops.
//
// Muted frames emit pure silence: sample *values* (including any live
// leftover-carry samples from before the mute) never contribute, only the
// sample *count* advances the timeline. The output length therefore
// matches floor((carryN+len(pcm))/3) samples, all zero, and any leftover
// carry becomes zero (silence) samples. Clinician mute can never leak a
// pre-mute tail sample into a muted chunk.
func (sub *micSubscriber) encodeDownsampledLocked(pcm48k []int16, muted bool) []byte {
	if muted {
		total := sub.carryN + len(pcm48k)
		sub.carry = [2]int16{}
		sub.carryN = total % 3
		outN := total / 3
		if outN == 0 {
			return nil
		}
		return make([]byte, outN*2) // all-zero silence
	}

	total := sub.carryN + len(pcm48k)
	outN := total / 3
	if outN == 0 {
		// Whole frame is leftover (< 3 samples incl. previous carry).
		for _, s := range pcm48k {
			sub.carry[sub.carryN] = s
			sub.carryN++
		}
		return nil
	}

	out := make([]byte, outN*2)
	var group [3]int16
	groupN := copy(group[:], sub.carry[:sub.carryN])
	outIdx := 0
	for _, s := range pcm48k {
		group[groupN] = s
		groupN++
		if groupN == 3 {
			avg := int16((int32(group[0]) + int32(group[1]) + int32(group[2])) / 3)
			binary.LittleEndian.PutUint16(out[outIdx*2:], uint16(avg))
			outIdx++
			groupN = 0
		}
	}
	sub.carry = [2]int16{}
	sub.carryN = groupN
	copy(sub.carry[:], group[:groupN])
	return out
}

// micStreamHub is the non-blocking PCM fan-out hub. The subscriber registry
// is guarded by mu; count mirrors len(subs) in an atomic so Publish can
// fast-path return with zero allocations (and without even taking the lock)
// when nobody is listening.
type micStreamHub struct {
	mu            sync.Mutex
	subs          map[*micSubscriber]struct{}
	count         atomic.Int32
	droppedChunks atomic.Uint64
	closed        bool // guarded by mu
}

func newMicStreamHub() *micStreamHub {
	return &micStreamHub{subs: make(map[*micSubscriber]struct{})}
}

// Subscribe registers a consumer at rate 48000 or 16000. It returns
// errMicStreamBadRate for any other rate, errMicStreamFull once the
// bounded registry (16) is full, and errMicStreamClosed after Close.
func (h *micStreamHub) Subscribe(rate int) (*micSubscriber, error) {
	if rate != micStreamRate48k && rate != micStreamRate16k {
		return nil, errMicStreamBadRate
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil, errMicStreamClosed
	}
	if len(h.subs) >= maxMicStreamSubscribers {
		return nil, errMicStreamFull
	}
	sub := &micSubscriber{
		rate: rate,
		ch:   make(chan []byte, micStreamSubscriberChanCap),
	}
	h.subs[sub] = struct{}{}
	h.count.Store(int32(len(h.subs)))
	return sub, nil
}

// Unsubscribe removes a subscriber and closes its channel. Closing under mu
// is race-free: Publish and Close send/close only while holding mu, and
// receivers only read. Double-unsubscribe is a no-op (the channel is closed
// exactly once, by whichever call removes the subscriber from the map).
func (h *micStreamHub) Unsubscribe(sub *micSubscriber) {
	if h == nil || sub == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := h.subs[sub]; !ok {
		return
	}
	delete(h.subs, sub)
	h.count.Store(int32(len(h.subs)))
	close(sub.ch)
}

// Close permanently closes the hub (server shutdown): every subscriber
// channel is closed so blocked HTTP handlers wake and exit, the registry
// empties, and later Subscribe calls fail. Idempotent.
func (h *micStreamHub) Close() {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	h.closed = true
	for sub := range h.subs {
		close(sub.ch)
	}
	h.subs = make(map[*micSubscriber]struct{})
	h.count.Store(0)
}

// SubscriberCount returns the live subscriber count.
func (h *micStreamHub) SubscriberCount() int {
	if h == nil {
		return 0
	}
	return int(h.count.Load())
}

// DroppedChunks returns how many chunks were dropped because a slow
// subscriber's bounded channel was full (diagnostic; drops never block).
func (h *micStreamHub) DroppedChunks() uint64 {
	if h == nil {
		return 0
	}
	return h.droppedChunks.Load()
}

// Publish fans one 48 kHz mono PCM frame out to every subscriber, encoding
// PCM16LE (even byte length guaranteed). At 16 kHz each subscriber gets a
// 3:1 boxcar-downsampled chunk. When muted is true the emitted bytes are
// all-zero silence of the matching (downsampled) sample count, so a stream
// stays open and silent and live PCM resumes on the first unmuted frame.
//
// Concurrency contract: an atomic fast-path returns with zero allocations
// when there are no subscribers. Otherwise the hub lock is held only for
// in-memory encoding and non-blocking sends -- NEVER across HTTP I/O (HTTP
// handlers write outside the lock) -- and a full subscriber channel drops
// that chunk for that subscriber only.
func (h *micStreamHub) Publish(pcm48k []int16, muted bool) {
	if h == nil || len(pcm48k) == 0 || h.count.Load() == 0 {
		return // fast path: nobody listening, zero allocations
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.subs) == 0 {
		return
	}

	var chunk48 []byte
	chunk48Ready := false
	for sub := range h.subs {
		var chunk []byte
		if sub.rate == micStreamRate16k {
			chunk = sub.encodeDownsampledLocked(pcm48k, muted)
			if len(chunk) == 0 {
				continue // only leftover-carry samples so far; nothing to emit yet
			}
		} else {
			if !chunk48Ready {
				chunk48 = encodePCM16LE(pcm48k, muted)
				chunk48Ready = true
			}
			chunk = chunk48 // read-only: handlers only Write it, never mutate
		}
		select {
		case sub.ch <- chunk:
		default:
			h.droppedChunks.Add(1) // slow consumer: drop for them only, never block capture
		}
	}
}

// encodePCM16LE encodes mono samples as little-endian PCM16. Muted frames
// are all-zero silence of len(pcm)*2 bytes (the input values are ignored).
func encodePCM16LE(pcm []int16, muted bool) []byte {
	out := make([]byte, len(pcm)*2)
	if muted {
		return out
	}
	for i, s := range pcm {
		binary.LittleEndian.PutUint16(out[i*2:], uint16(s))
	}
	return out
}

// PublishMicPCM feeds one 48 kHz mono PCM frame to every live
// GET /api/mic/stream subscriber. It is the clean feeder for host capture
// and tests: deterministic PCM can be injected without a live headset.
// When the clinician mute latch is set the frame is published as silence
// (see micStreamHub.Publish) so stream readers stay open and silent.
func (s *Server) PublishMicPCM(pcm48k []int16) {
	if s == nil || s.micStreamHub == nil {
		return
	}
	s.micStreamHub.Publish(pcm48k, s.audioMicMuted.Load())
}

// MicStreamSubscribers returns the number of live mic-stream subscribers.
func (s *Server) MicStreamSubscribers() int {
	if s == nil || s.micStreamHub == nil {
		return 0
	}
	return s.micStreamHub.SubscriberCount()
}

// MicStreamDroppedChunks returns how many mic-stream chunks were dropped
// because a slow subscriber's bounded channel was full. Nil-safe: a server
// without a hub reports zero.
func (s *Server) MicStreamDroppedChunks() uint64 {
	if s == nil || s.micStreamHub == nil {
		return 0
	}
	return s.micStreamHub.DroppedChunks()
}

// publishQ72MToMicStream mirrors the host decode in cmd/opencloudxr's
// OnMicAudio (PCM16 little-endian straight through, mu-law via the shared
// tables) into the stream hub. It runs only when the hub has subscribers,
// so the no-listener Q72M path pays nothing. Opus / ADPCM payloads have no
// host PCM decoder in this package (the --url bridge consumes Opus
// passthrough); live non-PCM frames are skipped rather than emitting bogus
// bytes, while muted frames of any codec still publish correctly-sized
// silence. OnMicAudio / MicSink / bridge / spatial are never involved here.
func (s *Server) publishQ72MToMicStream(hdr AudioHeader, payload []byte, muted bool) {
	hub := s.micStreamHub
	if hub == nil || hub.SubscriberCount() == 0 {
		return
	}
	samples := int(hdr.SamplesPerCh)
	if samples <= 0 {
		return
	}
	var mono [960]int16 // max validated SamplesPerCh; zero-initialized silence
	if samples > len(mono) {
		samples = len(mono)
	}
	switch {
	case muted:
		hub.Publish(mono[:samples], true)
	case hdr.Codec == AudioCodecPCM16:
		n := len(payload) / 2
		if n > samples {
			n = samples
		}
		for i := 0; i < n; i++ {
			mono[i] = int16(binary.LittleEndian.Uint16(payload[i*2:]))
		}
		hub.Publish(mono[:n], false)
	case hdr.Codec == AudioCodecMuLaw:
		n := DecodeMuLawStereo(mono[:], payload)
		if n > samples {
			n = samples
		}
		hub.Publish(mono[:n], false)
	default:
		// Opus / ADPCM: no host PCM decode available; skip this chunk.
	}
}

// handleMicStream serves GET /api/mic/stream: a never-ending
// audio/L16 PCM stream (48 kHz default, or 16 kHz with ?rate=16000) for
// OpenClinXR STT / voice agents.
//
// Auth runs BEFORE the first PCM byte (actually before everything else,
// including the slot allocation): the session credential gate is
// checkToken -- Authorization: Bearer, X-OpenCloudXR-Token, ?token=, or a
// live ocx_session cookie -- and the read-only metrics token is rejected
// there. Unlike requireToken (which writes an "unauthorized" body via
// http.Error), an unauthenticated request here gets a bare
// WriteHeader(401) with an EMPTY body, so no byte can ever be mistaken for
// audio. The same per-IP failed-auth limiter as authorize() applies: a
// failure counts against authLimiter, a success resets it, and a blocked
// IP gets a bare 429 (Retry-After, EMPTY body) before any subscriber slot
// is taken. With no token configured the limiter is skipped entirely.
// The viewer Origin allowlist is enforced whenever an Origin
// header is present (403, also empty). Rates other than 16000/48000 are
// 400; methods other than GET are 405; a full subscriber registry is 503.
// While streaming, checkToken(r) is re-run about every second (ticker when
// idle, deadline check on each chunk when busy): a cookie session that is
// logged out or expires ends the stream instead of flowing on.
func (s *Server) handleMicStream(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if s.tokenSet && s.authLimiter != nil && s.authLimiter.blocked(ip) {
		w.Header().Set("Retry-After", strconv.Itoa(int(authFailWindow.Seconds())))
		w.WriteHeader(http.StatusTooManyRequests) // empty body on purpose
		return
	}
	if !s.checkToken(r) {
		if s.tokenSet && s.authLimiter != nil {
			s.authLimiter.fail(ip)
		}
		w.WriteHeader(http.StatusUnauthorized) // empty body on purpose
		return
	}
	if s.tokenSet && s.authLimiter != nil {
		s.authLimiter.success(ip)
	}
	if !s.checkViewerOrigin(r) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	rate := micStreamRate48k
	if vals, ok := r.URL.Query()["rate"]; ok && len(vals) > 0 {
		parsed, err := strconv.Atoi(vals[0])
		if err != nil || (parsed != micStreamRate48k && parsed != micStreamRate16k) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		rate = parsed
	}

	hub := s.micStreamHub
	if hub == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	sub, err := hub.Subscribe(rate)
	if err != nil {
		if errors.Is(err, errMicStreamBadRate) {
			w.WriteHeader(http.StatusBadRequest)
		} else {
			w.WriteHeader(http.StatusServiceUnavailable) // full (or closed)
		}
		return
	}
	defer hub.Unsubscribe(sub)

	h := w.Header()
	h.Set("Content-Type", fmt.Sprintf("audio/L16; rate=%d; channels=1", rate))
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	flusher, _ := w.(http.Flusher)
	w.WriteHeader(http.StatusOK)
	if flusher != nil {
		flusher.Flush() // headers reach the STT client immediately
	}

	// Periodic credential recheck: the gate at handler entry is not
	// enough for a never-ending stream -- a browser session can be logged
	// out (POST /api/auth/logout) or expire while audio keeps flowing, and
	// logout must stop the audio, not just block new requests. Re-running
	// checkToken(r) covers every carrier uniformly: a logged-out/expired
	// ocx_session cookie now fails, while Bearer / X-OpenCloudXR-Token /
	// ?token= credentials (and no-token servers, where checkToken is
	// always true) keep passing. Skipped entirely when no token is
	// configured. The ticker covers the idle case; the per-chunk deadline
	// check below covers the busy case, where Go's random select could
	// otherwise repeatedly pick the ever-ready audio channel over the
	// ticker and delay the recheck indefinitely.
	var authTick <-chan time.Time
	var recheckInterval time.Duration
	lastAuthCheck := time.Now() // the entry gate just checked
	if s.tokenSet {
		recheckInterval = micStreamAuthRecheckDuration()
		ticker := time.NewTicker(recheckInterval)
		defer ticker.Stop()
		authTick = ticker.C
	}

	var serverDone <-chan struct{}
	if s.ctx != nil {
		serverDone = s.ctx.Done()
	}
	ctxDone := r.Context().Done()
	for {
		select {
		case <-ctxDone:
			return
		case <-serverDone:
			return
		case <-authTick:
			if !s.checkToken(r) {
				return // session logged out/expired; deferred Unsubscribe frees the slot
			}
			lastAuthCheck = time.Now()
		case chunk, ok := <-sub.ch:
			if !ok { // hub closed (server shutdown)
				return
			}
			if len(chunk) == 0 {
				continue
			}
			if authTick != nil && time.Since(lastAuthCheck) >= recheckInterval {
				if !s.checkToken(r) {
					return // logged out/expired: end before writing this chunk
				}
				lastAuthCheck = time.Now()
			}
			// The hub lock is NOT held here: Publish only ever touches the
			// channel under the lock, and this Write/Flush runs lock-free.
			if _, err := w.Write(chunk); err != nil {
				return // client disconnected
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
	}
}
