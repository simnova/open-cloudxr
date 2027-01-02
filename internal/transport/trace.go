package transport

import (
	"bufio"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/simnova/open-cloudxr/internal/recording"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// ErrTraceTruncated is returned (wrapped) by LoadTrace when a trace stream
// ends early (io.ErrUnexpectedEOF) after at least one valid sample was read,
// e.g. a .jsonl.gz recording copied before the recorder was Closed because
// the server was killed. Callers may recover the returned samples.
var ErrTraceTruncated = errors.New("trace: truncated (unexpected EOF)")

// DefaultTraceRingCapacity retains 3 minutes of 90 Hz 6-DoF headset telemetry
// in fixed memory (~16,200 poses) so any live session can be saved on demand.
const DefaultTraceRingCapacity = 16200

// TraceMeta is written as line 1 of every recorded JSONL/JSONL.GZ motion trace.
type TraceMeta struct {
	Type    string `json:"type"`
	Version string `json:"version"`
	Created string `json:"created"`
	Width   uint16 `json:"width"`
	Height  uint16 `json:"height"`
	Bitrate int    `json:"bitrate_mbps"`
	Scene   string `json:"scene,omitempty"`
}

// TraceSample captures one 90 Hz 6-DoF headset pose + host prediction/link state
// for deterministic offline motion-comfort and GPU/HEVC visual quality replay.
type TraceSample struct {
	Type       string      `json:"type,omitempty"`
	TMs        float64     `json:"t_ms"`
	Seq        uint32      `json:"seq"`
	SampleMs   float64     `json:"sample_ms"`
	Flags      uint32      `json:"flags,omitempty"`
	C2WL       [16]float32 `json:"c2w_l"`
	ProjL      [16]float32 `json:"proj_l"`
	C2WR       [16]float32 `json:"c2w_r"`
	ProjR      [16]float32 `json:"proj_r"`
	Vel        [3]float32  `json:"vel,omitempty"`
	AngDps     float32     `json:"ang_dps,omitempty"`
	PredShift  [3]float32  `json:"pred_shift,omitempty"`
	Overscan   [2]float32  `json:"overscan,omitempty"`
	RttMs      float32     `json:"rtt_ms,omitempty"`
	BitrateBps uint32      `json:"bitrate_bps,omitempty"`
	FovK       float32     `json:"fov_k,omitempty"`
}

// TraceStatus reports live flight-recorder buffer and file-stream status.
type TraceStatus struct {
	Samples        int     `json:"samples"`
	Capacity       int     `json:"capacity"`
	DurationSec    float64 `json:"durationSec"`
	RecordingPath  string  `json:"recordingPath,omitempty"`
	RecordingError string  `json:"recordingError,omitempty"`
	Written        uint64  `json:"written"`
	Dropped        uint64  `json:"dropped"`
}

// TraceRecorder maintains an always-on bounded rolling ring of 90 Hz 6-DoF
// poses plus an optional non-blocking background JSONL/JSONL.GZ stream writer.
type TraceRecorder struct {
	mu      sync.Mutex
	meta    TraceMeta
	ring    []TraceSample
	head    int
	count   int
	recPath string
	ch      chan TraceSample
	done    chan struct{}
	written uint64
	dropped uint64
	closed  bool
	// recordingErr is the first file write/flush/close error, guarded by mu.
	// Once set, Record stops queueing samples to the file (the ring and
	// SaveSnapshot are unaffected) and no further errors are kept or logged.
	recordingErr error
	// Test seams, set only by newTraceRecorder before the writer starts.
	// Nil openFile means a real owner-only file; nil logger means slog.Default.
	openFile func(path string) (io.WriteCloser, error)
	logger   *slog.Logger
}

// NewTraceRecorder allocates a rolling flight recorder and optionally starts
// streaming every incoming pose asynchronously to recordPath (.jsonl or .jsonl.gz).
func NewTraceRecorder(capacity int, meta TraceMeta, recordPath string) (*TraceRecorder, error) {
	return newTraceRecorder(capacity, meta, recordPath, nil, nil)
}

// newTraceRecorder is NewTraceRecorder with seams for tests: openFile replaces
// the underlying recording file (nil for a real file) and logger receives the
// single recording-failure warning (nil for slog.Default).
func newTraceRecorder(capacity int, meta TraceMeta, recordPath string, openFile func(path string) (io.WriteCloser, error), logger *slog.Logger) (*TraceRecorder, error) {
	if capacity <= 0 {
		capacity = DefaultTraceRingCapacity
	}
	meta.Type = "meta"
	if meta.Created == "" {
		meta.Created = time.Now().UTC().Format(time.RFC3339)
	}
	tr := &TraceRecorder{
		meta:     meta,
		ring:     make([]TraceSample, capacity),
		openFile: openFile,
		logger:   logger,
	}
	if recordPath != "" {
		if err := tr.startFileLocked(recordPath); err != nil {
			return nil, err
		}
	}
	return tr, nil
}

func (tr *TraceRecorder) startFileLocked(path string) error {
	if dir := filepath.Dir(path); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("trace: mkdir %s: %w", dir, err)
		}
	}
	var f io.WriteCloser
	if tr.openFile != nil {
		var err error
		f, err = tr.openFile(path)
		if err != nil {
			return fmt.Errorf("trace: create %s: %w", path, err)
		}
	} else {
		kept, err := recording.Keep(path)
		if err != nil {
			return err
		}
		if kept != "" {
			slog.Info("Earlier recording kept", "path", kept)
		}
		file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o600)
		if err != nil {
			return fmt.Errorf("trace: create %s: %w", path, err)
		}
		// OpenFile's perm only applies when creating; tighten an existing file.
		if err := file.Chmod(0o600); err != nil {
			_ = file.Close()
			return fmt.Errorf("trace: chmod %s: %w", path, err)
		}
		f = file
	}
	var gz *gzip.Writer
	var w io.Writer = f
	if strings.HasSuffix(strings.ToLower(path), ".gz") {
		gz = gzip.NewWriter(f)
		w = gz
	}
	bw := bufio.NewWriterSize(w, 64*1024)
	enc := json.NewEncoder(bw)
	if err := enc.Encode(tr.meta); err != nil {
		if gz != nil {
			_ = gz.Close()
		}
		_ = f.Close()
		return fmt.Errorf("trace: write meta: %w", err)
	}
	ch := make(chan TraceSample, 512)
	done := make(chan struct{})
	tr.recPath = path
	tr.ch = ch
	tr.done = done
	if err := bw.Flush(); err != nil {
		tr.setRecordingError(err)
	}

	go func() {
		defer close(done)
		defer func() {
			if err := bw.Flush(); err != nil {
				tr.setRecordingError(err)
			}
			if gz != nil {
				if err := gz.Close(); err != nil {
					tr.setRecordingError(err)
				}
			}
			if err := f.Close(); err != nil {
				tr.setRecordingError(err)
			}
		}()
		n := 0
		for s := range ch {
			if err := enc.Encode(&s); err != nil {
				tr.setRecordingError(err)
				return
			}
			n++
			tr.mu.Lock()
			tr.written++
			tr.mu.Unlock()
			if n%90 == 0 {
				if err := bw.Flush(); err != nil {
					tr.setRecordingError(err)
					return
				}
				if gz != nil {
					if err := gz.Flush(); err != nil {
						tr.setRecordingError(err)
						return
					}
				}
			}
		}
	}()
	return nil
}

