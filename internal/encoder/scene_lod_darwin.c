// scene_lod_darwin.c - vertex-clustering LODs for dense .cxrscene draws.
//
// Every vertex moves to the mean position of its grid cell, so nothing moves
// farther than the cell diagonal. That bound lets the renderer pick a level by
// projected pixel error. All vertices in a cell share one position, so UV and
// normal seams inside a draw cannot open cracks. Open mesh boundaries, including
// edges shared with another draw, stay at their original positions and are not
// collapsed, so separately clustered draws cannot open a gap along a shared edge.
#include "scene_lod.h"
#include <dispatch/dispatch.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define LOD_MIN_TRIS   512u    // smaller meshes are not worth a level
#define LOD_KEEP_TRIS  64u     // stop before a mesh collapses to nothing
#define LOD_FIRST_CELL 0.0005f // meters; doubles per step
#define LOD_STEPS      8
#define LOD_MAX_INDICES (1u << 28) // per draw; keeps all 32-bit size math below from wrapping
#define NO_SLOT        UINT32_MAX

typedef struct {
    float    *verts;
    uint32_t *indices; // local to this draw's own verts
    uint32_t  numVerts, numIndices;
    uint32_t  capVerts, capIndices;
    int       failed;
} draw_out_t;

typedef struct {
    uint64_t *keys;
    uint32_t *vals;
    uint32_t  mask;
} hash_t;

static uint32_t hash_get_or_add(hash_t *h, uint64_t key, uint32_t next) {
    uint64_t x = key * 0x9E3779B97F4A7C15ull;
    uint32_t i = (uint32_t)(x >> 32) & h->mask;
    while (h->vals[i] != NO_SLOT) {
        if (h->keys[i] == key) return h->vals[i];
        i = (i + 1) & h->mask;
    }
    h->keys[i] = key;
    h->vals[i] = next;
    return next;
}

static int reserve(void **p, uint32_t *cap, uint32_t need, size_t elem) {
    if (need <= *cap) return 1;
    uint32_t c = *cap ? *cap : 4096;
    while (c < need) c = (c > UINT32_MAX / 2) ? need : c * 2;
    void *n = realloc(*p, (size_t)c * elem);
    if (!n) return 0;
    *p = n;
    *cap = c;
    return 1;
}

// Separates vertices in one cell whose attributes must not be merged: normals
// facing different ways, distant UVs, and opposite tangent handedness.
static uint64_t attribute_key(const float *v) {
    const float ax = fabsf(v[3]), ay = fabsf(v[4]), az = fabsf(v[5]);
    uint64_t axis = (ax >= ay && ax >= az) ? 0 : (ay >= az ? 1 : 2);
    uint64_t key = axis | (uint64_t)(v[3] < 0) << 2 | (uint64_t)(v[4] < 0) << 3 |
                   (uint64_t)(v[5] < 0) << 4 | (uint64_t)(v[11] < 0) << 5;
    key |= (uint64_t)((int64_t)floorf(v[6] * 64.0f) & 0x1FFF) << 6;
    key |= (uint64_t)((int64_t)floorf(v[7] * 64.0f) & 0x1FFF) << 19;
    return key; // 32 bits
}


