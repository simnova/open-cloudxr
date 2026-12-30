//go:build darwin

package encoder

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// shiftSceneVertices copies a one-draw scene with unused vertices in front of the
// mesh. The picture stays the same, but every index is now past what 16 bits can
// hold, so it only draws correctly relative to its lowest vertex. With wide set, the
// first index uses a copy of its vertex at 0, so the draw spans too many vertices
// for 16-bit indices altogether.
func shiftSceneVertices(t *testing.T, path string, wide bool) string {
	t.Helper()
	const headerBytes, vertexBytes, filler = 32, 48, 70000
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	numVerts := binary.LittleEndian.Uint32(data[8:])
	numIndices := int(binary.LittleEndian.Uint32(data[12:]))
	mesh := data[headerBytes : headerBytes+int(numVerts)*vertexBytes]
	unused := make([]byte, filler*vertexBytes)
	rest := append([]byte(nil), data[headerBytes+len(mesh):]...)
	first := int(binary.LittleEndian.Uint32(rest))
	for i := range numIndices {
		binary.LittleEndian.PutUint32(rest[i*4:], binary.LittleEndian.Uint32(rest[i*4:])+filler)
	}
	if wide {
		copy(unused, mesh[first*vertexBytes:][:vertexBytes])
		binary.LittleEndian.PutUint32(rest, 0)
	}
	out := append([]byte(nil), data[:headerBytes]...)
	binary.LittleEndian.PutUint32(out[8:], numVerts+filler)
	shifted := filepath.Join(t.TempDir(), "shifted.cxrscene")
	if err := os.WriteFile(shifted, slices.Concat(out, unused, mesh, rest), 0o600); err != nil {
		t.Fatal(err)
	}
	return shifted
}

// Draws that fit use 16-bit indices from their lowest vertex, and wider draws keep
// 32-bit indices. All must draw the same mesh.
func TestSceneIndexWidthsDrawTheSameMesh(t *testing.T) {
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()
	mesh := writeGrabCullScene(t, 1.6)
	render := func(path string) []byte {
		if err := sess.LoadScene(path); err != nil {
			t.Fatal(err)
		}
		return renderLuma(t, sess, pitchLevel, 0).eye[0]
	}
	want := render(mesh)
	if away := render(writeGrabCullScene(t, 500)); psnr(want, away) > 60 {
		t.Fatal("the mesh is not visible, so this test cannot see a wrong index")
	}
	if got := psnr(want, render(shiftSceneVertices(t, mesh, false))); got < 60 {
		t.Errorf("16-bit indices past the first 65536 vertices drew something else: PSNR %.1f dB", got)
	}
	if got := psnr(want, render(shiftSceneVertices(t, mesh, true))); got < 60 {
		t.Errorf("a draw too wide for 16-bit indices drew something else: PSNR %.1f dB", got)
	}
}
