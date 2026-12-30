package transport

import (
	"encoding/json"
	"math"
	"net/http"
	"sync"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

// hopRows covers about 90 s of stereo pairs at 90 Hz.
const hopRows = 8192

// HopRow holds the host timestamps of one stereo pair, in ms since the server
// started. 0 means the step has not happened. Joined with the viewer's rings by
// PoseSeq, it shows where the time between head pose and picture goes.
type HopRow struct {
	PoseSeq  uint32  `json:"poseSeq"`
	SampleMs float64 `json:"sampleMs"` // headset clock
	PoseRx   float64 `json:"poseRx"`   // headset pose arrived
	Prep     float64 `json:"prep"`     // pose picked for this pair

	// Host page steps of --url scenes, measured in the page, in ms.
	PageWait   float64    `json:"pageWait"`   // pose received to render start
	PageRender float64    `json:"pageRender"` // render start to encode call
	PageEncode [2]float64 `json:"pageEncode"` // encode call to encoded frame, per eye
	PageQueue  int        `json:"pageQueue"`  // frames already in the encoder

	EncRx     [2]float64 `json:"encRx"`     // encoded frame reached the server
	SendStart [2]float64 `json:"sendStart"` // write to the headset stream began
	SendDone  [2]float64 `json:"sendDone"`  // write returned
	Bytes     [2]int     `json:"bytes"`
	Key       bool       `json:"key"`
}

type hopLog struct {
	start time.Time
	mu    sync.Mutex
	pairs [hopRows]uint64 // pairID stored in each row
	rows  [hopRows]HopRow
}

func newHopLog(start time.Time) *hopLog { return &hopLog{start: start} }

func (h *hopLog) ms(t time.Time) float64 {
	return float64(t.Sub(h.start).Microseconds()) / 1000
}

func (h *hopLog) begin(pairID uint64, poseSeq uint32, sampleMs float64, poseRx, now time.Time) {
	if h == nil {
		return
	}
	row := HopRow{PoseSeq: poseSeq, SampleMs: sampleMs, Prep: h.ms(now)}
	if !poseRx.IsZero() {
		row.PoseRx = h.ms(poseRx)
	}
	h.mu.Lock()
	h.pairs[pairID%hopRows] = pairID
	h.rows[pairID%hopRows] = row
	h.mu.Unlock()
}

// update runs fn on the pair's row, unless a newer pair has replaced it.
func (h *hopLog) update(pairID uint64, fn func(*HopRow)) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.pairs[pairID%hopRows] == pairID {
		fn(&h.rows[pairID%hopRows])
	}
}

func (h *hopLog) encoded(f encoder.EncodedFrame) {
	now := time.Now()
	h.update(f.PairID, func(r *HopRow) {
		r.EncRx[f.Eye] = h.ms(now)
		r.Bytes[f.Eye] = len(f.AU)
		r.Key = r.Key || f.IsKey
	})
}

func (h *hopLog) sent(f encoder.EncodedFrame, begin time.Time) {
	now := time.Now()
	h.update(f.PairID, func(r *HopRow) {
		r.SendStart[f.Eye], r.SendDone[f.Eye] = h.ms(begin), h.ms(now)
	})
}

func (h *hopLog) export() []HopRow {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]HopRow, 0, hopRows)
	for i := range h.rows {
		if h.rows[i].Prep > 0 {
			out = append(out, h.rows[i])
		}
	}
	return out
}

// NotePageTiming records the host page's steps for one eye of a --url pair.
func (s *Server) NotePageTiming(pairID uint64, eye, queued int, waitMs, renderMs, encodeMs float32) {
	if eye < 0 || eye > 1 {
		return
	}
	for _, v := range []float32{waitMs, renderMs, encodeMs} {
		if !(v >= 0 && v < math.MaxInt16) {
			return // the page is untrusted, and NaN would break the JSON export
		}
	}
	s.hops.update(pairID, func(r *HopRow) {
		r.PageWait, r.PageRender = float64(waitMs), float64(renderMs)
		r.PageEncode[eye] = float64(encodeMs)
		r.PageQueue = queued
	})
}

// handleLatency serves the recent per-pair timestamps. They hold no head poses.
func (s *Server) handleLatency(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(s.hops.export())
}
