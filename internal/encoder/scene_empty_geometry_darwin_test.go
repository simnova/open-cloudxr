//go:build darwin

package encoder

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
)

const emptyGeometryChildEnv = "OCX_TEST_EMPTY_GEOMETRY_CHILD"

func emptyGeometryScene(which string) validateScene {
	s := quadScene()
	switch which {
	case "no-geometry":
		// Header counts of zero: the loader would ask Metal for zero-length buffers.
		return validateScene{mats: s.mats}
	case "no-indices":
		s.indices = nil
		s.draws[0].Count = 0
	case "zero-index-draw":
		s.draws[0].Count = 0
	case "zero-index-draw-beside-valid":
		s.draws = append(s.draws, validateDraw{0, 0, 0, 0,
			[3]float32{0, 1.6, -4}, [3]float32{0.2, 1.8, -4}})
	}
	return s
}

// TestSceneRejectsEmptyGeometry checks that a .cxrscene with no vertices or no
// indices, or with a draw whose indexCount is 0, fails LoadScene with rc=-21
// instead of aborting in Metal (zero-length buffer creation at load, or
// drawIndexedPrimitives with indexCount 0 at render). Each case runs in a child
// process with Metal API validation enabled, because the unfixed code dies with
// SIGABRT there.
func TestSceneRejectsEmptyGeometry(t *testing.T) {
	if which := os.Getenv(emptyGeometryChildEnv); which != "" {
		sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
		if err != nil {
			fmt.Println("CHILD_SKIP no hardware encoder:", err)
			return
		}
		defer func() { _ = sess.Close() }()
		err = sess.LoadScene(writeValidateScene(t, emptyGeometryScene(which)))
		if err == nil {
			renderLuma(t, sess, pitchLevel, 0)
			fmt.Println("CHILD_ACCEPTED")
			os.Exit(3)
		}
		fmt.Println("CHILD_REJECTED", err)
		if !strings.Contains(err.Error(), "rc=-21") {
			os.Exit(4)
		}
		return
	}

	for _, which := range []string{"no-geometry", "no-indices", "zero-index-draw", "zero-index-draw-beside-valid"} {
		t.Run(which, func(t *testing.T) {
			cmd := exec.Command(os.Args[0], "-test.run=^TestSceneRejectsEmptyGeometry$", "-test.count=1")
			cmd.Env = append(os.Environ(), emptyGeometryChildEnv+"="+which, "MTL_DEBUG_LAYER=1")
			out, err := cmd.CombinedOutput()
			text := string(out)
			if strings.Contains(text, "CHILD_SKIP") {
				t.Skipf("no hardware encoder:\n%s", text)
			}
			if err != nil {
				if ee, ok := err.(*exec.ExitError); ok {
					if ws, ok := ee.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
						t.Fatalf("%s killed the process with signal %v:\n%s", which, ws.Signal(), text)
					}
				}
				t.Fatalf("child load of %s failed: %v\n%s", which, err, text)
			}
			if !strings.Contains(text, "CHILD_REJECTED") || !strings.Contains(text, "rc=-21") {
				t.Fatalf("child did not reject %s with rc=-21:\n%s", which, text)
			}
		})
	}

	// A scene with geometry but no draws renders nothing and stays valid.
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()
	noDraws := quadScene()
	noDraws.draws = nil
	if err := sess.LoadScene(writeValidateScene(t, noDraws)); err != nil {
		t.Fatalf("scene with geometry but no draws rejected: %v", err)
	}
	renderLuma(t, sess, pitchLevel, 0)
}
