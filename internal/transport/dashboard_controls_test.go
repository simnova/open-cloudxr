// dashboard_controls_test.go -- handler tests for the two clinician
// dashboard controls that previously had no coverage: POST /api/render-scale
// (handleRenderScale) and POST /api/test-haptic (handleTestHaptic). All
// cases run offline through the real HTTP mux on an httptest server: no
// GPU, no headset, and no WebTransport session (the test-haptic cases
// therefore exercise the no-headset sent=false path).
package transport

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// dcRenderScaleRecorder stands in for the --url mode DRS hook. The handler
// runs on the httptest server goroutine, so every field is an atomic.
type dcRenderScaleRecorder struct {
	calls       atomic.Int32
	lastScale   atomic.Uint32
	lastSet     atomic.Bool
	lastAuto    atomic.Int32
	returnFalse atomic.Bool
}

func newDCRecorder() *dcRenderScaleRecorder {
	return &dcRenderScaleRecorder{}
}

func (r *dcRenderScaleRecorder) callback(scalePct uint16, setScale bool, autoMode int) bool {
	r.calls.Add(1)
	r.lastScale.Store(uint32(scalePct))
	r.lastSet.Store(setScale)
	r.lastAuto.Store(int32(autoMode))
	return !r.returnFalse.Load()
}

// dcNewServer builds a Server (never Started: no listeners, no GPU) and
// serves its real HTTP mux -- requireToken wrappers included -- on a
// loopback httptest server.
func dcNewServer(t *testing.T, cfg ServerConfig) (*Server, string) {
	t.Helper()
	if cfg.HTTPAddr == "" {
		cfg.HTTPAddr = "127.0.0.1:0"
	}
	if cfg.WTAddr == "" {
		cfg.WTAddr = "127.0.0.1:0"
	}
	cfg.DisableTrace = true
	srv, err := NewServer(cfg)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.buildHTTPServer()
	ts := httptest.NewServer(srv.httpSrv.Handler)
	t.Cleanup(ts.Close)
	return srv, ts.URL
}

func dcDo(t *testing.T, method, url, body, token string) (int, []byte) {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatalf("NewRequest(%s %s): %v", method, url, err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("X-OpenCloudXR-Token", token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read %s %s body: %v", method, url, err)
	}
	return resp.StatusCode, b
}

type dcRenderScaleResponse struct {
	OK       bool   `json:"ok"`
	Auto     bool   `json:"auto"`
	AutoDRS  string `json:"autoDRS"`
	ScalePct uint16 `json:"scalePct"`
}

func dcDecodeRenderScale(t *testing.T, body []byte) dcRenderScaleResponse {
	t.Helper()
	var resp dcRenderScaleResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatalf("decode render-scale response %q: %v", body, err)
	}
	return resp
}

// TestDashboardControlsRenderScaleRejectsBadRequests pins the 405/400 gates
// of POST /api/render-scale and proves the OnRenderScale callback is never
// invoked for any of them.
func TestDashboardControlsRenderScaleRejectsBadRequests(t *testing.T) {
	cases := []struct {
		name        string
		method      string
		body        string
		nilCallback bool
		wantStatus  int
	}{
		{name: "non-POST GET", method: http.MethodGet, body: `{"scalePct":75}`, wantStatus: http.StatusMethodNotAllowed},
		{name: "non-POST PUT", method: http.MethodPut, body: `{"scalePct":75}`, wantStatus: http.StatusMethodNotAllowed},
		{name: "nil OnRenderScale", method: http.MethodPost, body: `{"scalePct":75}`, nilCallback: true, wantStatus: http.StatusBadRequest},
		{name: "invalid JSON", method: http.MethodPost, body: `{"scalePct":`, wantStatus: http.StatusBadRequest},
		{name: "empty object", method: http.MethodPost, body: `{}`, wantStatus: http.StatusBadRequest},
		{name: "scalePct 49 below range", method: http.MethodPost, body: `{"scalePct":49}`, wantStatus: http.StatusBadRequest},
		{name: "scalePct 126 above range", method: http.MethodPost, body: `{"scalePct":126}`, wantStatus: http.StatusBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := newDCRecorder()
			cfg := ServerConfig{}
			if !tc.nilCallback {
				cfg.OnRenderScale = rec.callback
			}
			_, base := dcNewServer(t, cfg)

			code, body := dcDo(t, tc.method, base+"/api/render-scale", tc.body, "")
			if code != tc.wantStatus {
				t.Fatalf("status = %d (%s), want %d", code, body, tc.wantStatus)
			}
			if got := rec.calls.Load(); got != 0 {
				t.Fatalf("OnRenderScale called %d times, want 0", got)
			}
		})
	}
}

