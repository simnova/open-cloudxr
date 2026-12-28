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

const oversizedTextureChildEnv = "OCX_TEST_OVERSIZED_TEXTURE_CHILD"

// oversizedTextureScene is a valid textured quad whose single texture is w x h.
func oversizedTextureScene(w, h uint32) validateScene {
	s := quadScene()
	s.mats[0].BaseTex = 0
	s.textures = []validateTex{{w: w, h: h, data: make([]byte, int(w)*int(h)*4)}}
	return s
}

// TestSceneRejectsTexturesAboveMetalLimit checks that a .cxrscene texture wider
// or taller than Metal's 16384 limit fails LoadScene with rc=-21 instead of
// aborting the process in newTextureWithDescriptor. The load runs in a child
// process because the unfixed loader dies with SIGABRT.
func TestSceneRejectsTexturesAboveMetalLimit(t *testing.T) {
	if which := os.Getenv(oversizedTextureChildEnv); which != "" {
		sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
		if err != nil {
			fmt.Println("CHILD_SKIP no hardware encoder:", err)
			return
		}
		defer func() { _ = sess.Close() }()
		var s validateScene
		switch which {
		case "wide":
			s = oversizedTextureScene(16385, 1)
		case "tall":
			s = oversizedTextureScene(1, 16385)
		default:
			fmt.Println("CHILD_BAD case", which)
			os.Exit(5)
		}
		err = sess.LoadScene(writeValidateScene(t, s))
		if err == nil {
			fmt.Println("CHILD_ACCEPTED")
			os.Exit(3)
		}
		fmt.Println("CHILD_REJECTED", err)
		if !strings.Contains(err.Error(), "rc=-21") {
			os.Exit(4)
		}
		return
	}

	for _, which := range []string{"wide", "tall"} {
		t.Run(which, func(t *testing.T) {
			cmd := exec.Command(os.Args[0], "-test.run=^TestSceneRejectsTexturesAboveMetalLimit$", "-test.count=1")
			cmd.Env = append(os.Environ(), oversizedTextureChildEnv+"="+which)
			out, err := cmd.CombinedOutput()
			text := string(out)
			if strings.Contains(text, "CHILD_SKIP") {
				t.Skipf("no hardware encoder:\n%s", text)
			}
			if err != nil {
				if ee, ok := err.(*exec.ExitError); ok {
					if ws, ok := ee.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
						t.Fatalf("loading a %s 16385 texture killed the process with signal %v:\n%s", which, ws.Signal(), text)
					}
				}
				t.Fatalf("child load of %s 16385 texture failed: %v\n%s", which, err, text)
			}
			if !strings.Contains(text, "CHILD_REJECTED") || !strings.Contains(text, "rc=-21") {
				t.Fatalf("child did not reject the %s 16385 texture with rc=-21:\n%s", which, text)
			}
		})
	}

	// The largest texture Metal accepts still loads and renders.
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()
	if err := sess.LoadScene(writeValidateScene(t, oversizedTextureScene(16384, 1))); err != nil {
		t.Fatalf("16384x1 texture rejected: %v", err)
	}
	renderLuma(t, sess, pitchLevel, 0)
	if tris := sceneStats(t, sess).MeanTrisPerPair(); tris != 4 {
		t.Fatalf("16384x1 textured quad submitted %v tris/pair, want 4", tris)
	}
}
