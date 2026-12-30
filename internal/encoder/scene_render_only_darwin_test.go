//go:build darwin

package encoder

import (
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

// The GPU timing mode must render pairs and hand nothing to the encoder, or its
// numbers include encoder waits.
func TestSceneRenderOnlySkipsTheEncoder(t *testing.T) {
	path := writeGrabCullScene(t, 1.6)
	for _, encode := range []bool{false, true} {
		var encoded atomic.Int64
		sess, err := Open(DefaultConfig(), func(EncodedFrame) { encoded.Add(1) })
		if err != nil {
			t.Skipf("no hardware encoder: %v", err)
		}
		t.Cleanup(func() { _ = sess.Close() })
		if err := sess.LoadScene(path); err != nil {
			t.Fatal(err)
		}
		left, right := profileEyes(0, 0)
		scene := DemoSceneParams{FovCx: 0.5, FovCy: 0.5}
		// A busy machine's encoder may drop a picture, so send pairs until one comes
		// out. Without the encoder, the same few pairs must produce none.
		const fewPairs = 3
		pairs := uint64(0)
		for deadline := time.Now().Add(5 * time.Second); pairs < fewPairs || (encode && encoded.Load() == 0 && time.Now().Before(deadline)); {
			pairs++
			err := sess.renderScenePair(encode, pairs, int64(pairs)*20_000, scene, left, profileProj, right, profileProj)
			if err != nil && !errors.Is(err, ErrBusy) {
				t.Fatal(err)
			}
			time.Sleep(20 * time.Millisecond)
		}
		if st := sceneStats(t, sess); uint64(st.RenderedPairs) != pairs {
			t.Errorf("encode=%v: rendered %d pairs, want %d", encode, st.RenderedPairs, pairs)
		}
		_ = sess.Close() // delivers the last frames
		if got := encoded.Load() > 0; got != encode {
			t.Errorf("encode=%v: frames reached the encoder: %v", encode, got)
		}
	}
}