// TestDashboardControlsRenderScaleAcceptedAndModes pins the accepted
// scalePct boundaries (50 and 125), the auto:true/false mode mapping
// (1/0), the scale-alone operator-grab mapping (2 paused when auto-DRS is
// on, -1 when it is off), and the success JSON (ok/auto/autoDRS/scalePct).
func TestDashboardControlsRenderScaleAcceptedAndModes(t *testing.T) {
	cases := []struct {
		name              string
		body              string
		presetScale       uint32
		presetAutoDRS     uint32 // 0 off, 1 on, 2 paused
		wantCallbackScale uint16
		wantSetScale      bool
		wantAutoMode      int
		wantAuto          bool
		wantAutoDRS       string
		wantScalePct      uint16
		wantStoredAuto    uint32
	}{
		{
			name:              "scalePct 50 lower boundary",
			body:              `{"scalePct":50}`,
			presetScale:       100,
			presetAutoDRS:     0,
			wantCallbackScale: 50,
			wantSetScale:      true,
			wantAutoMode:      -1,
			wantAuto:          false,
			wantAutoDRS:       "off",
			wantScalePct:      50,
			wantStoredAuto:    0,
		},
		{
			name:              "scalePct 125 upper boundary",
			body:              `{"scalePct":125}`,
			presetScale:       100,
			presetAutoDRS:     0,
			wantCallbackScale: 125,
			wantSetScale:      true,
			wantAutoMode:      -1,
			wantAuto:          false,
			wantAutoDRS:       "off",
			wantScalePct:      125,
			wantStoredAuto:    0,
		},
		{
			name:              "auto true alone passes mode 1",
			body:              `{"auto":true}`,
			presetScale:       90,
			presetAutoDRS:     0,
			wantCallbackScale: 0,
			wantSetScale:      false,
			wantAutoMode:      1,
			wantAuto:          true,
			wantAutoDRS:       "on",
			wantScalePct:      90,
			wantStoredAuto:    1,
		},
		{
			name:              "auto false alone passes mode 0",
			body:              `{"auto":false}`,
			presetScale:       90,
			presetAutoDRS:     1,
			wantCallbackScale: 0,
			wantSetScale:      false,
			wantAutoMode:      0,
			wantAuto:          false,
			wantAutoDRS:       "off",
			wantScalePct:      90,
			wantStoredAuto:    0,
		},
		{
			name:              "scale alone pauses when auto-DRS on",
			body:              `{"scalePct":75}`,
			presetScale:       90,
			presetAutoDRS:     1,
			wantCallbackScale: 75,
			wantSetScale:      true,
			wantAutoMode:      2,
			wantAuto:          false,
			wantAutoDRS:       "paused",
			wantScalePct:      75,
			wantStoredAuto:    2,
		},
		{
			name:              "scale alone leaves auto-DRS unchanged when off",
			body:              `{"scalePct":80}`,
			presetScale:       90,
			presetAutoDRS:     0,
			wantCallbackScale: 80,
			wantSetScale:      true,
			wantAutoMode:      -1,
			wantAuto:          false,
			wantAutoDRS:       "off",
			wantScalePct:      80,
			wantStoredAuto:    0,
		},
		{
			name:              "scale with auto true",
			body:              `{"scalePct":110,"auto":true}`,
			presetScale:       90,
			presetAutoDRS:     0,
			wantCallbackScale: 110,
			wantSetScale:      true,
			wantAutoMode:      1,
			wantAuto:          true,
			wantAutoDRS:       "on",
			wantScalePct:      110,
			wantStoredAuto:    1,
		},
		{
			name:              "scale with auto false",
			body:              `{"scalePct":60,"auto":false}`,
			presetScale:       90,
			presetAutoDRS:     1,
			wantCallbackScale: 60,
			wantSetScale:      true,
			wantAutoMode:      0,
			wantAuto:          false,
			wantAutoDRS:       "off",
			wantScalePct:      60,
			wantStoredAuto:    0,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := newDCRecorder()
			srv, base := dcNewServer(t, ServerConfig{OnRenderScale: rec.callback})
			srv.renderScalePct.Store(tc.presetScale)
			srv.autoDRS.Store(tc.presetAutoDRS)

			code, body := dcDo(t, http.MethodPost, base+"/api/render-scale", tc.body, "")
			if code != http.StatusOK {
				t.Fatalf("status = %d (%s), want 200", code, body)
			}
			if got := rec.calls.Load(); got != 1 {
				t.Fatalf("OnRenderScale called %d times, want 1", got)
			}
			if got := uint16(rec.lastScale.Load()); got != tc.wantCallbackScale {
				t.Fatalf("callback scalePct = %d, want %d", got, tc.wantCallbackScale)
			}
			if got := rec.lastSet.Load(); got != tc.wantSetScale {
				t.Fatalf("callback setScale = %v, want %v", got, tc.wantSetScale)
			}
			if got := int(rec.lastAuto.Load()); got != tc.wantAutoMode {
				t.Fatalf("callback autoMode = %d, want %d", got, tc.wantAutoMode)
			}

			resp := dcDecodeRenderScale(t, body)
			want := dcRenderScaleResponse{
				OK:       true,
				Auto:     tc.wantAuto,
				AutoDRS:  tc.wantAutoDRS,
				ScalePct: tc.wantScalePct,
			}
			if resp != want {
				t.Fatalf("response = %+v, want %+v", resp, want)
			}
			if got := srv.renderScalePct.Load(); got != uint32(tc.wantScalePct) {
				t.Fatalf("stored renderScalePct = %d, want %d", got, tc.wantScalePct)
			}
			if got := srv.autoDRS.Load(); got != tc.wantStoredAuto {
				t.Fatalf("stored autoDRS = %d, want %d", got, tc.wantStoredAuto)
			}
		})
	}
}

