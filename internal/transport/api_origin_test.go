package transport

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMutationOrigins(t *testing.T) {
	for _, token := range []string{"", "test-token"} {
		s, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0", Token: token})
		if err != nil {
			t.Fatal(err)
		}
		routes := map[string]http.HandlerFunc{
			"switch-url": s.handleSwitchURL, "bitrate": s.handleBitrate,
			"mic": s.handleMic, "render-scale": s.handleRenderScale,
			"test-haptic": s.handleTestHaptic, "session/kick": s.handleKick,
			"pair/mint": s.handlePairMint, "trace/save": s.handleTraceSave,
		}
		for route, handler := range routes {
			for _, origin := range []string{"https://evil.example", "null", "http://rebind.example:8080"} {
				t.Run(route+origin+token, func(t *testing.T) {
					r := httptest.NewRequest(http.MethodPost, "http://rebind.example:8080/api/"+route, strings.NewReader(`{}`))
					r.Header.Set("Origin", origin)
					r.Header.Set("Content-Type", "text/plain")
					r.Header.Set("Authorization", "Bearer "+token)
					beforeMic, beforeScale, beforeBitrate := s.MicMuted(), s.renderScalePct.Load(), s.bitrateCeilBps
					w := httptest.NewRecorder()
					handler(w, r)
					if s.MicMuted() != beforeMic || s.renderScalePct.Load() != beforeScale || s.bitrateCeilBps != beforeBitrate {
						t.Fatal("rejected request changed operator state")
					}
					if w.Code != http.StatusForbidden {
						t.Fatalf("status %d: %s", w.Code, w.Body.String())
					}
				})
			}
		}
	}
}