// Marks vertices on edges used by only one triangle of this draw, and vertices
// on non-manifold edges (used by more than two). Those vertices are the open
// boundary, which is where a neighboring draw can share an edge.
static int mark_boundary_vertices(const uint32_t *idx, uint32_t indexCount, uint32_t lo,
                                 uint32_t n, uint8_t *boundary) {
    uint32_t cap = 16;
    while (cap < indexCount * 2u) {
        if (cap > UINT32_MAX / 2u) { cap = indexCount * 2u; break; }
        cap *= 2u;
    }
    uint64_t *keys = calloc(cap, sizeof(uint64_t));
    uint32_t *counts = calloc(cap, sizeof(uint32_t));
    if (!keys || !counts) {
        free(keys);
        free(counts);
        return 0;
    }
    uint32_t mask = cap - 1u;
    memset(boundary, 0, n);
    for (uint32_t i = 0; i < indexCount; i += 3) {
        uint32_t tri[3] = { idx[i] - lo, idx[i + 1] - lo, idx[i + 2] - lo };
        for (int e = 0; e < 3; e++) {
            uint32_t a = tri[e], b = tri[(e + 1) % 3];
            if (a == b) continue;
            uint32_t mn = a < b ? a : b, mx = a < b ? b : a;
            uint64_t key = ((uint64_t)mn << 32) | mx;
            uint64_t x = key * 0x9E3779B97F4A7C15ull;
            uint32_t slot = (uint32_t)(x >> 32) & mask;
            while (counts[slot] != 0 && keys[slot] != key) slot = (slot + 1u) & mask;
            if (counts[slot] == 0) keys[slot] = key;
            if (counts[slot] < UINT32_MAX) counts[slot]++;
        }
    }
    for (uint32_t slot = 0; slot < cap; slot++) {
        if (counts[slot] == 0 || counts[slot] == 2) continue;
        uint32_t a = (uint32_t)(keys[slot] >> 32);
        uint32_t b = (uint32_t)keys[slot];
        if (a < n) boundary[a] = 1;
        if (b < n) boundary[b] = 1;
    }
    free(keys);
    free(counts);
    return 1;
}