// TestDashboardControlsRenderScaleCallbackFailureLeavesState pins the 502
// path: when OnRenderScale returns false the stored scale/auto state must
// be exactly what it was before the request, even for a body that would
// have changed both.
func TestDashboardControlsRenderScaleCallbackFailureLeavesState(t *testing.T) {
	rec := newDCRecorder()
	rec.returnFalse.Store(true)
	srv, base := dcNewServer(t, ServerConfig{OnRenderScale: rec.callback})
	srv.renderScalePct.Store(90)
	srv.autoDRS.Store(1)

	code, body := dcDo(t, http.MethodPost, base+"/api/render-scale", `{"scalePct":70,"auto":false}`, "")
	if code != http.StatusBadGateway {
		t.Fatalf("status = %d (%s), want 502", code, body)
	}
	if got := rec.calls.Load(); got != 1 {
		t.Fatalf("OnRenderScale called %d times, want 1", got)
	}
	if got := uint16(rec.lastScale.Load()); got != 70 {
		t.Fatalf("callback scalePct = %d, want 70", got)
	}
	if !rec.lastSet.Load() {
		t.Fatal("callback setScale = false, want true")
	}
	if got := int(rec.lastAuto.Load()); got != 0 {
		t.Fatalf("callback autoMode = %d, want 0", got)
	}
	if got := srv.renderScalePct.Load(); got != 90 {
		t.Fatalf("stored renderScalePct after failure = %d, want unchanged 90", got)
	}
	if got := srv.autoDRS.Load(); got != 1 {
		t.Fatalf("stored autoDRS after failure = %d, want unchanged 1", got)
	}
}

