// mic_stream_session_test.go -- OUT-STREAM-04: a live GET /api/mic/stream
// opened with a browser ocx_session cookie must end when that session is
// logged out or expires, whether PCM is flowing or the stream is idle.
// Bearer / X-OpenCloudXR-Token streams and no-token servers are unaffected.
package transport

import (
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const micStreamSessionToken = "mic-stream-session-token-0123456789"

// micSessionShortRecheck makes the handler re-check credentials every 10ms
// (instead of the ~1s production default) for the duration of the test.
func micSessionShortRecheck(t *testing.T) {
	t.Helper()
	prev := micStreamAuthRecheckIntervalNanos.Load()
	micStreamAuthRecheckIntervalNanos.Store(int64(10 * time.Millisecond))
	t.Cleanup(func() { micStreamAuthRecheckIntervalNanos.Store(prev) })
}

func micSessionCookieHeader(value string) http.Header {
	h := http.Header{}
	h.Set("Cookie", sessionCookieName+"="+value)
	return h
}

func micSessionWaitSubscribers(t *testing.T, srv *Server, want int, within time.Duration, what string) {
	t.Helper()
	deadline := time.Now().Add(within)
	for {
		if got := srv.MicStreamSubscribers(); got == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: MicStreamSubscribers() = %d after %v, want %d", what, srv.MicStreamSubscribers(), within, want)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// micSessionWaitStreamEnd drains the body until the server closes the
// stream, failing if that takes longer than within. It must be the only
// reader of the body while it runs.
func micSessionWaitStreamEnd(t *testing.T, stream *ocxTrack2MicStream, within time.Duration, what string) {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		buf := make([]byte, 4096)
		for {
			_, err := stream.resp.Body.Read(buf)
			if err != nil {
				done <- err
				return
			}
		}
	}()
	select {
	case <-done:
	case <-time.After(within):
		stream.closeStream()
		t.Fatalf("%s: stream did not end within %v", what, within)
	}
}

// micSessionStartPublisher publishes a small PCM frame every 2ms until stop
// is closed; the returned func stops it and waits for the goroutine.
func micSessionStartPublisher(srv *Server) func() {
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(2 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				srv.PublishMicPCM([]int16{111, 222, 333})
			}
		}
	}()
	return func() {
		close(stop)
		wg.Wait()
	}
}

func micSessionLogout(t *testing.T, base, cookieValue string) {
	t.Helper()
	resp, body := phase14Do(t, http.DefaultClient, http.MethodPost, base+"/api/auth/logout", "", sessionCookieName+"="+cookieValue, "", "{}")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/auth/logout = %d (%s), want 200", resp.StatusCode, body)
	}
}

// TestMicStreamEndsOnLogoutOrExpiry is the core OUT-STREAM-04 regression:
// cookie-authenticated streams must terminate within 2s of logout (idle or
// busy) and of session expiry, with the subscriber slot freed.
func TestMicStreamEndsOnLogoutOrExpiry(t *testing.T) {
	for _, tc := range []struct {
		name   string
		busy   bool
		expiry bool
	}{
		{name: "logout while idle", busy: false},
		{name: "logout while publishing", busy: true},
		{name: "expiry while idle", expiry: true},
		{name: "expiry while publishing", busy: true, expiry: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			micSessionShortRecheck(t)
			srv := startPhase6Server(t, ServerConfig{Token: micStreamSessionToken})
			base := "http://" + srv.HTTPAddr()

			// For the expiry cases, install the session store's injectable
			// clock before any session exists. The fake instant is advanced
			// atomically, so the streaming handler's Validate calls race-free.
			var fakeNowNanos atomic.Int64
			var fakeStart time.Time
			if tc.expiry {
				fakeStart = time.Now()
				fakeNowNanos.Store(fakeStart.UnixNano())
				srv.sessions.now = func() time.Time { return time.Unix(0, fakeNowNanos.Load()).UTC() }
			}

			cookie := phase14Unlock(t, http.DefaultClient, base, micStreamSessionToken)
			stream := ocxTrack2MicOpen(t, base, "", micSessionCookieHeader(cookie.Value))
			micSessionWaitSubscribers(t, srv, 1, 2*time.Second, "stream open")

			// Prove audio flows before invalidation.
			if tc.busy {
				stopPub := micSessionStartPublisher(srv)
				defer stopPub()
				time.Sleep(30 * time.Millisecond) // let chunks flow
			} else {
				srv.PublishMicPCM([]int16{777, -777})
				ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, 4)), []int16{777, -777}, "pre-invalidation chunk")
			}

			// Invalidate this browser session.
			if tc.expiry {
				fakeNowNanos.Store(fakeStart.Add(sessionTTL + time.Minute).UnixNano())
			} else {
				micSessionLogout(t, base, cookie.Value)
			}

			micSessionWaitSubscribers(t, srv, 0, 2*time.Second, tc.name)
			micSessionWaitStreamEnd(t, stream, 2*time.Second, tc.name)
		})
	}
}