// setRecordingError keeps the first recording write/flush/close error and
// logs exactly one warning for it. It runs on the writer goroutine (and once
// at startup), never on the Record pose path.
func (tr *TraceRecorder) setRecordingError(err error) {
	if err == nil {
		return
	}
	tr.mu.Lock()
	if tr.recordingErr != nil {
		tr.mu.Unlock()
		return
	}
	tr.recordingErr = err
	path := tr.recPath
	logger := tr.logger
	tr.mu.Unlock()
	if logger == nil {
		logger = slog.Default()
	}
	logger.Warn("trace recording failed; file streaming stopped", "path", path, "error", err.Error())
}

// Record appends one 90 Hz sample to the rolling ring and non-blockingly enqueues
// it for file streaming if active. Never blocks the pose hot path.
func (tr *TraceRecorder) Record(s TraceSample) {
	if tr == nil {
		return
	}
	tr.mu.Lock()
	tr.ring[tr.head] = s
	tr.head = (tr.head + 1) % len(tr.ring)
	if tr.count < len(tr.ring) {
		tr.count++
	}
	// Send while holding mu: the select is non-blocking so this never waits
	// on file I/O, and Close cannot close ch concurrently (it takes mu too).
	// After a recording failure, stop queueing to the file; the ring above
	// still advances so Snapshot/SaveSnapshot keep working.
	if tr.ch != nil && !tr.closed && tr.recordingErr == nil {
		select {
		case tr.ch <- s:
		default:
			tr.dropped++
		}
	}
	tr.mu.Unlock()
}

// Snapshot returns a chronological copy of all samples currently in the rolling ring.
func (tr *TraceRecorder) Snapshot() (TraceMeta, []TraceSample) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	out := make([]TraceSample, tr.count)
	if tr.count == 0 {
		return tr.meta, out
	}
	start := (tr.head - tr.count + len(tr.ring)) % len(tr.ring)
	for i := 0; i < tr.count; i++ {
		out[i] = tr.ring[(start+i)%len(tr.ring)]
	}
	return tr.meta, out
}

