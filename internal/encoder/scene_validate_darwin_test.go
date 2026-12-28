//go:build darwin

package encoder

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type validateDraw struct {
	First, Count uint32
	Mat          int32
	Flags        uint32
	Min, Max     [3]float32
}

type validateMat struct {
	Base                       [4]float32
	Metal, Rough, Cut, Emit    float32
	BaseTex, NormTex, MRTex, F int32
}

type validateTex struct {
	w, h, srgb uint32
	data       []byte
	dataBytes  uint32 // 0 means len(data)
}

type validateScene struct {
	numVerts uint32
	indices  []uint32
	draws    []validateDraw
	mats     []validateMat
	textures []validateTex
}

func writeValidateScene(t *testing.T, sc validateScene) string {
	t.Helper()
	verts := make([][12]float32, sc.numVerts)
	for i := range verts {
		x := float32(i%2) * 0.2
		y := 1.6 + float32(i/2)*0.2
		verts[i] = [12]float32{x, y, -4, 0, 0, 1, x, y, 1, 0, 0, 1}
	}
	path := filepath.Join(t.TempDir(), "validate.cxrscene")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	parts := []any{
		[4]byte{'C', 'X', 'R', 'S'},
		[7]uint32{1, sc.numVerts, uint32(len(sc.indices)), uint32(len(sc.draws)), uint32(len(sc.mats)), uint32(len(sc.textures)), 0},
		verts, sc.indices, sc.draws, sc.mats,
	}
	for _, p := range parts {
		if err := binary.Write(f, binary.LittleEndian, p); err != nil {
			t.Fatal(err)
		}
	}
	for _, tx := range sc.textures {
		db := tx.dataBytes
		if db == 0 {
			db = uint32(len(tx.data))
		}
		if err := binary.Write(f, binary.LittleEndian, [4]uint32{tx.w, tx.h, tx.srgb, db}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.Write(tx.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return path
}

func quadScene() validateScene {
	return validateScene{
		numVerts: 4,
		indices:  []uint32{0, 1, 2, 0, 2, 3},
		draws: []validateDraw{{0, 6, 0, 0,
			[3]float32{0, 1.6, -4}, [3]float32{0.2, 1.8, -4}}},
		mats: []validateMat{{Base: [4]float32{0.8, 0.8, 0.8, 1}, Rough: 0.7, BaseTex: -1, NormTex: -1, MRTex: -1}},
	}
}

func TestSceneRejectsMalformedReferences(t *testing.T) {
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()

	cases := map[string]func() validateScene{
		"material index past table": func() validateScene {
			s := quadScene()
			s.draws[0].Mat = 7
			return s
		},
		"negative material index": func() validateScene {
			s := quadScene()
			s.draws[0].Mat = -1
			return s
		},
		"base color texture past table": func() validateScene {
			s := quadScene()
			s.mats[0].BaseTex = 3
			return s
		},
		"normal texture past table": func() validateScene {
			s := quadScene()
			s.mats[0].NormTex = 0
			return s
		},
		"texture index below -1": func() validateScene {
			s := quadScene()
			s.mats[0].MRTex = -2
			return s
		},
		"draw range past index buffer": func() validateScene {
			s := quadScene()
			s.draws[0].Count = 9
			return s
		},
		"vertex index past vertex buffer": func() validateScene {
			s := quadScene()
			s.indices[0] = 4
			return s
		},
		"texture payload shorter than pixels": func() validateScene {
			s := quadScene()
			s.mats[0].BaseTex = 0
			s.textures = []validateTex{{w: 2, h: 2, data: make([]byte, 4), dataBytes: 4}}
			return s
		},
	}
	for name, mk := range cases {
		t.Run(name, func(t *testing.T) {
			err := sess.LoadScene(writeValidateScene(t, mk()))
			if err == nil {
				t.Fatalf("LoadScene accepted a scene with %s", name)
			}
			if !strings.Contains(err.Error(), "rc=-21") {
				t.Fatalf("LoadScene error = %v, want validation failure rc=-21", err)
			}
		})
	}

	// A valid scene, including one that references a real texture, still loads and renders.
	good := quadScene()
	good.mats[0].BaseTex = 0
	good.textures = []validateTex{{w: 2, h: 2, data: make([]byte, 16)}}
	if err := sess.LoadScene(writeValidateScene(t, good)); err != nil {
		t.Fatalf("valid scene rejected: %v", err)
	}
	renderLuma(t, sess, pitchLevel, 0)
	if tris := sceneStats(t, sess).MeanTrisPerPair(); tris != 4 {
		t.Fatalf("valid scene submitted %v tris/pair, want 4", tris)
	}
}

func TestSceneRealAssetsPassValidation(t *testing.T) {
	if _, err := os.Stat(sceneTestAsset); err != nil {
		t.Skipf("scene asset unavailable: %v", err)
	}
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()
	for _, p := range []string{sceneTestAsset, "/Users/patrick/.gemini/antigravity/scratch/opencloudxr-assets/sponza_chess.cxrscene"} {
		if _, err := os.Stat(p); err != nil {
			continue
		}
		if err := sess.LoadScene(p); err != nil {
			t.Errorf("LoadScene(%s): %v", filepath.Base(p), err)
		}
	}
}