static void build_draw(const float *verts, uint32_t numVerts,
                       const uint32_t *indices, uint32_t numIndices,
                       const cxr_draw_t *dr, draw_out_t *out, cxr_draw_lods_t *lods) {
    if (dr->indexCount / 3 < LOD_MIN_TRIS || dr->indexCount % 3 != 0 ||
        dr->indexCount > LOD_MAX_INDICES ||
        (uint64_t)dr->firstIndex + dr->indexCount > numIndices) return;
    const uint32_t *idx = indices + dr->firstIndex;
    uint32_t lo = UINT32_MAX, hi = 0;
    for (uint32_t i = 0; i < dr->indexCount; i++) {
        if (idx[i] < lo) lo = idx[i];
        if (idx[i] > hi) hi = idx[i];
    }
    if (hi >= numVerts || hi - lo >= dr->indexCount) return;
    const uint32_t n = hi - lo + 1;
    const float *base = verts + (size_t)lo * CXR_VERTEX_FLOATS;
    // The error bound and the distance test both rely on the box, so a draw
    // whose vertices leave it (or are not finite) keeps full detail.
    for (uint32_t v = 0; v < n; v++) {
        const float *p = base + (size_t)v * CXR_VERTEX_FLOATS;
        for (int k = 0; k < 3; k++) {
            if (!(p[k] >= dr->aabbMin[k] - 1e-4f && p[k] <= dr->aabbMax[k] + 1e-4f)) return;
        }
        if (!(fabsf(p[6]) < 1e6f && fabsf(p[7]) < 1e6f)) return;
    }

    uint32_t cap = 16;
    while (cap < n * 2) cap *= 2;
    hash_t h = { malloc((size_t)cap * sizeof(uint64_t)), malloc((size_t)cap * sizeof(uint32_t)), cap - 1 };
    uint32_t *cellOf = malloc((size_t)n * sizeof(uint32_t));  // vertex -> cell
    uint32_t *groupOf = malloc((size_t)n * sizeof(uint32_t)); // vertex -> output vertex
    uint32_t *groupCell = malloc((size_t)n * sizeof(uint32_t));
    uint32_t *groupSrc = malloc((size_t)n * sizeof(uint32_t));
    uint8_t  *boundary = malloc((size_t)n);
    uint8_t  *groupBoundary = malloc((size_t)n);
    double   *cellSum = malloc((size_t)n * 4 * sizeof(double));
    if (!h.keys || !h.vals || !cellOf || !groupOf || !groupCell || !groupSrc || !boundary || !groupBoundary || !cellSum ||
        !mark_boundary_vertices(idx, dr->indexCount, lo, n, boundary)) {
        out->failed = 1;
        goto done;
    }

    float diag = 0;
    for (int k = 0; k < 3; k++) diag += (dr->aabbMax[k] - dr->aabbMin[k]) * (dr->aabbMax[k] - dr->aabbMin[k]);
    diag = sqrtf(diag);
    uint32_t prevTris = dr->indexCount / 3;
    for (int step = 0; step < LOD_STEPS; step++) {
        const float cell = LOD_FIRST_CELL * (float)(1u << step);
        if (!(cell < diag * 0.25f)) break;
        // 1. Assign vertices to cells.
        const float inv = 1.0f / cell;
        if (diag * inv >= 2097151.0f) continue; // cell index must fit 21 bits
        memset(h.vals, 0xFF, (size_t)cap * sizeof(uint32_t));
        uint32_t numCells = 0;
        for (uint32_t v = 0; v < n; v++) {
            const float *p = base + (size_t)v * CXR_VERTEX_FLOATS;
            uint64_t key = 0;
            for (int k = 0; k < 3; k++) {
                float c = floorf((p[k] - dr->aabbMin[k]) * inv);
                key = key << 21 | (uint64_t)fminf(fmaxf(c, 0.0f), 2097151.0f);
            }
            uint32_t c = hash_get_or_add(&h, key, numCells);
            if (c == numCells) memset(cellSum + (size_t)numCells++ * 4, 0, 4 * sizeof(double));
            cellOf[v] = c;
            double *s = cellSum + (size_t)c * 4;
            s[0] += p[0]; s[1] += p[1]; s[2] += p[2]; s[3] += 1.0;
        }

        // 2. Keep the level only if it removes enough triangles.
        uint32_t tris = 0;
        for (uint32_t i = 0; i < dr->indexCount; i += 3) {
            uint32_t a = idx[i] - lo, b = idx[i + 1] - lo, c = idx[i + 2] - lo;
            uint32_t ra = boundary[a] ? numCells + a : cellOf[a];
            uint32_t rb = boundary[b] ? numCells + b : cellOf[b];
            uint32_t rc = boundary[c] ? numCells + c : cellOf[c];
            tris += (ra != rb && rb != rc && ra != rc);
        }
        if (tris < LOD_KEEP_TRIS) break;
        if (tris > prevTris / 10 * 6) continue;

        // 3. Emit merged vertices.
        memset(h.vals, 0xFF, (size_t)cap * sizeof(uint32_t));
        uint32_t numGroups = 0;
        const uint32_t vbase = out->numVerts;
        for (uint32_t v = 0; v < n; v++) {
            const float *p = base + (size_t)v * CXR_VERTEX_FLOATS;
            uint64_t gkey = boundary[v] ? (1ull << 63) | v : ((uint64_t)cellOf[v] << 32 | attribute_key(p));
            uint32_t g = hash_get_or_add(&h, gkey, numGroups);
            if (g == numGroups) {
                if (!reserve((void **)&out->verts, &out->capVerts, vbase + g + 1, CXR_VERTEX_FLOATS * sizeof(float))) {
                    out->failed = 1;
                    goto done;
                }
                numGroups++;
                groupCell[g] = cellOf[v];
                groupSrc[g] = v;
                groupBoundary[g] = boundary[v];
                memcpy(out->verts + (size_t)(vbase + g) * CXR_VERTEX_FLOATS, p, CXR_VERTEX_FLOATS * sizeof(float));
            } else {
                float *o = out->verts + (size_t)(vbase + g) * CXR_VERTEX_FLOATS;
                o[3] += p[3]; o[4] += p[4]; o[5] += p[5];
            }
            groupOf[v] = g;
        }
        for (uint32_t g = 0; g < numGroups; g++) {
            float *o = out->verts + (size_t)(vbase + g) * CXR_VERTEX_FLOATS;
            const double *s = cellSum + (size_t)groupCell[g] * 4;
            float len = sqrtf(o[3] * o[3] + o[4] * o[4] + o[5] * o[5]);
            for (int k = 0; k < 3; k++) {
                o[k] = groupBoundary[g] ? base[(size_t)groupSrc[g] * CXR_VERTEX_FLOATS + k] : (float)(s[k] / s[3]);
                if (len > 1e-6f) o[3 + k] /= len;
            }
        }

        // 4. Emit triangles, dropping collapsed ones.
        if (!reserve((void **)&out->indices, &out->capIndices, out->numIndices + tris * 3, sizeof(uint32_t))) {
            out->failed = 1;
            goto done;
        }
        cxr_lod_t *lod = &lods->level[lods->count++];
        lod->firstIndex = out->numIndices;
        lod->indexCount = tris * 3;
        lod->errorM = cell * sqrtf(3.0f);
        for (uint32_t i = 0; i < dr->indexCount; i += 3) {
            uint32_t a = idx[i] - lo, b = idx[i + 1] - lo, c = idx[i + 2] - lo;
            uint32_t ra = boundary[a] ? numCells + a : cellOf[a];
            uint32_t rb = boundary[b] ? numCells + b : cellOf[b];
            uint32_t rc = boundary[c] ? numCells + c : cellOf[c];
            if (ra == rb || rb == rc || ra == rc) continue;
            out->indices[out->numIndices++] = vbase + groupOf[a];
            out->indices[out->numIndices++] = vbase + groupOf[b];
            out->indices[out->numIndices++] = vbase + groupOf[c];
        }
        out->numVerts += numGroups;
        prevTris = tris;
    }
done:
    free(h.keys); free(h.vals);
    free(cellOf); free(groupOf); free(groupCell); free(groupSrc); free(boundary); free(groupBoundary); free(cellSum);
}