// Status returns rolling buffer occupancy and active file streaming counters.
func (tr *TraceRecorder) Status() TraceStatus {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	var dur float64
	if tr.count >= 2 {
		first := tr.ring[(tr.head-tr.count+len(tr.ring))%len(tr.ring)]
		last := tr.ring[(tr.head-1+len(tr.ring))%len(tr.ring)]
		if last.TMs > first.TMs {
			dur = (last.TMs - first.TMs) / 1000.0
		}
	}
	recordingErr := ""
	if tr.recordingErr != nil {
		recordingErr = tr.recordingErr.Error()
	}
	return TraceStatus{
		Samples:        tr.count,
		Capacity:       len(tr.ring),
		DurationSec:    dur,
		RecordingPath:  tr.recPath,
		RecordingError: recordingErr,
		Written:        tr.written,
		Dropped:        tr.dropped,
	}
}

// SaveSnapshot writes the entire chronological rolling ring buffer to path
// (.jsonl or .jsonl.gz) atomically via a temp file rename.
func (tr *TraceRecorder) SaveSnapshot(path string) (int, float64, error) {
	meta, samples := tr.Snapshot()
	dir := filepath.Dir(path)
	if dir != "." {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return 0, 0, fmt.Errorf("trace: mkdir %s: %w", dir, err)
		}
	}
	// Unpredictable temp name (os.CreateTemp uses O_EXCL) with owner-only 0600
	// permissions, then atomically renamed into place.
	f, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return 0, 0, fmt.Errorf("trace: create temp file in %s: %w", dir, err)
	}
	tmp := f.Name()
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return 0, 0, fmt.Errorf("trace: chmod %s: %w", tmp, err)
	}
	var gz *gzip.Writer
	var w io.Writer = f
	if strings.HasSuffix(strings.ToLower(path), ".gz") {
		gz = gzip.NewWriter(f)
		w = gz
	}
	bw := bufio.NewWriterSize(w, 64*1024)
	enc := json.NewEncoder(bw)
	if err := enc.Encode(meta); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return 0, 0, err
	}
	for i := range samples {
		if err := enc.Encode(&samples[i]); err != nil {
			_ = f.Close()
			_ = os.Remove(tmp)
			return 0, 0, err
		}
	}
	if err := bw.Flush(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return 0, 0, err
	}
	if gz != nil {
		if err := gz.Close(); err != nil {
			_ = f.Close()
			_ = os.Remove(tmp)
			return 0, 0, err
		}
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return 0, 0, err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return 0, 0, err
	}
	var dur float64
	if len(samples) >= 2 && samples[len(samples)-1].TMs > samples[0].TMs {
		dur = (samples[len(samples)-1].TMs - samples[0].TMs) / 1000.0
	}
	return len(samples), dur, nil
}

// Close flushes and closes any active streaming trace file.
func (tr *TraceRecorder) Close() {
	if tr == nil {
		return
	}
	tr.mu.Lock()
	if tr.closed {
		done := tr.done
		tr.mu.Unlock()
		if done != nil {
			<-done
		}
		return
	}
	tr.closed = true
	ch := tr.ch
	done := tr.done
	if ch != nil {
		close(ch)
	}
	tr.mu.Unlock()
	// Release mu before waiting: the writer goroutine takes mu to bump written.
	if ch != nil {
		<-done
	}
}

// LoadTrace reads a .jsonl or .jsonl.gz motion trace produced by TraceRecorder.
func LoadTrace(path string) (TraceMeta, []TraceSample, error) {
	f, err := os.Open(path)
	if err != nil {
		return TraceMeta{}, nil, err
	}
	defer func() { _ = f.Close() }()

	var r io.Reader = f
	if strings.HasSuffix(strings.ToLower(path), ".gz") {
		gz, err := gzip.NewReader(f)
		if err != nil {
			return TraceMeta{}, nil, err
		}
		defer func() { _ = gz.Close() }()
		r = gz
	}

	var meta TraceMeta
	var samples []TraceSample
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		if strings.Contains(line, `"type":"meta"`) || strings.Contains(line, `"type": "meta"`) {
			_ = json.Unmarshal([]byte(line), &meta)
			continue
		}
		var s TraceSample
		if err := json.Unmarshal([]byte(line), &s); err != nil {
			continue
		}
		samples = append(samples, s)
	}
	if err := sc.Err(); err != nil {
		if errors.Is(err, io.ErrUnexpectedEOF) && len(samples) > 0 {
			return meta, samples, fmt.Errorf("%w: %w", ErrTraceTruncated, err)
		}
		return meta, samples, err
	}
	return meta, samples, nil
}
