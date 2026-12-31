//go:build darwin

package encoder

import (
	"errors"
	"sync"
	"testing"
	"time"
)

// TestLiveRecoversFromLostSession invalidates a real VideoToolbox session under
// a running Live and expects key frames from both eyes at a higher epoch.
func TestLiveRecoversFromLostSession(t *testing.T) {
	for _, tc := range []struct {
		name  string
		scene bool
		eye   int
	}{
		{name: "demo room, left eye", eye: 0},
		{name: "scene, right eye", scene: true, eye: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			var good, keys int
			var maxEpoch uint32
			var keyEpoch [2]uint32
			live, err := OpenLive(DefaultConfig(), func(f EncodedFrame) {
				if f.Status != 0 {
					return
				}
				mu.Lock()
				defer mu.Unlock()
				good++
				maxEpoch = max(maxEpoch, f.CodecEpoch)
				if f.IsKey && len(f.HVCC) > 0 {
					keys++
					keyEpoch[f.Eye] = f.CodecEpoch
				}
			}, nil, nil)
			if err != nil {
				t.Skipf("no hardware encoder: %v", err)
			}
			defer live.Close()
			submit := live.SubmitDemoPair
			if tc.scene {
				if err = live.LoadSceneWithOptions(writeValidateScene(t, quadScene()), SceneOptions{}); err != nil {
					t.Fatal(err)
				}
				submit = live.SubmitScenePair
			}

			var pair uint64
			// run submits until cond holds, reopening only when told to.
			run := func(what string, cond func() bool, reopen bool) {
				t.Helper()
				deadline := time.Now().Add(20 * time.Second)
				for {
					mu.Lock()
					ok := cond()
					mu.Unlock()
					if ok {
						return
					}
					if time.Now().After(deadline) {
						t.Fatalf("timed out waiting for %s", what)
					}
					pair++
					err = submit(pair, int64(pair)*11111, DemoSceneParams{TimeSec: 1, FovK: 1, FovCx: 0.5, FovCy: 0.5},
						identityMat, identityMat, identityMat, identityMat)
					switch {
					case err == nil:
					case errors.Is(err, ErrBusy):
						time.Sleep(time.Millisecond)
					case reopen && live.Faulted():
						if err = live.Reopen(t.Context()); err != nil {
							t.Fatal(err)
						}
					default:
						t.Fatalf("submit pair %d: %v", pair, err)
					}
				}
			}
			live.RequestKeyframe()
			run("video before the fault", func() bool { return good >= 20 && keys >= 2 }, false)
			for eye := range 2 {
				if err = live.SetBitrateDRL(eye, 9_000_000, 360_000, 0.066); err != nil {
					t.Fatal(err)
				}
			}

			old := live.gen.Load().sess.(*Session)
			old.loseCompressionSession(tc.eye)
			mu.Lock()
			before := maxEpoch
			mu.Unlock()
			run("key frames after the fault", func() bool { return keyEpoch[0] > before && keyEpoch[1] > before }, true)
			if live.gen.Load().sess.(*Session) == old {
				t.Fatal("session was not replaced")
			}
			mu.Lock()
			resumed := good
			mu.Unlock()
			run("steady video after the fault", func() bool { return good >= resumed+20 }, false)
			if st := live.gen.Load().sess.Stats(); st.Bad {
				t.Fatalf("replacement is faulted: %s", st.Error)
			}
		})
	}
}
