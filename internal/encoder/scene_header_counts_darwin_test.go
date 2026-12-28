//go:build darwin

package encoder

import (
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

const headerCountsChildEnv = "OCX_TEST_HEADER_COUNTS_CHILD"

// headerCountOffsets are the byte offsets of the .cxrscene header counts.
var headerCountOffsets = map[string]int{
	"vertices": 8, "indices": 12, "draws": 16, "materials": 20, "textures": 24,
}

// sceneBytesWithCount is a valid scene file with one header count overwritten.
func sceneBytesWithCount(t *testing.T, field string, count uint32) []byte {
	t.Helper()
	b, err := os.ReadFile(writeValidateScene(t, quadScene()))
	if err != nil {
		t.Fatal(err)
	}
	binary.LittleEndian.PutUint32(b[headerCountOffsets[field]:], count)
	return b
}

// TestSceneRejectsHeaderCountsPastFile checks that header counts needing more
// bytes than the file has fail LoadScene with rc=-21. Each case runs in a child
// process, because the unfixed loader passed the texture count to
// arrayWithCapacity:, which traps (SIGTRAP) from 2^29 up.
func TestSceneRejectsHeaderCountsPastFile(t *testing.T) {
	if field := os.Getenv(headerCountsChildEnv); field != "" {
		sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
		if err != nil {
			fmt.Println("CHILD_SKIP no hardware encoder:", err)
			return
		}
		defer func() { _ = sess.Close() }()
		name, pipe := strings.CutSuffix(field, "-pipe")
		data := sceneBytesWithCount(t, name, 0xffffffff)
		path := filepath.Join(t.TempDir(), "counts.cxrscene")
		if pipe {
			if err := syscall.Mkfifo(path, 0o600); err != nil {
				t.Fatal(err)
			}
			go func() { _ = os.WriteFile(path, data, 0o600) }()
		} else if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := sess.LoadScene(path); err != nil {
			fmt.Println("CHILD_REJECTED", err)
			return
		}
		fmt.Println("CHILD_ACCEPTED")
		return
	}

	for field, want := range map[string]string{
		"vertices": "rc=-21", "indices": "rc=-21", "draws": "rc=-21", "materials": "rc=-21", "textures": "rc=-21",
		// A pipe has no size to check up front, so the first missing texture header fails.
		"textures-pipe": "rc=-9",
	} {
		t.Run(field, func(t *testing.T) {
			cmd := exec.Command(os.Args[0], "-test.run=^TestSceneRejectsHeaderCountsPastFile$", "-test.count=1")
			cmd.Env = append(os.Environ(), headerCountsChildEnv+"="+field, "MTL_DEBUG_LAYER=1")
			out, err := cmd.CombinedOutput()
			text := string(out)
			if strings.Contains(text, "CHILD_SKIP") {
				t.Skipf("no hardware encoder:\n%s", text)
			}
			if err != nil {
				t.Fatalf("loading a scene with 2^32-1 %s killed the child: %v\n%s", field, err, text)
			}
			if !strings.Contains(text, "CHILD_REJECTED") || !strings.Contains(text, want) {
				t.Fatalf("child did not reject 2^32-1 %s with %s:\n%s", field, want, text)
			}
		})
	}
}

// TestSceneHeaderSizeBoundary checks the size rule at its edge: a file that ends
// exactly at a 1x1 texture's last byte loads, and one byte less does not.
func TestSceneHeaderSizeBoundary(t *testing.T) {
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()
	s := quadScene()
	s.mats[0].BaseTex = 0
	s.textures = []validateTex{{w: 1, h: 1, data: make([]byte, 4)}}
	path := writeValidateScene(t, s)
	if err = sess.LoadScene(path); err != nil {
		t.Fatalf("exact-size scene rejected: %v", err)
	}
	renderLuma(t, sess, pitchLevel, 0)
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Truncate(path, st.Size()-1); err != nil {
		t.Fatal(err)
	}
	if err = sess.LoadScene(path); err == nil || !strings.Contains(err.Error(), "rc=-21") {
		t.Fatalf("LoadScene of a file one byte short = %v, want rc=-21", err)
	}
}
