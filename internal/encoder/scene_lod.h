// scene_lod.h - load-time geometry LODs for dense .cxrscene draws.
#ifndef OPENCLOUDXR_SCENE_LOD_H
#define OPENCLOUDXR_SCENE_LOD_H
#include <stdint.h>

#define CXR_LOD_MAX_LEVELS 8
#define CXR_VERTEX_FLOATS  12 // pos3 norm3 uv2 tangent4

typedef struct {
    uint32_t firstIndex;
    uint32_t indexCount;
    int32_t  materialIndex;
    uint32_t flags;
    float    aabbMin[3];
    float    aabbMax[3];
} cxr_draw_t;

typedef struct {
    uint32_t firstIndex; // into the scene's indices followed by cxr_lod_set_t.indices
    uint32_t indexCount;
    float    errorM;     // upper bound on how far any vertex moved, in meters
} cxr_lod_t;

typedef struct {
    uint32_t  count; // simplified levels, finest first; 0 = always full detail
    cxr_lod_t level[CXR_LOD_MAX_LEVELS];
} cxr_draw_lods_t;

// Vertices and indices to append to the scene's own buffers.
typedef struct {
    float           *verts;
    uint32_t         numVerts;
    uint32_t        *indices;
    uint32_t         numIndices;
    cxr_draw_lods_t *draws; // one per input draw
} cxr_lod_set_t;

// Builds LODs for the first numDraws draws by clustering vertices on ever
// coarser grids. Returns 0 on success (possibly with no levels), -1 on
// allocation failure or if the combined buffers would overflow 32-bit indices.
int  cxr_lods_build(const float *verts, uint32_t numVerts,
                    const uint32_t *indices, uint32_t numIndices,
                    const cxr_draw_t *draws, uint32_t numDraws, cxr_lod_set_t *out);
void cxr_lods_free(cxr_lod_set_t *set);
#endif
