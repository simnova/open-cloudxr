//go:build darwin

package encoder

import (
	"errors"
	"sync/atomic"
	"testing"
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
		if err := sess.renderScenePair(encode, 1, 0, scene, left, profileProj, right, profileProj); err != nil && !errors.Is(err, ErrBusy) {
			t.Fatal(err)
		}
		if st := sceneStats(t, sess); st.RenderedPairs != 1 {
			t.Errorf("encode=%v: rendered %d pairs, want 1", encode, st.RenderedPairs)
		}
		_ = sess.Close() // delivers the last frames
		if got := encoded.Load() > 0; got != encode {
			t.Errorf("encode=%v: frames reached the encoder: %v", encode, got)
		}
	}
}
