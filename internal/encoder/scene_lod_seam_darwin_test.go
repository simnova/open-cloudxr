//go:build darwin

package encoder

import (
	"math"
	"testing"
)

const lodSeamGrid = 32

func appendLODVertex(verts []float32, x, y, z float32) []float32 {
	return append(verts, x, y, z, 0, 0, 1, x, y, 1, 0, 0, 1)
}

func TestSceneLODKeepsSharedDrawBoundaries(t *testing.T) {
	const n = lodSeamGrid
	var verts []float32
	var idx []uint32
	var draws []lodDrawSpec
	addGrid := func(x0, x1 float32) {
		base := uint32(len(verts) / 12)
		for j := 0; j <= n; j++ {
			for i := 0; i <= n; i++ {
				x := x0 + (x1-x0)*float32(i)/n
				y := float32(j) / n
				verts = appendLODVertex(verts, x, y, 0)
			}
		}
		first := uint32(len(idx))
		for j := 0; j < n; j++ {
			for i := 0; i < n; i++ {
				a := base + uint32(j*(n+1)+i)
				b := a + 1
				c := a + uint32(n+1)
				d := c + 1
				idx = append(idx, a, b, c, b, d, c)
			}
		}
		draws = append(draws, lodDrawSpec{
			firstIndex: first,
			indexCount: uint32(len(idx)) - first,
			aabbMin:    [3]float32{x0, 0, 0},
			aabbMax:    [3]float32{x1, 1, 0},
		})
	}
	addGrid(-1, 0)
	addGrid(0, 1)

	out, rc := buildSceneLODs(verts, idx, draws)
	if rc != 0 || out == nil {
		t.Fatalf("buildSceneLODs rc=%d", rc)
	}
	numVerts := uint32(len(verts) / 12)
	numIndices := uint32(len(idx))
	levels := 0
	for d, lvls := range out.levels {
		if len(lvls) == 0 {
			t.Errorf("draw %d produced no LOD levels", d)
			continue
		}
		for l, lv := range lvls {
			levels++
			used := map[[3]int32]bool{}
			for i := uint32(0); i < lv.indexCount; i++ {
				vi := out.indices[lv.firstIndex-numIndices+i]
				var p [3]float32
				if vi >= numVerts {
					off := int(vi-numVerts) * 12
					p = [3]float32{out.verts[off], out.verts[off+1], out.verts[off+2]}
				} else {
					off := int(vi) * 12
					p = [3]float32{verts[off], verts[off+1], verts[off+2]}
				}
				used[[3]int32{
					int32(math.Round(float64(p[0]) * 1e5)),
					int32(math.Round(float64(p[1]) * 1e5)),
					int32(math.Round(float64(p[2]) * 1e5)),
				}] = true
			}
			missing := 0
			for j := 0; j <= n; j++ {
				y := float32(j) / n
				key := [3]int32{0, int32(math.Round(float64(y) * 1e5)), 0}
				if !used[key] {
					missing++
				}
			}
			if missing > 0 {
				t.Errorf("draw %d level %d (error %.5f m, %d indices): %d of %d shared-edge vertices moved or disappeared", d, l, lv.errorM, lv.indexCount, missing, n+1)
			}
			if lv.indexCount >= draws[d].indexCount {
				t.Errorf("draw %d level %d did not reduce indices: %d >= %d", d, l, lv.indexCount, draws[d].indexCount)
			}
		}
	}
	if levels == 0 {
		t.Fatal("no LOD levels built")
	}
}