// TestMicStreamBearerKeepsRunningAfterBrowserLogout: streams authenticated
// with Authorization: Bearer or X-OpenCloudXR-Token are not tied to any
// browser session, so logging another browser out must not end them.
func TestMicStreamBearerKeepsRunningAfterBrowserLogout(t *testing.T) {
	for _, tc := range []struct {
		name string
		hdr  http.Header
	}{
		{name: "bearer", hdr: ocxTrack2MicBearer(micStreamSessionToken)},
		{name: "x-opencloudxr-token", hdr: func() http.Header {
			h := http.Header{}
			h.Set("X-OpenCloudXR-Token", micStreamSessionToken)
			return h
		}()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			micSessionShortRecheck(t)
			srv := startPhase6Server(t, ServerConfig{Token: micStreamSessionToken})
			base := "http://" + srv.HTTPAddr()

			browser := phase14Unlock(t, http.DefaultClient, base, micStreamSessionToken)
			stream := ocxTrack2MicOpen(t, base, "", tc.hdr)
			micSessionWaitSubscribers(t, srv, 1, 2*time.Second, "stream open")

			srv.PublishMicPCM([]int16{100, 200})
			ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, 4)), []int16{100, 200}, "pre-logout chunk")

			// Another browser logs out; wait well past many rechecks.
			micSessionLogout(t, base, browser.Value)
			time.Sleep(150 * time.Millisecond)

			if got := srv.MicStreamSubscribers(); got != 1 {
				t.Fatalf("after browser logout MicStreamSubscribers() = %d, want 1 (token stream must keep running)", got)
			}
			srv.PublishMicPCM([]int16{300, 400})
			ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, 4)), []int16{300, 400}, "post-logout chunk")

			stream.closeStream()
			micSessionWaitSubscribers(t, srv, 0, 2*time.Second, "stream close")
		})
	}
}

// TestMicStreamNoTokenStreamsAsBefore: with no token configured, an
// unauthenticated stream keeps flowing (periodic recheck must be a no-op).
func TestMicStreamNoTokenStreamsAsBefore(t *testing.T) {
	micSessionShortRecheck(t)
	srv := startPhase6Server(t, ServerConfig{})
	base := "http://" + srv.HTTPAddr()

	stream := ocxTrack2MicOpen(t, base, "", nil)
	micSessionWaitSubscribers(t, srv, 1, 2*time.Second, "stream open")

	srv.PublishMicPCM([]int16{1, 2, 3})
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, 6)), []int16{1, 2, 3}, "first chunk")

	time.Sleep(150 * time.Millisecond) // many recheck intervals pass
	if got := srv.MicStreamSubscribers(); got != 1 {
		t.Fatalf("no-token server MicStreamSubscribers() = %d, want 1", got)
	}
	srv.PublishMicPCM([]int16{4, 5, 6})
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, 6)), []int16{4, 5, 6}, "second chunk")

	stream.closeStream()
	micSessionWaitSubscribers(t, srv, 0, 2*time.Second, "stream close")
}

// TestMicStreamCookieMuteStillSendsSilence: clinician mute on a
// cookie-authenticated stream still emits silence and keeps it open; the
// periodic credential recheck must not disturb that.
func TestMicStreamCookieMuteStillSendsSilence(t *testing.T) {
	micSessionShortRecheck(t)
	srv := startPhase6Server(t, ServerConfig{Token: micStreamSessionToken})
	base := "http://" + srv.HTTPAddr()

	cookie := phase14Unlock(t, http.DefaultClient, base, micStreamSessionToken)
	stream := ocxTrack2MicOpen(t, base, "", micSessionCookieHeader(cookie.Value))
	micSessionWaitSubscribers(t, srv, 1, 2*time.Second, "stream open")
	defer stream.closeStream()

	ocxTrack2MicPostMute(t, base, micStreamSessionToken, true)
	srv.PublishMicPCM([]int16{2000, -2000})
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, 4)), []int16{0, 0}, "muted silence")

	time.Sleep(100 * time.Millisecond) // rechecks pass; stream stays open
	if got := srv.MicStreamSubscribers(); got != 1 {
		t.Fatalf("muted MicStreamSubscribers() = %d, want 1 (mute must keep stream open)", got)
	}

	ocxTrack2MicPostMute(t, base, micStreamSessionToken, false)
	srv.PublishMicPCM([]int16{2000, -2000})
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, 4)), []int16{2000, -2000}, "post-unmute live")
}
