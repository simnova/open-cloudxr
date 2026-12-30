package transport

import (
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

func latencyRows(t *testing.T, srv *Server) []HopRow {
	t.Helper()
	rec := httptest.NewRecorder()
	srv.handleLatency(rec, httptest.NewRequest(http.MethodGet, "/api/latency", nil))
	var rows []HopRow
	if err := json.Unmarshal(rec.Body.Bytes(), &rows); err != nil {
		t.Fatalf("latency JSON %q: %v", rec.Body.String(), err)
	}
	return rows
}

func TestLatencyFollowsOnePairThroughTheServer(t *testing.T) {
	srv := newMetricsHealthSummaryServer(t, ServerConfig{})
	if rows := latencyRows(t, srv); len(rows) != 0 {
		t.Fatalf("rows before any pair: %+v", rows)
	}
	srv.PrepareStereoPair(7)
	srv.NotePageTiming(7, 0, 1, 2, 3, 20)
	srv.NotePageTiming(7, 1, 1, 2, 3, 25)
	for eye := range 2 {
		f := encoder.EncodedFrame{PairID: 7, Eye: eye, AU: make([]byte, 100*(eye+1)), IsKey: eye == 1}
		srv.SendEyeFrame(f)
		srv.hops.sent(f, time.Now())
	}
	rows := latencyRows(t, srv)
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	r := rows[0]
	if r.PoseSeq != srv.nextPoseSeq || r.PageWait != 2 || r.PageRender != 3 || r.PageQueue != 1 ||
		r.PageEncode != [2]float64{20, 25} || r.Bytes != [2]int{100, 200} || !r.Key {
		t.Fatalf("row = %+v", r)
	}
	for eye := range 2 {
		if r.Prep <= 0 || r.EncRx[eye] < r.Prep || r.SendStart[eye] < r.EncRx[eye] || r.SendDone[eye] < r.SendStart[eye] {
			t.Fatalf("eye %d steps out of order: %+v", eye, r)
		}
	}
}

func TestLatencyIgnoresBadAndReplacedPairs(t *testing.T) {
	srv := newMetricsHealthSummaryServer(t, ServerConfig{})
	srv.PrepareStereoPair(3)
	nan := float32(math.NaN())
	srv.NotePageTiming(3, 2, 0, 1, 1, 1)
	srv.NotePageTiming(3, -1, 0, 1, 1, 1)
	srv.NotePageTiming(3, 0, 0, nan, 1, 1)
	srv.NotePageTiming(3, 0, 0, 1, -1, 1)
	srv.NotePageTiming(3, 0, 0, 1, 1, float32(math.Inf(1)))
	srv.NotePageTiming(3+hopRows, 0, 0, 1, 1, 1)
	if r := latencyRows(t, srv)[0]; r.PageWait != 0 || r.PageRender != 0 || r.PageEncode != [2]float64{} {
		t.Fatalf("bad timing was kept: %+v", r)
	}
	srv.PrepareStereoPair(3 + hopRows)
	srv.NotePageTiming(3, 0, 0, 9, 9, 9)
	rows := latencyRows(t, srv)
	if len(rows) != 1 || rows[0].PageWait != 0 {
		t.Fatalf("a late report changed the newer pair: %+v", rows)
	}
}
