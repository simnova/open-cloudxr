//go:build darwin

package encoder

/*
#include "scene_lod.h"
#include <stdlib.h>
*/
import "C"

import "unsafe"

type lodLevelInfo struct {
	firstIndex uint32
	indexCount uint32
	errorM     float32
}

type lodBuildResult struct {
	numVerts   uint32
	numIndices uint32
	verts      []float32
	indices    []uint32
	levels     [][]lodLevelInfo
}

type lodDrawSpec struct {
	firstIndex uint32
	indexCount uint32
	aabbMin    [3]float32
	aabbMax    [3]float32
}

// buildSceneLODs runs the load-time clustering used by --lod-error-px.
// It exists so tests can inspect simplified vertices without cgo in _test.go.
func buildSceneLODs(verts []float32, indices []uint32, draws []lodDrawSpec) (*lodBuildResult, int) {
	cds := make([]C.cxr_draw_t, len(draws))
	for i, d := range draws {
		cds[i].firstIndex = C.uint32_t(d.firstIndex)
		cds[i].indexCount = C.uint32_t(d.indexCount)
		for k := 0; k < 3; k++ {
			cds[i].aabbMin[k] = C.float(d.aabbMin[k])
			cds[i].aabbMax[k] = C.float(d.aabbMax[k])
		}
	}
	var out C.cxr_lod_set_t
	var vp *C.float
	var ip *C.uint32_t
	var dp *C.cxr_draw_t
	if len(verts) > 0 {
		vp = (*C.float)(unsafe.Pointer(&verts[0]))
	}
	if len(indices) > 0 {
		ip = (*C.uint32_t)(unsafe.Pointer(&indices[0]))
	}
	if len(cds) > 0 {
		dp = &cds[0]
	}
	rc := C.cxr_lods_build(vp, C.uint32_t(len(verts)/12), ip, C.uint32_t(len(indices)), dp, C.uint32_t(len(cds)), &out)
	if rc != 0 {
		return nil, int(rc)
	}
	defer C.cxr_lods_free(&out)
	res := &lodBuildResult{numVerts: uint32(out.numVerts), numIndices: uint32(out.numIndices)}
	if out.numVerts > 0 {
		src := unsafe.Slice((*float32)(unsafe.Pointer(out.verts)), int(out.numVerts)*12)
		res.verts = append([]float32(nil), src...)
	}
	if out.numIndices > 0 {
		src := unsafe.Slice((*uint32)(unsafe.Pointer(out.indices)), int(out.numIndices))
		res.indices = append([]uint32(nil), src...)
	}
	if out.draws != nil {
		cd := unsafe.Slice(out.draws, len(draws))
		for _, d := range cd {
			var levels []lodLevelInfo
			for l := 0; l < int(d.count); l++ {
				lv := d.level[l]
				levels = append(levels, lodLevelInfo{uint32(lv.firstIndex), uint32(lv.indexCount), float32(lv.errorM)})
			}
			res.levels = append(res.levels, levels)
		}
	}
	return res, 0
}