int cxr_lods_build(const float *verts, uint32_t numVerts,
                   const uint32_t *indices, uint32_t numIndices,
                   const cxr_draw_t *draws, uint32_t numDraws, cxr_lod_set_t *out) {
    memset(out, 0, sizeof(*out));
    if (numDraws == 0) return 0;
    draw_out_t *parts = calloc(numDraws, sizeof(*parts));
    out->draws = calloc(numDraws, sizeof(*out->draws));
    if (!parts || !out->draws) {
        free(parts);
        cxr_lods_free(out);
        return -1;
    }
    cxr_draw_lods_t *lods = out->draws;
    dispatch_apply(numDraws, DISPATCH_APPLY_AUTO, ^(size_t d) {
        build_draw(verts, numVerts, indices, numIndices, &draws[d], &parts[d], &lods[d]);
    });

    uint64_t nv = 0, ni = 0;
    int ok = 1;
    for (uint32_t d = 0; d < numDraws; d++) {
        nv += parts[d].numVerts;
        ni += parts[d].numIndices;
        ok = ok && !parts[d].failed;
    }
    ok = ok && nv + numVerts < UINT32_MAX && ni + numIndices < UINT32_MAX;
    if (ok && ni > 0) {
        out->verts = malloc((size_t)nv * CXR_VERTEX_FLOATS * sizeof(float));
        out->indices = malloc((size_t)ni * sizeof(uint32_t));
        ok = out->verts && out->indices;
    }
    for (uint32_t d = 0; ok && d < numDraws; d++) {
        const draw_out_t *p = &parts[d];
        if (p->numIndices == 0) continue;
        memcpy(out->verts + (size_t)out->numVerts * CXR_VERTEX_FLOATS, p->verts,
               (size_t)p->numVerts * CXR_VERTEX_FLOATS * sizeof(float));
        for (uint32_t i = 0; i < p->numIndices; i++) {
            out->indices[out->numIndices + i] = numVerts + out->numVerts + p->indices[i];
        }
        for (uint32_t l = 0; l < lods[d].count; l++) {
            lods[d].level[l].firstIndex += numIndices + out->numIndices;
        }
        out->numVerts += p->numVerts;
        out->numIndices += p->numIndices;
    }
    for (uint32_t d = 0; d < numDraws; d++) {
        free(parts[d].verts);
        free(parts[d].indices);
    }
    free(parts);
    if (!ok) {
        cxr_lods_free(out);
        return -1;
    }
    return 0;
}

void cxr_lods_free(cxr_lod_set_t *set) {
    free(set->verts);
    free(set->indices);
    free(set->draws);
    memset(set, 0, sizeof(*set));
}