// TestDashboardControlsTestHaptic pins the POST /api/test-haptic gates and
// the no-headset behaviour: SendHaptic has no session to write to, so a
// valid request is 200 with sent=false and no haptic is counted.
func TestDashboardControlsTestHaptic(t *testing.T) {
	srv, base := dcNewServer(t, ServerConfig{})
	url := base + "/api/test-haptic"

	if code, body := dcDo(t, http.MethodGet, url, "", ""); code != http.StatusMethodNotAllowed {
		t.Fatalf("GET status = %d (%s), want 405", code, body)
	}
	if code, body := dcDo(t, http.MethodPost, url, `{"hand":`, ""); code != http.StatusBadRequest {
		t.Fatalf("invalid JSON status = %d (%s), want 400", code, body)
	}
	if code, body := dcDo(t, http.MethodPost, url, `{"hand":2,"intensity":180,"durationMs":60}`, ""); code != http.StatusBadRequest {
		t.Fatalf("hand=2 status = %d (%s), want 400", code, body)
	}

	for _, hand := range []uint8{0, 1} {
		body := fmt.Sprintf(`{"hand":%d,"intensity":180,"durationMs":60}`, hand)
		code, respBody := dcDo(t, http.MethodPost, url, body, "")
		if code != http.StatusOK {
			t.Fatalf("hand=%d status = %d (%s), want 200", hand, code, respBody)
		}
		var resp struct {
			OK   bool  `json:"ok"`
			Sent bool  `json:"sent"`
			Hand uint8 `json:"hand"`
		}
		if err := json.Unmarshal(respBody, &resp); err != nil {
			t.Fatalf("decode test-haptic response %q: %v", respBody, err)
		}
		if !resp.OK || resp.Sent || resp.Hand != hand {
			t.Fatalf("hand=%d response = %+v, want ok:true sent:false hand:%d", hand, resp, hand)
		}
	}
	if got := srv.hapticsSent.Load(); got != 0 {
		t.Fatalf("hapticsSent = %d with no headset connected, want 0", got)
	}
}

// TestDashboardControlsAuthRejectsUnauthenticated proves both routes are
// gated by the session token through the real HTTP mux: without the token
// the request is 401 before either handler (or the render-scale callback)
// runs, and with it render-scale succeeds and test-haptic reports
// sent=false (still no headset).
func TestDashboardControlsAuthRejectsUnauthenticated(t *testing.T) {
	const secret = "dashboard-controls-test-token"
	rec := newDCRecorder()
	srv, base := dcNewServer(t, ServerConfig{Token: secret, OnRenderScale: rec.callback})
	srv.renderScalePct.Store(90)
	srv.autoDRS.Store(0)

	if code, body := dcDo(t, http.MethodPost, base+"/api/render-scale", `{"scalePct":75}`, ""); code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated POST /api/render-scale = %d (%s), want 401", code, body)
	}
	if got := rec.calls.Load(); got != 0 {
		t.Fatalf("OnRenderScale called %d times for unauthenticated request, want 0", got)
	}
	if got := srv.renderScalePct.Load(); got != 90 {
		t.Fatalf("stored renderScalePct after unauthenticated request = %d, want unchanged 90", got)
	}
	if got := srv.autoDRS.Load(); got != 0 {
		t.Fatalf("stored autoDRS after unauthenticated request = %d, want unchanged 0", got)
	}

	if code, body := dcDo(t, http.MethodPost, base+"/api/test-haptic", `{"hand":0,"intensity":180,"durationMs":60}`, ""); code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated POST /api/test-haptic = %d (%s), want 401", code, body)
	}
	if got := srv.hapticsSent.Load(); got != 0 {
		t.Fatalf("hapticsSent after unauthenticated request = %d, want 0", got)
	}

	// Positive control: the same routes with the session token reach the
	// handlers through the real mux.
	code, body := dcDo(t, http.MethodPost, base+"/api/render-scale", `{"scalePct":75}`, secret)
	if code != http.StatusOK {
		t.Fatalf("authenticated POST /api/render-scale = %d (%s), want 200", code, body)
	}
	if got := rec.calls.Load(); got != 1 {
		t.Fatalf("OnRenderScale called %d times for authenticated request, want 1", got)
	}
	resp := dcDecodeRenderScale(t, body)
	if want := (dcRenderScaleResponse{OK: true, Auto: false, AutoDRS: "off", ScalePct: 75}); resp != want {
		t.Fatalf("authenticated render-scale response = %+v, want %+v", resp, want)
	}

	code, body = dcDo(t, http.MethodPost, base+"/api/test-haptic", `{"hand":1,"intensity":180,"durationMs":60}`, secret)
	if code != http.StatusOK {
		t.Fatalf("authenticated POST /api/test-haptic = %d (%s), want 200", code, body)
	}
	var hapticResp struct {
		OK   bool  `json:"ok"`
		Sent bool  `json:"sent"`
		Hand uint8 `json:"hand"`
	}
	if err := json.Unmarshal(body, &hapticResp); err != nil {
		t.Fatalf("decode authenticated test-haptic response %q: %v", body, err)
	}
	if !hapticResp.OK || hapticResp.Sent || hapticResp.Hand != 1 {
		t.Fatalf("authenticated test-haptic response = %+v, want ok:true sent:false hand:1", hapticResp)
	}
}
