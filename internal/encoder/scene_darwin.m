// scene_darwin.m — Apple Silicon Metal PBR stereo renderer for multi-million
// triangle .cxrscene binary assets (Khronos Sponza + ABeautifulGame).
//
// Renders:
//   1. 2048x2048 directional sun shadow map (PCF 9-tap soft shadows)
//   2. Left & Right supersampled 4x MSAA HDR RGBA16Float stereo eyes with
//      16x anisotropic mipmapped PBR (albedo, normal, metallic-roughness),
//      6 flickering warm colonnade torch lights, Mediterranean sky + IBL,
//      and live 3D IWSDK hands/controllers/aim lasers
//   3. Single-pass analytical Möbius foveated resolve + ACES Filmic tonemap +
//      on-chip tile CAS sharpening + TPDF dithering directly into BT.709 NV12
//      CVPixelBuffers overlapped with VideoToolbox hevc.rtvc encoding.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <CoreVideo/CoreVideo.h>
#import <CoreVideo/CVMetalTextureCache.h>
#import <simd/simd.h>
#import <math.h>
#import <os/lock.h>
#import <stdio.h>
#import <stdlib.h>
#import <string.h>
#import <sys/stat.h>
#import "dualvt.h"
#import "scene_lod.h"

#define SCENE_POOL_N 4
#define SHADOW_DIM   2048

// Timestamp sample slots for one eye.
enum {
    STAGE_VERTEX_START, STAGE_VERTEX_END,
    STAGE_FRAGMENT_START, STAGE_FRAGMENT_END,
    STAGE_RESOLVE_START, STAGE_RESOLVE_END,
    STAGE_SAMPLES
};

typedef struct {
    char     magic[4];
    uint32_t version;
    uint32_t numVertices;
    uint32_t numIndices;
    uint32_t numDraws;
    uint32_t numMaterials;
    uint32_t numTextures;
    uint32_t reserved;
} cxr_header_t;

typedef struct {
    float   baseColor[4];
    float   metallic;
    float   roughness;
    float   alphaCutoff;
    float   emissive;
    int32_t baseColorTex;
    int32_t normalTex;
    int32_t mrTex;
    int32_t flags;
} cxr_mat_t;

typedef struct {
    uint32_t width;
    uint32_t height;
    uint32_t srgb;
    uint32_t dataBytes;
} cxr_tex_hdr_t;

typedef struct {
    simd_float4x4 viewProj;
    simd_float4x4 lightViewProj;
    simd_float4   camPos;
    simd_float4   sunDir;
    simd_float4   torchPos[6];
    simd_float4   teleMeta;
    simd_float4   selPos[2];
    simd_float4   selMisc[2];
} pbr_frame_u_t;

typedef struct {
    simd_float4 baseColor;
    simd_float4 pbrParams;
    simd_int4   texFlags;
} pbr_mat_u_t;

typedef struct {
    simd_float4 c2w[4];
    simd_float4 proj[3];
    simd_float4 sunDir;
} sky_u_t;

typedef struct {
    simd_float4x4 invViewProj;
    simd_float4x4 lightViewProj;
    simd_float4   camPos;
    simd_float4   sunDir;
    simd_float4   params;
    simd_float4   center;
} resolve_u_t;

typedef struct {
    simd_float3 pos;
    simd_float3 nrm;
} hand_vert_t;

typedef struct {
    simd_float4x4 viewProj;
    simd_float4x4 model;
    simd_float4   color;
    simd_float4   sunDir;
} hand_draw_u_t;

struct cloudxr_scene {
    int encW, encH;
    int renderW, renderH; // 4x MSAA HDR render size (the full raster)
    int outputW, outputH; // full raster size sampled by the resolve
    uint32_t numDraws;
    uint32_t numOpaqueDraws;
    uint32_t numMaterials;
    uint32_t numTextures;
    uint32_t numTris;

    cxr_draw_t *draws;
    cxr_mat_t  *mats;

    // Optional geometry LOD: NULL when off, else one entry per opaque draw.
    float            lodErrorPx;
    cxr_draw_lods_t *lods;
    uint8_t         *lodLevel; // current level per opaque draw; 0 = full detail

    id<MTLDevice>        dev;
    id<MTLCommandQueue>  cmdq;
    id<MTLBuffer>        vb;
    id<MTLBuffer>        ib;
    id<MTLBuffer>        ib16;       // full-detail indices relative to the draw's baseVertex
    uint32_t            *baseVertex; // per draw; UINT32_MAX = needs 32-bit indices
    id<MTLBuffer>        handVB;
    uint32_t             handVertCount;

    NSMutableArray<id<MTLTexture>> *textures;
    id<MTLTexture> dummyWhite;
    id<MTLTexture> dummyNormal;

    id<MTLSamplerState>  pbrSmp;
    id<MTLSamplerState>  shadowSmp;

    id<MTLRenderPipelineState>  shadowPSO;
    id<MTLRenderPipelineState>  skyPSO;
    id<MTLRenderPipelineState>  pbrPSO;
    id<MTLRenderPipelineState>  pbrMaskedPSO;
    id<MTLRenderPipelineState>  pbrNoCullPSO;
    id<MTLRenderPipelineState>  handPSO;
    id<MTLComputePipelineState> resolvePSO;

    id<MTLDepthStencilState> depthWriteState;
    id<MTLDepthStencilState> depthSkyState;

    id<MTLTexture> shadowDepth;
    id<MTLTexture> msaaColor[2];
    id<MTLTexture> resolvedHDR[2];
    id<MTLTexture> msaaDepth[2];
    id<MTLTexture> resolvedDepth[2];

    // Optional per-stage timestamps, STAGE_SAMPLES per eye. A pair completes
    // before the next one is encoded, so one set of samples is enough.
    id<MTLCounterSampleBuffer> stageSamples;

    CVMetalTextureCacheRef texCache;
    CVPixelBufferRef       pool[2][SCENE_POOL_N];
    uint32_t               slotIdx;
    int                    shadowBuilt;
    uint32_t               hoverFrame;
    int                    hoverCacheInit;
    simd_float4            cachedSelPos[2];
    simd_float4            cachedSelMisc[2];
    float                  lastHoverTrigger[2];
    float                  lastHoverSqueeze[2];

    os_unfair_lock         statsLock; // guards lastPoolIdx, hasLastFrame, stats
    uint32_t               lastPoolIdx;
    int                    hasLastFrame;
    cloudxr_scene_stats_t  stats;
};

static CVPixelBufferRef scene_make_nv12(int w, int h) {
    NSDictionary *attrs = @{
        (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
        (id)kCVPixelBufferMetalCompatibilityKey: @YES,
    };
    CVPixelBufferRef pb = NULL;
    if (CVPixelBufferCreate(kCFAllocatorDefault, (size_t)w, (size_t)h,
                            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                            (__bridge CFDictionaryRef)attrs, &pb) != kCVReturnSuccess || !pb) {
        return NULL;
    }
    CVBufferSetAttachment(pb, kCVImageBufferColorPrimariesKey,
                          kCVImageBufferColorPrimaries_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(pb, kCVImageBufferTransferFunctionKey,
                          kCVImageBufferTransferFunction_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(pb, kCVImageBufferYCbCrMatrixKey,
                          kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    return pb;
}

static simd_float4x4 mat4_from_gl_proj_to_metal(const float *p) {
    // OpenGL NDC z in [-1, 1] -> Metal NDC z in [0, 1]: row2 = 0.5*(row2 + row3).
    simd_float4x4 m;
    for (int c = 0; c < 4; c++) {
        float x = p[c * 4 + 0];
        float y = p[c * 4 + 1];
        float z = 0.5f * p[c * 4 + 2] + 0.5f * p[c * 4 + 3];
        float w = p[c * 4 + 3];
        m.columns[c] = simd_make_float4(x, y, z, w);
    }
    return m;
}

static simd_float4x4 view_from_c2w(const float *c2w) {
    simd_float3 r0 = simd_make_float3(c2w[0], c2w[1], c2w[2]);
    simd_float3 r1 = simd_make_float3(c2w[4], c2w[5], c2w[6]);
    simd_float3 r2 = simd_make_float3(c2w[8], c2w[9], c2w[10]);
    simd_float3 t  = simd_make_float3(c2w[12], c2w[13], c2w[14]);
    simd_float4x4 v;
    v.columns[0] = simd_make_float4(r0.x, r1.x, r2.x, 0.0f);
    v.columns[1] = simd_make_float4(r0.y, r1.y, r2.y, 0.0f);
    v.columns[2] = simd_make_float4(r0.z, r1.z, r2.z, 0.0f);
    v.columns[3] = simd_make_float4(-simd_dot(r0, t), -simd_dot(r1, t), -simd_dot(r2, t), 1.0f);
    return v;
}

static simd_float4x4 make_light_vp(simd_float3 sunDir) {
    simd_float3 dir = simd_normalize(sunDir);
    simd_float3 target = simd_make_float3(0.0f, 3.0f, -2.5f);
    simd_float3 eye = target + dir * 20.0f;
    simd_float3 zAxis = simd_normalize(eye - target);
    simd_float3 up = (fabsf(zAxis.y) > 0.95f) ? simd_make_float3(1, 0, 0) : simd_make_float3(0, 1, 0);
    simd_float3 xAxis = simd_normalize(simd_cross(up, zAxis));
    simd_float3 yAxis = simd_cross(zAxis, xAxis);

    simd_float4x4 V;
    V.columns[0] = simd_make_float4(xAxis.x, yAxis.x, zAxis.x, 0.0f);
    V.columns[1] = simd_make_float4(xAxis.y, yAxis.y, zAxis.y, 0.0f);
    V.columns[2] = simd_make_float4(xAxis.z, yAxis.z, zAxis.z, 0.0f);
    V.columns[3] = simd_make_float4(-simd_dot(xAxis, eye), -simd_dot(yAxis, eye), -simd_dot(zAxis, eye), 1.0f);

    // Tight orthographic box around the sunlit Sponza courtyard (Metal z in [0,1]).
    float half = 15.0f;
    float nearZ = 1.0f, farZ = 42.0f;
    simd_float4x4 P = matrix_identity_float4x4;
    P.columns[0].x = 1.0f / half;
    P.columns[1].y = 1.0f / half;
    P.columns[2].z = -1.0f / (farZ - nearZ);
    P.columns[3].z = -nearZ / (farZ - nearZ);
    return simd_mul(P, V);
}

static void extract_frustum_planes(simd_float4x4 vp, simd_float4 planes[6]) {
    simd_float4 r0 = simd_make_float4(vp.columns[0].x, vp.columns[1].x, vp.columns[2].x, vp.columns[3].x);
    simd_float4 r1 = simd_make_float4(vp.columns[0].y, vp.columns[1].y, vp.columns[2].y, vp.columns[3].y);
    simd_float4 r2 = simd_make_float4(vp.columns[0].z, vp.columns[1].z, vp.columns[2].z, vp.columns[3].z);
    simd_float4 r3 = simd_make_float4(vp.columns[0].w, vp.columns[1].w, vp.columns[2].w, vp.columns[3].w);
    planes[0] = r3 + r0; // left
    planes[1] = r3 - r0; // right
    planes[2] = r3 + r1; // bottom
    planes[3] = r3 - r1; // top
    planes[4] = r2;      // near (Metal z >= 0)
    planes[5] = r3 - r2; // far
    for (int i = 0; i < 6; i++) {
        float l = simd_length(planes[i].xyz);
        if (l > 1e-6f) planes[i] /= l;
    }
}

static inline int aabb_in_frustum(const float mn[3], const float mx[3], const simd_float4 planes[6]) {
    for (int i = 0; i < 6; i++) {
        simd_float4 pl = planes[i];
        float px = (pl.x >= 0.0f) ? mx[0] : mn[0];
        float py = (pl.y >= 0.0f) ? mx[1] : mn[1];
        float pz = (pl.z >= 0.0f) ? mx[2] : mn[2];
        if (pl.x * px + pl.y * py + pl.z * pz + pl.w < 0.0f) return 0;
    }
    return 1;
}

// World +Y lift that pbr_vert can apply to any vertex of this box. A grabbed
// hand lifts vertices within its selection radius by selMisc.y * 0.22 m, and a
// vertex inside both hands' radii is lifted by both, so the lifts add. The box
// test is conservative: it can expand a draw that only touches the radius.
static inline float grab_lift_for_box(const float mn[3], const float mx[3],
                                      const simd_float4 selPos[2], const simd_float4 selMisc[2]) {
    float lift = 0.0f;
    for (int h = 0; h < 2; h++) {
        if (!(selMisc[h].x > 0.5f && selMisc[h].y > 0.01f)) continue;
        float d2 = 0.0f;
        const float c[3] = { selPos[h].x, selPos[h].y, selPos[h].z };
        for (int k = 0; k < 3; k++) {
            float v = c[k] < mn[k] ? mn[k] : (c[k] > mx[k] ? mx[k] : c[k]);
            float diff = c[k] - v;
            d2 += diff * diff;
        }
        float r = selPos[h].w;
        if (d2 <= r * r) lift += selMisc[h].y * 0.22f;
    }
    return lift;
}

// Upper estimate of render pixels per meter at the nearest point of a box.
static float pixels_per_meter(const cxr_draw_t *dr, const float *c2w, const float *proj,
                              int w, int h, float lift) {
    simd_float3 cam = simd_make_float3(c2w[12], c2w[13], c2w[14]);
    simd_float3 mn = simd_make_float3(dr->aabbMin[0], dr->aabbMin[1], dr->aabbMin[2]);
    simd_float3 mx = simd_make_float3(dr->aabbMax[0], dr->aabbMax[1], dr->aabbMax[2]);
    float dist = simd_length(simd_clamp(cam, mn, mx) - cam) - lift;
    if (dist < 0.05f) return INFINITY;
    float focal = 0.5f * fmaxf(fabsf(proj[0]) * (float)w, fabsf(proj[5]) * (float)h);
    // Perspective stretches off-axis detail by up to 1/cos^2 of the view angle.
    simd_float3 toBox = (mn + mx) * 0.5f - cam;
    simd_float3 fwd = -simd_make_float3(c2w[8], c2w[9], c2w[10]);
    float c = simd_dot(toBox, fwd) / fmaxf(simd_length(toBox) * simd_length(fwd), 1e-6f);
    c = fmaxf(c, 0.35f);
    return focal / (dist * c * c);
}

// Picks one level per opaque draw for both eyes, so stereo views match. lift is
// how far a grabbed object may have moved from its box.
static void select_lods(struct cloudxr_scene *sc, const float *const c2ws[2], const float *const projs[2], float lift) {
    for (uint32_t d = 0; d < sc->numOpaqueDraws; d++) {
        const cxr_draw_lods_t *l = &sc->lods[d];
        if (l->count == 0) continue;
        float ppm = fmaxf(pixels_per_meter(&sc->draws[d], c2ws[0], projs[0], sc->renderW, sc->renderH, lift),
                          pixels_per_meter(&sc->draws[d], c2ws[1], projs[1], sc->renderW, sc->renderH, lift));
        uint32_t cur = sc->lodLevel[d], want = 0;
        for (uint32_t k = 1; k <= l->count; k++) {
            // Going coarser needs a 15% margin, so head sway does not flip levels.
            float limit = (k > cur) ? 0.85f * sc->lodErrorPx : sc->lodErrorPx;
            if (l->level[k - 1].errorM * ppm <= limit) want = k;
        }
        sc->lodLevel[d] = (uint8_t)want;
    }
}

static simd_float4x4 make_segment_model(simd_float3 a, simd_float3 b, float radius) {
    simd_float3 diff = b - a;
    float len = simd_length(diff);
    if (len < 1e-5f) len = 1e-5f;
    simd_float3 up = diff / len;
    simd_float3 ref = (fabsf(up.y) > 0.9f) ? simd_make_float3(1, 0, 0) : simd_make_float3(0, 1, 0);
    simd_float3 right = simd_normalize(simd_cross(ref, up));
    simd_float3 fwd = simd_cross(up, right);
    simd_float3 mid = (a + b) * 0.5f;
    simd_float4x4 m;
    m.columns[0] = simd_make_float4(right * radius, 0.0f);
    m.columns[1] = simd_make_float4(up * (len * 0.5f), 0.0f);
    m.columns[2] = simd_make_float4(fwd * radius, 0.0f);
    m.columns[3] = simd_make_float4(mid, 1.0f);
    return m;
}

static id<MTLBuffer> build_unit_cylinder_vb(id<MTLDevice> dev, uint32_t *outCount) {
    enum { segs = 12, nverts = segs * 6 };
    hand_vert_t verts[nverts];
    int k = 0;
    for (int i = 0; i < segs; i++) {
        float a0 = (float)i * (2.0f * (float)M_PI / (float)segs);
        float a1 = (float)(i + 1) * (2.0f * (float)M_PI / (float)segs);
        float c0 = cosf(a0), s0 = sinf(a0);
        float c1 = cosf(a1), s1 = sinf(a1);
        simd_float3 n0 = simd_make_float3(c0, 0, s0);
        simd_float3 n1 = simd_make_float3(c1, 0, s1);
        simd_float3 p00 = simd_make_float3(c0, -1, s0);
        simd_float3 p10 = simd_make_float3(c1, -1, s1);
        simd_float3 p01 = simd_make_float3(c0,  1, s0);
        simd_float3 p11 = simd_make_float3(c1,  1, s1);
        verts[k++] = (hand_vert_t){p00, n0};
        verts[k++] = (hand_vert_t){p10, n1};
        verts[k++] = (hand_vert_t){p11, n1};
        verts[k++] = (hand_vert_t){p00, n0};
        verts[k++] = (hand_vert_t){p11, n1};
        verts[k++] = (hand_vert_t){p01, n0};
    }
    *outCount = (uint32_t)nverts;
    return [dev newBufferWithBytes:verts length:sizeof(verts) options:MTLResourceStorageModeShared];
}

static id<MTLTexture> make_solid_tex(id<MTLDevice> dev, uint8_t r, uint8_t g, uint8_t b, uint8_t a, BOOL srgb) {
    MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:
        srgb ? MTLPixelFormatRGBA8Unorm_sRGB : MTLPixelFormatRGBA8Unorm width:1 height:1 mipmapped:NO];
    td.usage = MTLTextureUsageShaderRead;
    id<MTLTexture> t = [dev newTextureWithDescriptor:td];
    uint8_t px[4] = {r, g, b, a};
    [t replaceRegion:MTLRegionMake2D(0, 0, 1, 1) mipmapLevel:0 withBytes:px bytesPerRow:4];
    return t;
}

// Rejects a header whose tables cannot fit in the file, before any count sizes an
// allocation. Every texture needs its header and at least one RGBA8 pixel. A pipe
// has no size to check; its short reads fail later.
static int validate_scene_size(const cxr_header_t *hdr, FILE *fp) {
    struct stat st;
    if (fstat(fileno(fp), &st) != 0 || !S_ISREG(st.st_mode)) return 0;
    // Each product is below 2^38, so the sum cannot wrap.
    const uint64_t need = sizeof(*hdr) +
                          (uint64_t)hdr->numVertices * CXR_VERTEX_FLOATS * sizeof(float) +
                          (uint64_t)hdr->numIndices * sizeof(uint32_t) +
                          (uint64_t)hdr->numDraws * sizeof(cxr_draw_t) +
                          (uint64_t)hdr->numMaterials * sizeof(cxr_mat_t) +
                          (uint64_t)hdr->numTextures * (sizeof(cxr_tex_hdr_t) + 4u);
    if (need <= (uint64_t)st.st_size) return 0;
    fprintf(stderr, "cloudxr_scene: header lists %u vertices, %u indices, %u draws, %u materials, %u textures "
                    "(at least %llu bytes) but the file has %llu bytes\n",
            hdr->numVertices, hdr->numIndices, hdr->numDraws, hdr->numMaterials, hdr->numTextures,
            (unsigned long long)need, (unsigned long long)st.st_size);
    return -21;
}

// Rejects scenes whose draws, materials, or indices point outside the file's own
// tables. Rendering such a scene indexes past sc->mats or past the texture array
// (an uncaught NSRangeException that aborts the process) or submits out-of-range
// indices to the GPU. Returns 0 when every reference is in range.
static int validate_scene_refs(const cxr_header_t *hdr, const uint32_t *indices,
                               const cxr_draw_t *draws, const cxr_mat_t *mats) {
    // Metal cannot create a zero-length buffer: with Metal API validation
    // enabled, newBufferWithLength:0 aborts the process.
    if (hdr->numVertices == 0 || hdr->numIndices == 0) {
        fprintf(stderr, "cloudxr_scene: scene has %u vertices and %u indices; Metal buffers cannot be empty\n",
                hdr->numVertices, hdr->numIndices);
        return -21;
    }
    for (uint32_t d = 0; d < hdr->numDraws; d++) {
        const cxr_draw_t *dr = &draws[d];
        // drawIndexedPrimitives with indexCount 0 aborts the process when
        // Metal API validation is enabled.
        if (dr->indexCount == 0) {
            fprintf(stderr, "cloudxr_scene: draw %u has indexCount 0\n", d);
            return -21;
        }
        if (dr->materialIndex < 0 || (uint32_t)dr->materialIndex >= hdr->numMaterials) {
            fprintf(stderr, "cloudxr_scene: draw %u material index %d out of range (%u materials)\n",
                    d, dr->materialIndex, hdr->numMaterials);
            return -21;
        }
        if ((uint64_t)dr->firstIndex + dr->indexCount > hdr->numIndices) {
            fprintf(stderr, "cloudxr_scene: draw %u index range [%u, +%u) exceeds %u indices\n",
                    d, dr->firstIndex, dr->indexCount, hdr->numIndices);
            return -21;
        }
        for (uint32_t i = 0; i < dr->indexCount; i++) {
            if (indices[dr->firstIndex + i] >= hdr->numVertices) {
                fprintf(stderr, "cloudxr_scene: draw %u index %u out of range (%u vertices)\n",
                        d, indices[dr->firstIndex + i], hdr->numVertices);
                return -21;
            }
        }
    }
    for (uint32_t m = 0; m < hdr->numMaterials; m++) {
        const int32_t tex[3] = { mats[m].baseColorTex, mats[m].normalTex, mats[m].mrTex };
        for (int k = 0; k < 3; k++) {
            if (tex[k] < -1 || (tex[k] >= 0 && (uint32_t)tex[k] >= hdr->numTextures)) {
                fprintf(stderr, "cloudxr_scene: material %u texture index %d out of range (%u textures)\n",
                        m, tex[k], hdr->numTextures);
                return -21;
            }
        }
    }
    return 0;
}

// Fills dst with each draw's indices relative to its lowest vertex, at the same
// offsets as src. Draws spanning more than 65535 vertices get base UINT32_MAX.
// 0xFFFF is never written: Metal always treats it as a primitive restart.
static void build_short_indices(const uint32_t *src, const cxr_draw_t *draws, uint32_t numDraws,
                                uint16_t *dst, uint32_t *base) {
    for (uint32_t d = 0; d < numDraws; d++) {
        const uint32_t first = draws[d].firstIndex, end = first + draws[d].indexCount;
        uint32_t lo = UINT32_MAX, hi = 0;
        for (uint32_t i = first; i < end; i++) {
            lo = MIN(lo, src[i]);
            hi = MAX(hi, src[i]);
        }
        base[d] = UINT32_MAX;
        if (first >= end || hi - lo >= UINT16_MAX) continue;
        base[d] = lo;
        for (uint32_t i = first; i < end; i++) dst[i] = (uint16_t)(src[i] - lo);
    }
}

int cloudxr_scene_create(int raster, int encW, int encH, const char *scene_path, const char *metal_src, cloudxr_scene_t *out) {
    return cloudxr_scene_create_ex(raster, encW, encH, scene_path, metal_src, 0.0f, out);
}

int cloudxr_scene_create_ex(int raster, int encW, int encH,
                            const char *scene_path, const char *metal_src,
                            float lod_error_px,
                            cloudxr_scene_t *out) {
    if (!out || !scene_path || !metal_src) return -1;
    *out = NULL;
    if (!(lod_error_px >= 0.0f) || isinf(lod_error_px)) return -1;
    int renderW = 0, renderH = 0;
    if (q72e_raster_dims(raster, &renderW, &renderH) != 0) return -1;
    // 0,0 keeps NV12 matched to the raster (foveation off / other sizes).
    if (encW <= 0 || encH <= 0) {
        encW = renderW;
        encH = renderH;
    }
    if ((encW & 1) || (encH & 1)) return -1;

    FILE *fp = fopen(scene_path, "rb");
    if (!fp) {
        fprintf(stderr, "cloudxr_scene: cannot open %s\n", scene_path);
        return -2;
    }
    cxr_header_t hdr;
    if (fread(&hdr, sizeof(hdr), 1, fp) != 1 || memcmp(hdr.magic, "CXRS", 4) != 0 || hdr.version != 1) {
        fclose(fp);
        fprintf(stderr, "cloudxr_scene: invalid header in %s\n", scene_path);
        return -3;
    }

    if (validate_scene_size(&hdr, fp) != 0) {
        fclose(fp);
        return -21;
    }

    size_t vBytes = (size_t)hdr.numVertices * 48;
    size_t iBytes = (size_t)hdr.numIndices * 4;
    void *vData = malloc(vBytes);
    void *iData = malloc(iBytes);
    cxr_draw_t *draws = (cxr_draw_t *)malloc((size_t)hdr.numDraws * sizeof(cxr_draw_t));
    cxr_mat_t  *mats  = (cxr_mat_t *)malloc((size_t)hdr.numMaterials * sizeof(cxr_mat_t));
    if (!vData || !iData || !draws || !mats) {
        free(vData); free(iData); free(draws); free(mats); fclose(fp);
        return -4;
    }
    if (fread(vData, 1, vBytes, fp) != vBytes ||
        fread(iData, 1, iBytes, fp) != iBytes ||
        fread(draws, sizeof(cxr_draw_t), hdr.numDraws, fp) != hdr.numDraws ||
        fread(mats,  sizeof(cxr_mat_t),  hdr.numMaterials, fp) != hdr.numMaterials) {
        free(vData); free(iData); free(draws); free(mats); fclose(fp);
        return -5;
    }
    if (validate_scene_refs(&hdr, (const uint32_t *)iData, draws, mats) != 0) {
        free(vData); free(iData); free(draws); free(mats); fclose(fp);
        return -21;
    }

    @autoreleasepool {
        id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
        if (!dev) { free(vData); free(iData); free(draws); free(mats); fclose(fp); return -6; }
        id<MTLCommandQueue> cmdq = [dev newCommandQueue];
        if (!cmdq) { free(vData); free(iData); free(draws); free(mats); fclose(fp); return -7; }

        NSError *err = nil;
        NSString *src = [NSString stringWithUTF8String:metal_src];
        id<MTLLibrary> lib = [dev newLibraryWithSource:src options:nil error:&err];
        if (!lib) {
            fprintf(stderr, "cloudxr_scene: metal compile failed: %s\n",
                    err ? [[err localizedDescription] UTF8String] : "unknown");
            free(vData); free(iData); free(draws); free(mats); fclose(fp);
            return -8;
        }

        struct cloudxr_scene *sc = (struct cloudxr_scene *)calloc(1, sizeof(*sc));
        sc->encW = encW;
        sc->encH = encH;
        // 4x MSAA HDR stays at the full raster (1792x1792 when foveated encode
        // is 1536x1536). Memoryless TBDR attachments; Möbius resolve writes NV12.
        sc->renderW = sc->outputW = renderW;
        sc->renderH = sc->outputH = renderH;
        sc->numDraws = hdr.numDraws;
        sc->numMaterials = hdr.numMaterials;
        sc->numTextures = hdr.numTextures;
        sc->numTris = hdr.numIndices / 3;
        sc->draws = draws;
        sc->mats = mats;
        // Partition draws once at load time: opaque (Early-Z HSR) before masked (4x MSAA A2C),
        // preserving material grouping within each partition to minimize state switches.
        if (sc->numDraws > 1) {
            cxr_draw_t *sorted = (cxr_draw_t *)malloc((size_t)sc->numDraws * sizeof(cxr_draw_t));
            if (sorted) {
                uint32_t outIdx = 0;
                for (uint32_t i = 0; i < sc->numDraws; i++) {
                    int32_t mi = sc->draws[i].materialIndex;
                    BOOL isMask = (mi >= 0 && (uint32_t)mi < sc->numMaterials && (sc->mats[mi].flags & 1) != 0);
                    if (!isMask) sorted[outIdx++] = sc->draws[i];
                }
                sc->numOpaqueDraws = outIdx;
                for (uint32_t i = 0; i < sc->numDraws; i++) {
                    int32_t mi = sc->draws[i].materialIndex;
                    BOOL isMask = (mi >= 0 && (uint32_t)mi < sc->numMaterials && (sc->mats[mi].flags & 1) != 0);
                    if (isMask) sorted[outIdx++] = sc->draws[i];
                }
                free(sc->draws);
                sc->draws = sorted;
            } else {
                free(vData); free(iData); fclose(fp); cloudxr_scene_destroy(sc);
                return -20;
            }
        } else {
            sc->numOpaqueDraws = sc->numDraws;
        }
        sc->dev = dev;
        sc->cmdq = cmdq;

        cxr_lod_set_t lodSet;
        memset(&lodSet, 0, sizeof(lodSet));
        double lodBuildMs = 0.0;
        if (lod_error_px > 0.0f) {
            CFAbsoluteTime t0 = CFAbsoluteTimeGetCurrent();
            // Masked draws keep full detail: their alpha edges are the silhouette.
            if (cxr_lods_build((const float *)vData, hdr.numVertices, (const uint32_t *)iData, hdr.numIndices,
                               sc->draws, sc->numOpaqueDraws, &lodSet) != 0) {
                free(vData); free(iData); fclose(fp); cloudxr_scene_destroy(sc);
                return -18;
            }
            lodBuildMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0;
            sc->lodLevel = (uint8_t *)calloc(MAX(sc->numOpaqueDraws, 1u), 1);
            if (!sc->lodLevel) {
                cxr_lods_free(&lodSet);
                free(vData); free(iData); fclose(fp); cloudxr_scene_destroy(sc);
                return -18;
            }
            sc->lodErrorPx = lod_error_px;
            sc->lods = lodSet.draws; // owned by the scene from here on
            lodSet.draws = NULL;
        }

        // Stage vertex & index buffers into GPU-private Apple Silicon memory for peak vertex throughput
        const size_t vBase = vBytes, iBase = iBytes;
        vBytes += (size_t)lodSet.numVerts * CXR_VERTEX_FLOATS * sizeof(float);
        iBytes += (size_t)lodSet.numIndices * sizeof(uint32_t);
        id<MTLBuffer> vbStage = [dev newBufferWithLength:vBytes options:MTLResourceStorageModeShared];
        id<MTLBuffer> ibStage = [dev newBufferWithLength:iBytes options:MTLResourceStorageModeShared];
        if (vbStage && ibStage) {
            memcpy(vbStage.contents, vData, vBase);
            memcpy(ibStage.contents, iData, iBase);
            if (lodSet.numIndices > 0) {
                memcpy((uint8_t *)vbStage.contents + vBase, lodSet.verts, vBytes - vBase);
                memcpy((uint8_t *)ibStage.contents + iBase, lodSet.indices, iBytes - iBase);
            }
        }
        // 16-bit indices for full-detail draws: the GPU spends measurably less
        // time on geometry with them.
        id<MTLBuffer> ib16Stage = [dev newBufferWithLength:MAX(iBase / 2, 2u) options:MTLResourceStorageModeShared];
        sc->baseVertex = (uint32_t *)malloc(MAX(sc->numDraws, 1u) * sizeof(uint32_t));
        if (ib16Stage && sc->baseVertex) {
            build_short_indices((const uint32_t *)iData, sc->draws, sc->numDraws, (uint16_t *)ib16Stage.contents, sc->baseVertex);
        }
        cxr_lods_free(&lodSet);
        free(vData); free(iData);
        if (!vbStage || !ibStage || !ib16Stage || !sc->baseVertex) { fclose(fp); cloudxr_scene_destroy(sc); return -19; }
        sc->vb = [dev newBufferWithLength:vBytes options:MTLResourceStorageModePrivate];
        sc->ib = [dev newBufferWithLength:iBytes options:MTLResourceStorageModePrivate];
        sc->ib16 = [dev newBufferWithLength:ib16Stage.length options:MTLResourceStorageModePrivate];
        sc->handVB = build_unit_cylinder_vb(dev, &sc->handVertCount);
        sc->dummyWhite  = make_solid_tex(dev, 255, 255, 255, 255, YES);
        sc->dummyNormal = make_solid_tex(dev, 128, 128, 255, 255, NO);

        // Upload geometry + all scene PBR textures + generate full mipmap chains on GPU!
        // Grows as textures load. arrayWithCapacity: traps on a huge header count,
        // which a pipe could still deliver past validate_scene_size.
        sc->textures = [NSMutableArray array];
        id<MTLCommandBuffer> mipCB = [cmdq commandBuffer];
        id<MTLBlitCommandEncoder> blit = [mipCB blitCommandEncoder];
        [blit copyFromBuffer:vbStage sourceOffset:0 toBuffer:sc->vb destinationOffset:0 size:vBytes];
        [blit copyFromBuffer:ibStage sourceOffset:0 toBuffer:sc->ib destinationOffset:0 size:iBytes];
        [blit copyFromBuffer:ib16Stage sourceOffset:0 toBuffer:sc->ib16 destinationOffset:0 size:ib16Stage.length];
        for (uint32_t t = 0; t < hdr.numTextures; t++) {
            cxr_tex_hdr_t th;
            if (fread(&th, sizeof(th), 1, fp) != 1) { [blit endEncoding]; fclose(fp); cloudxr_scene_destroy(sc); return -9; }
            // Metal allows 2D textures up to 16384 on each side on every macOS GPU
            // family this binary targets. A larger side makes newTextureWithDescriptor
            // raise a Metal validation assertion that aborts the process, so reject it
            // here and fail the load instead.
            if (th.width > 16384u || th.height > 16384u) {
                fprintf(stderr, "cloudxr_scene: texture %u is %ux%u, larger than the 16384 Metal limit\n",
                        t, th.width, th.height);
                [blit endEncoding]; fclose(fp); cloudxr_scene_destroy(sc); return -21;
            }
            // replaceRegion reads width*height*4 bytes, so a short payload would read past pix.
            if (th.width == 0 || th.height == 0 ||
                (uint64_t)th.dataBytes < (uint64_t)th.width * th.height * 4u) {
                fprintf(stderr, "cloudxr_scene: texture %u payload %u bytes too small for %ux%u\n",
                        t, th.dataBytes, th.width, th.height);
                [blit endEncoding]; fclose(fp); cloudxr_scene_destroy(sc); return -21;
            }
            void *pix = malloc(th.dataBytes);
            if (!pix || fread(pix, 1, th.dataBytes, fp) != th.dataBytes) {
                free(pix); [blit endEncoding]; fclose(fp); cloudxr_scene_destroy(sc); return -10;
            }
            MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:
                th.srgb ? MTLPixelFormatRGBA8Unorm_sRGB : MTLPixelFormatRGBA8Unorm
                width:th.width height:th.height mipmapped:YES];
            td.usage = MTLTextureUsageShaderRead;
            id<MTLTexture> tex = [dev newTextureWithDescriptor:td];
            if (!tex) {
                fprintf(stderr, "cloudxr_scene: texture %u (%ux%u) could not be created\n", t, th.width, th.height);
                free(pix); [blit endEncoding]; fclose(fp); cloudxr_scene_destroy(sc); return -21;
            }
            [tex replaceRegion:MTLRegionMake2D(0, 0, th.width, th.height)
                   mipmapLevel:0 withBytes:pix bytesPerRow:(NSUInteger)th.width * 4];
            free(pix);
            if (tex.mipmapLevelCount > 1) {
                [blit generateMipmapsForTexture:tex];
            }
            [sc->textures addObject:tex];
        }
        [blit endEncoding];
        [mipCB commit];
        [mipCB waitUntilCompleted];
        fclose(fp);

        // 16x Anisotropic PBR sampler + shadow clamp sampler
        MTLSamplerDescriptor *sd = [[MTLSamplerDescriptor alloc] init];
        sd.minFilter = MTLSamplerMinMagFilterLinear;
        sd.magFilter = MTLSamplerMinMagFilterLinear;
        sd.mipFilter = MTLSamplerMipFilterLinear;
        sd.sAddressMode = MTLSamplerAddressModeRepeat;
        sd.tAddressMode = MTLSamplerAddressModeRepeat;
        sd.maxAnisotropy = 16;
        sc->pbrSmp = [dev newSamplerStateWithDescriptor:sd];

        // Hardware bilinear 2x2 PCF comparison sampler for smooth soft shadows & volumetric shafts
        MTLSamplerDescriptor *shd = [[MTLSamplerDescriptor alloc] init];
        shd.minFilter = MTLSamplerMinMagFilterLinear;
        shd.magFilter = MTLSamplerMinMagFilterLinear;
        shd.sAddressMode = MTLSamplerAddressModeClampToEdge;
        shd.tAddressMode = MTLSamplerAddressModeClampToEdge;
        shd.compareFunction = MTLCompareFunctionLessEqual;
        sc->shadowSmp = [dev newSamplerStateWithDescriptor:shd];

        // Pipelines
        MTLRenderPipelineDescriptor *shPD = [[MTLRenderPipelineDescriptor alloc] init];
        shPD.vertexFunction = [lib newFunctionWithName:@"shadow_vert"];
        shPD.fragmentFunction = [lib newFunctionWithName:@"shadow_frag"];
        shPD.depthAttachmentPixelFormat = MTLPixelFormatDepth32Float;
        sc->shadowPSO = [dev newRenderPipelineStateWithDescriptor:shPD error:&err];
        if (!sc->shadowPSO) { cloudxr_scene_destroy(sc); return -11; }

        MTLRenderPipelineDescriptor *skyPD = [[MTLRenderPipelineDescriptor alloc] init];
        skyPD.vertexFunction = [lib newFunctionWithName:@"sky_vert"];
        skyPD.fragmentFunction = [lib newFunctionWithName:@"sky_frag"];
        skyPD.colorAttachments[0].pixelFormat = MTLPixelFormatRGBA16Float;
        skyPD.depthAttachmentPixelFormat = MTLPixelFormatDepth32Float;
        skyPD.rasterSampleCount = 4;
        sc->skyPSO = [dev newRenderPipelineStateWithDescriptor:skyPD error:&err];
        if (!sc->skyPSO) { cloudxr_scene_destroy(sc); return -12; }

        MTLRenderPipelineDescriptor *pbrPD = [[MTLRenderPipelineDescriptor alloc] init];
        pbrPD.vertexFunction = [lib newFunctionWithName:@"pbr_vert"];
        pbrPD.fragmentFunction = [lib newFunctionWithName:@"pbr_frag"];
        pbrPD.colorAttachments[0].pixelFormat = MTLPixelFormatRGBA16Float;
        pbrPD.depthAttachmentPixelFormat = MTLPixelFormatDepth32Float;
        pbrPD.rasterSampleCount = 4;
        sc->pbrPSO = [dev newRenderPipelineStateWithDescriptor:pbrPD error:&err];
        if (!sc->pbrPSO) { cloudxr_scene_destroy(sc); return -13; }
        sc->pbrNoCullPSO = sc->pbrPSO;

        MTLRenderPipelineDescriptor *pbrMaskPD = [[MTLRenderPipelineDescriptor alloc] init];
        pbrMaskPD.vertexFunction = [lib newFunctionWithName:@"pbr_vert"];
        pbrMaskPD.fragmentFunction = [lib newFunctionWithName:@"pbr_frag_masked"];
        pbrMaskPD.colorAttachments[0].pixelFormat = MTLPixelFormatRGBA16Float;
        pbrMaskPD.depthAttachmentPixelFormat = MTLPixelFormatDepth32Float;
        pbrMaskPD.rasterSampleCount = 4;
        pbrMaskPD.alphaToCoverageEnabled = YES;
        sc->pbrMaskedPSO = [dev newRenderPipelineStateWithDescriptor:pbrMaskPD error:&err];
        if (!sc->pbrMaskedPSO) { cloudxr_scene_destroy(sc); return -13; }

        MTLRenderPipelineDescriptor *hPD = [[MTLRenderPipelineDescriptor alloc] init];
        hPD.vertexFunction = [lib newFunctionWithName:@"hand_vert"];
        hPD.fragmentFunction = [lib newFunctionWithName:@"hand_frag"];
        hPD.colorAttachments[0].pixelFormat = MTLPixelFormatRGBA16Float;
        hPD.depthAttachmentPixelFormat = MTLPixelFormatDepth32Float;
        hPD.rasterSampleCount = 4;
        sc->handPSO = [dev newRenderPipelineStateWithDescriptor:hPD error:&err];
        if (!sc->handPSO) { cloudxr_scene_destroy(sc); return -14; }

        id<MTLFunction> rfn = [lib newFunctionWithName:@"resolve_hdr_to_nv12"];
        sc->resolvePSO = [dev newComputePipelineStateWithFunction:rfn error:&err];
        if (!sc->resolvePSO) { cloudxr_scene_destroy(sc); return -15; }

        MTLDepthStencilDescriptor *dsd = [[MTLDepthStencilDescriptor alloc] init];
        dsd.depthCompareFunction = MTLCompareFunctionLessEqual;
        dsd.depthWriteEnabled = YES;
        sc->depthWriteState = [dev newDepthStencilStateWithDescriptor:dsd];

        MTLDepthStencilDescriptor *dsky = [[MTLDepthStencilDescriptor alloc] init];
        dsky.depthCompareFunction = MTLCompareFunctionLessEqual;
        dsky.depthWriteEnabled = NO;
        sc->depthSkyState = [dev newDepthStencilStateWithDescriptor:dsky];

        // Shadow depth texture (2048x2048)
        MTLTextureDescriptor *shTD = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatDepth32Float
                                                                                        width:SHADOW_DIM height:SHADOW_DIM mipmapped:NO];
        shTD.storageMode = MTLStorageModePrivate;
        shTD.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
        sc->shadowDepth = [dev newTextureWithDescriptor:shTD];

        // Stereo 4x MSAA HDR color + resolved HDR + 4x MSAA depth textures (memoryless MSAA on Apple TBDR!)
        for (int eye = 0; eye < 2; eye++) {
            MTLTextureDescriptor *mc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA16Float
                                                                                          width:(NSUInteger)sc->renderW height:(NSUInteger)sc->renderH mipmapped:NO];
            mc.textureType = MTLTextureType2DMultisample;
            mc.sampleCount = 4;
            mc.storageMode = MTLStorageModeMemoryless;
            mc.usage = MTLTextureUsageRenderTarget;
            sc->msaaColor[eye] = [dev newTextureWithDescriptor:mc];

            MTLTextureDescriptor *md = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatDepth32Float
                                                                                          width:(NSUInteger)sc->renderW height:(NSUInteger)sc->renderH mipmapped:NO];
            md.textureType = MTLTextureType2DMultisample;
            md.sampleCount = 4;
            md.storageMode = MTLStorageModeMemoryless;
            md.usage = MTLTextureUsageRenderTarget;
            sc->msaaDepth[eye] = [dev newTextureWithDescriptor:md];

            MTLTextureDescriptor *rc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA16Float
                                                                                          width:(NSUInteger)sc->renderW height:(NSUInteger)sc->renderH mipmapped:NO];
            rc.storageMode = MTLStorageModePrivate;
            rc.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
            sc->resolvedHDR[eye] = [dev newTextureWithDescriptor:rc];

            MTLTextureDescriptor *rd = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatDepth32Float
                                                                                          width:(NSUInteger)sc->renderW height:(NSUInteger)sc->renderH mipmapped:NO];
            rd.storageMode = MTLStorageModePrivate;
            rd.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
            sc->resolvedDepth[eye] = [dev newTextureWithDescriptor:rd];
        }

        if (CVMetalTextureCacheCreate(kCFAllocatorDefault, NULL, dev, NULL, &sc->texCache) != kCVReturnSuccess || !sc->texCache) {
            cloudxr_scene_destroy(sc); return -16;
        }
        for (int eye = 0; eye < 2; eye++) {
            for (int i = 0; i < SCENE_POOL_N; i++) {
                sc->pool[eye][i] = scene_make_nv12(encW, encH);
                if (!sc->pool[eye][i]) { cloudxr_scene_destroy(sc); return -17; }
            }
        }
        fprintf(stderr, "cloudxr_scene: loaded %s (%u tris, %u draws, %u mats, %u tex) -> %dx%d 4xMSAA HDR -> %dx%d NV12\n",
                scene_path, sc->numTris, sc->numDraws, sc->numMaterials, sc->numTextures,
                sc->renderW, sc->renderH, sc->encW, sc->encH);
        sc->stats.internal_w = sc->renderW;
        sc->stats.internal_h = sc->renderH;
        sc->stats.output_w = sc->outputW;
        sc->stats.output_h = sc->outputH;
        sc->stats.enc_w = sc->encW;
        sc->stats.enc_h = sc->encH;
        sc->stats.lod_error_px = sc->lodErrorPx;
        sc->stats.lod_build_ms = lodBuildMs;
        *out = sc;
        return 0;
    }
}

void cloudxr_scene_destroy(cloudxr_scene_t sc) {
    if (!sc) return;
    @autoreleasepool {
        for (int eye = 0; eye < 2; eye++) {
            for (int i = 0; i < SCENE_POOL_N; i++) {
                if (sc->pool[eye][i]) { CVPixelBufferRelease(sc->pool[eye][i]); sc->pool[eye][i] = NULL; }
            }
            sc->msaaColor[eye] = nil;
            sc->msaaDepth[eye] = nil;
            sc->resolvedHDR[eye] = nil;
            sc->resolvedDepth[eye] = nil;
        }
        if (sc->texCache) { CVMetalTextureCacheFlush(sc->texCache, 0); CFRelease(sc->texCache); sc->texCache = NULL; }
        sc->stageSamples = nil;
        sc->shadowDepth = nil;
        sc->textures = nil;
        sc->vb = nil; sc->ib = nil; sc->ib16 = nil; sc->handVB = nil;
        sc->dummyWhite = nil; sc->dummyNormal = nil;
        sc->pbrSmp = nil; sc->shadowSmp = nil;
        sc->shadowPSO = nil; sc->skyPSO = nil; sc->pbrPSO = nil; sc->pbrMaskedPSO = nil; sc->handPSO = nil; sc->resolvePSO = nil;
        sc->depthWriteState = nil; sc->depthSkyState = nil;
        sc->cmdq = nil; sc->dev = nil;
        free(sc->draws);
        free(sc->mats);
        free(sc->baseVertex);
        free(sc->lods);
        free(sc->lodLevel);
        free(sc);
    }
}

static void encode_hands(struct cloudxr_scene *sc, id<MTLRenderCommandEncoder> re,
                         simd_float4x4 vp, simd_float3 sunDir,
                         const cloudxr_demo_scene_params_t *scene) {
    if (!scene) return;
    [re setRenderPipelineState:sc->handPSO];
    [re setVertexBuffer:sc->handVB offset:0 atIndex:0];
    [re setCullMode:MTLCullModeNone];
    for (int i = 0; i < 2; i++) {
        const cloudxr_hand_state_t *hs = &scene->hands[i];
        if (hs->mode <= 0) continue;
        simd_float3 grip = simd_make_float3(hs->grip[0], hs->grip[1], hs->grip[2]);
        simd_float3 aim  = simd_make_float3(hs->aim[0],  hs->aim[1],  hs->aim[2]);
        float al = simd_length(aim);
        aim = (al > 0.1f) ? (aim / al) : simd_make_float3(0, 0, -1);
        float trig = fminf(fmaxf(hs->trigger, 0.0f), 1.0f);
        simd_float3 col = (i == 0) ? simd_make_float3(0.15f, 0.72f, 1.0f) : simd_make_float3(0.08f, 0.94f, 0.65f);
        col = simd_mix(col, simd_make_float3(1.0f, 0.90f, 0.30f), trig * 0.7f);

        hand_draw_u_t hu;
        hu.viewProj = vp;
        hu.sunDir = simd_make_float4(sunDir, 1.0f);

        if (hs->mode == 1) {
            // Matte graphite Touch Plus controller handle + glowing tracking emitter cap
            simd_float3 tail = grip - aim * 0.11f - simd_make_float3(0.0f, 0.04f, 0.0f);
            hu.model = make_segment_model(tail, grip + aim * 0.025f, 0.019f);
            hu.color = simd_make_float4(0.06f, 0.07f, 0.09f, 0.04f);
            [re setVertexBytes:&hu length:sizeof(hu) atIndex:1];
            [re setFragmentBytes:&hu length:sizeof(hu) atIndex:0];
            [re drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:sc->handVertCount];

            hu.model = make_segment_model(grip + aim * 0.022f, grip + aim * 0.042f, 0.023f);
            hu.color = simd_make_float4(col, 0.85f + 0.5f * trig);
            [re setVertexBytes:&hu length:sizeof(hu) atIndex:1];
            [re setFragmentBytes:&hu length:sizeof(hu) atIndex:0];
            [re drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:sc->handVertCount];
        } else {
            // Articulated 5-finger WebXR hand tracking
            for (int f = 0; f < 5; f++) {
                if (hs->tips[f][3] < 0.5f) continue;
                simd_float3 tip = simd_make_float3(hs->tips[f][0], hs->tips[f][1], hs->tips[f][2]);
                hu.model = make_segment_model(grip, tip, 0.008f);
                hu.color = simd_make_float4(col, 0.35f);
                [re setVertexBytes:&hu length:sizeof(hu) atIndex:1];
                [re setFragmentBytes:&hu length:sizeof(hu) atIndex:0];
                [re drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:sc->handVertCount];
            }
        }
        // Aim laser beam (2.8 m)
        hu.model = make_segment_model(grip + aim * 0.04f, grip + aim * 2.8f, 0.0028f + 0.002f * trig);
        hu.color = simd_make_float4(col, 1.4f + 0.8f * trig);
        [re setVertexBytes:&hu length:sizeof(hu) atIndex:1];
        [re setFragmentBytes:&hu length:sizeof(hu) atIndex:0];
        [re drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:sc->handVertCount];
    }
}

static int encode_eye_resolve(struct cloudxr_scene *sc, id<MTLCommandBuffer> cb,
                              int eye, CVPixelBufferRef dstPB, const cloudxr_demo_scene_params_t *scene,
                              simd_float4x4 invViewProj, simd_float4x4 lightViewProj,
                              simd_float3 camPos, simd_float3 sunDir) {
    CVMetalTextureRef yRef = NULL, uvRef = NULL;
    if (CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, sc->texCache, dstPB, NULL,
            MTLPixelFormatR8Unorm, (size_t)sc->encW, (size_t)sc->encH, 0, &yRef) != kCVReturnSuccess || !yRef) {
        return -1;
    }
    if (CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, sc->texCache, dstPB, NULL,
            MTLPixelFormatRG8Unorm, (size_t)(sc->encW / 2), (size_t)(sc->encH / 2), 1, &uvRef) != kCVReturnSuccess || !uvRef) {
        CFRelease(yRef);
        return -1;
    }
    id<MTLTexture> texY = CVMetalTextureGetTexture(yRef);
    id<MTLTexture> texUV = CVMetalTextureGetTexture(uvRef);

    resolve_u_t ru;
    float tSec = scene ? scene->time_sec : 0.0f;
    float fovK = scene ? scene->fov_k : 0.0f;
    float cx   = (scene && scene->fov_cx > 0.0f) ? scene->fov_cx : 0.5f;
    float cy   = (scene && scene->fov_cy > 0.0f) ? scene->fov_cy : 0.5f;
    ru.invViewProj   = invViewProj;
    ru.lightViewProj = lightViewProj;
    ru.camPos        = simd_make_float4(camPos, tSec);
    ru.sunDir        = simd_make_float4(sunDir, 1.0f);
    ru.params        = simd_make_float4(tSec, (float)sc->encW, (float)sc->encH, fovK);
    ru.center        = simd_make_float4(cx, cy, 0.09f, 1.12f); // subtle server-side CAS + clean exposure

    MTLComputePassDescriptor *cp = [MTLComputePassDescriptor computePassDescriptor];
    if (sc->stageSamples) {
        NSUInteger base = (NSUInteger)eye * STAGE_SAMPLES;
        cp.sampleBufferAttachments[0].sampleBuffer = sc->stageSamples;
        cp.sampleBufferAttachments[0].startOfEncoderSampleIndex = base + STAGE_RESOLVE_START;
        cp.sampleBufferAttachments[0].endOfEncoderSampleIndex = base + STAGE_RESOLVE_END;
    }
    id<MTLComputeCommandEncoder> ce = [cb computeCommandEncoderWithDescriptor:cp];
    [ce setComputePipelineState:sc->resolvePSO];
    [ce setTexture:sc->resolvedHDR[eye] atIndex:0];
    [ce setTexture:texY atIndex:1];
    [ce setTexture:texUV atIndex:2];
    [ce setTexture:sc->resolvedDepth[eye] atIndex:3];
    [ce setTexture:sc->shadowDepth atIndex:4];
    [ce setSamplerState:sc->shadowSmp atIndex:0];
    [ce setBytes:&ru length:sizeof(ru) atIndex:0];
    MTLSize tg = MTLSizeMake(16, 16, 1);
    MTLSize grid = MTLSizeMake(((NSUInteger)sc->encW + 15) / 16, ((NSUInteger)sc->encH + 15) / 16, 1);
    [ce dispatchThreadgroups:grid threadsPerThreadgroup:tg];
    [ce endEncoding];

    CFRelease(uvRef);
    CFRelease(yRef);
    return 0;
}

static double gpu_duration_ms(id<MTLCommandBuffer> cb) {
    CFTimeInterval t0 = cb.GPUStartTime, t1 = cb.GPUEndTime;
    return (t0 > 0.0 && t1 > t0) ? (t1 - t0) * 1000.0 : 0.0;
}

int cloudxr_scene_enable_stage_timing(cloudxr_scene_t sc) {
    if (!sc) return -1;
    if (sc->stageSamples) return 0;
    @autoreleasepool {
        if (![sc->dev supportsCounterSampling:MTLCounterSamplingPointAtStageBoundary]) return -2;
        id<MTLCounterSet> timestamps = nil;
        for (id<MTLCounterSet> cs in sc->dev.counterSets) {
            if ([cs.name isEqualToString:MTLCommonCounterSetTimestamp]) timestamps = cs;
        }
        if (!timestamps) return -2;
        MTLCounterSampleBufferDescriptor *sbd = [[MTLCounterSampleBufferDescriptor alloc] init];
        sbd.counterSet = timestamps;
        sbd.storageMode = MTLStorageModeShared;
        sbd.sampleCount = 2 * STAGE_SAMPLES;
        sc->stageSamples = [sc->dev newCounterSampleBufferWithDescriptor:sbd error:nil];
        if (!sc->stageSamples) return -2;
        os_unfair_lock_lock(&sc->statsLock);
        sc->stats.stage_timing = 1;
        os_unfair_lock_unlock(&sc->statsLock);
        return 0;
    }
}

// Sums stage durations over both eyes into out[4] = vertex, fragment, upscale,
// resolve. Apple GPU timestamps are in nanoseconds.
static void read_stage_ms(struct cloudxr_scene *sc, double out[4]) {
    memset(out, 0, 4 * sizeof(double));
    if (!sc->stageSamples) return;
    NSData *data = [sc->stageSamples resolveCounterRange:NSMakeRange(0, 2 * STAGE_SAMPLES)];
    if (data.length < 2 * STAGE_SAMPLES * sizeof(MTLCounterResultTimestamp)) return;
    const MTLCounterResultTimestamp *ts = (const MTLCounterResultTimestamp *)data.bytes;
    static const int spans[4][2] = {
        { STAGE_VERTEX_START, STAGE_VERTEX_END },
        { STAGE_FRAGMENT_START, STAGE_FRAGMENT_END },
        { STAGE_FRAGMENT_END, STAGE_RESOLVE_START },
        { STAGE_RESOLVE_START, STAGE_RESOLVE_END },
    };
    for (int eye = 0; eye < 2; eye++, ts += STAGE_SAMPLES) {
        for (int s = 0; s < 4; s++) {
            uint64_t a = ts[spans[s][0]].timestamp, b = ts[spans[s][1]].timestamp;
            if (a != MTLCounterErrorValue && b != MTLCounterErrorValue && b > a) {
                out[s] += (double)(b - a) * 1e-6;
            }
        }
    }
}

// Both command buffers must have completed.
static void scene_record_frame(struct cloudxr_scene *sc, uint32_t idx,
                               id<MTLCommandBuffer> cb0, id<MTLCommandBuffer> cb1,
                               uint64_t submittedTris) {
    double ms0 = gpu_duration_ms(cb0), ms1 = gpu_duration_ms(cb1);
    double wall = 0.0;
    if (ms0 > 0.0 && ms1 > 0.0) wall = (MAX(cb0.GPUEndTime, cb1.GPUEndTime) - MIN(cb0.GPUStartTime, cb1.GPUStartTime)) * 1000.0;
    double stage[4];
    read_stage_ms(sc, stage);
    os_unfair_lock_lock(&sc->statsLock);
    sc->stats.gpu_eye0_last_ms = ms0;
    sc->stats.gpu_eye1_last_ms = ms1;
    sc->stats.gpu_eye0_sum_ms += ms0;
    sc->stats.gpu_eye1_sum_ms += ms1;
    sc->stats.gpu_pair_wall_sum_ms += wall;
    sc->stats.submitted_tris += submittedTris;
    sc->stats.stage_vertex_sum_ms += stage[0];
    sc->stats.stage_fragment_sum_ms += stage[1];
    sc->stats.stage_upscale_sum_ms += stage[2];
    sc->stats.stage_resolve_sum_ms += stage[3];
    sc->stats.rendered_pairs++;
    sc->lastPoolIdx = idx;
    sc->hasLastFrame = 1;
    os_unfair_lock_unlock(&sc->statsLock);
}

int cloudxr_scene_get_stats(cloudxr_scene_t sc, cloudxr_scene_stats_t *out) {
    if (!sc || !out) return -1;
    os_unfair_lock_lock(&sc->statsLock);
    *out = sc->stats;
    os_unfair_lock_unlock(&sc->statsLock);
    return 0;
}

int cloudxr_scene_copy_last_luma(cloudxr_scene_t sc, int eye,
                                 uint8_t *dst, size_t dst_cap,
                                 int *out_w, int *out_h) {
    if (!sc || !dst || !out_w || !out_h || eye < 0 || eye > 1) return -1;
    *out_w = sc->encW;
    *out_h = sc->encH;
    os_unfair_lock_lock(&sc->statsLock);
    uint32_t idx = sc->lastPoolIdx;
    int has = sc->hasLastFrame;
    os_unfair_lock_unlock(&sc->statsLock);
    if (!has) return -2;
    size_t w = (size_t)sc->encW, h = (size_t)sc->encH;
    if (dst_cap < w * h) return -3;

    CVPixelBufferRef pb = sc->pool[eye][idx];
    if (CVPixelBufferLockBaseAddress(pb, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) return -4;
    const uint8_t *src = (const uint8_t *)CVPixelBufferGetBaseAddressOfPlane(pb, 0);
    size_t stride = CVPixelBufferGetBytesPerRowOfPlane(pb, 0);
    if (src) {
        for (size_t y = 0; y < h; y++) memcpy(dst + y * w, src + y * stride, w);
    }
    CVPixelBufferUnlockBaseAddress(pb, kCVPixelBufferLock_ReadOnly);
    return src ? 0 : -4;
}

int cloudxr_scene_render_submit(cloudxr_scene_t sc, q72e_t e, uint64_t pair_id,
                                int64_t pts_us,
                                const cloudxr_demo_scene_params_t *scene,
                                const float *left_c2w, const float *left_proj,
                                const float *right_c2w, const float *right_proj) {
    if (!sc || !left_c2w || !left_proj || !right_c2w || !right_proj) return -1;
    @autoreleasepool {
        uint32_t idx = sc->slotIdx++ % SCENE_POOL_N;
        CVPixelBufferRef pbL = sc->pool[0][idx];
        CVPixelBufferRef pbR = sc->pool[1][idx];

        float tSec = scene ? scene->time_sec : 0.0f;
        // Fixed golden-hour Mediterranean sun angle so the static 2048x2048 4.76M-tri
        // shadow map builds once instead of causing 22ms GPU spikes every 8th frame.
        // Six colonnade torches and volumetric sunbeams still animate smoothly at 90 Hz.
        simd_float3 sunDir = simd_normalize(simd_make_float3(0.35f, 0.86f, 0.25f));
        simd_float4x4 lightVP = make_light_vp(sunDir);

        id<MTLCommandBuffer> cb[2] = { [sc->cmdq commandBuffer], [sc->cmdq commandBuffer] };
        if (!cb[0] || !cb[1]) return -2;

        // Pass 1: 2048x2048 Directional Sun Shadow Map (built once on first frame, in cb[0])
        if (!sc->shadowBuilt) {
            sc->shadowBuilt = 1;
            MTLRenderPassDescriptor *shRP = [MTLRenderPassDescriptor renderPassDescriptor];
            shRP.depthAttachment.texture = sc->shadowDepth;
            shRP.depthAttachment.loadAction = MTLLoadActionClear;
            shRP.depthAttachment.clearDepth = 1.0;
            shRP.depthAttachment.storeAction = MTLStoreActionStore;

            id<MTLRenderCommandEncoder> sre = [cb[0] renderCommandEncoderWithDescriptor:shRP];
            [sre setRenderPipelineState:sc->shadowPSO];
            [sre setDepthStencilState:sc->depthWriteState];
            [sre setDepthBias:1.5f slopeScale:2.0f clamp:0.01f];
            [sre setVertexBuffer:sc->vb offset:0 atIndex:0];
            pbr_frame_u_t shU;
            memset(&shU, 0, sizeof(shU));
            shU.lightViewProj = lightVP;
            [sre setVertexBytes:&shU length:sizeof(shU) atIndex:1];
            [sre setFragmentSamplerState:sc->pbrSmp atIndex:0];

            int lastMat = -1;
            for (uint32_t d = 0; d < sc->numDraws; d++) {
                const cxr_draw_t *dr = &sc->draws[d];
                if (dr->materialIndex != lastMat) {
                    lastMat = dr->materialIndex;
                    const cxr_mat_t *m = &sc->mats[lastMat];
                    pbr_mat_u_t mu;
                    mu.baseColor = simd_make_float4(m->baseColor[0], m->baseColor[1], m->baseColor[2], m->baseColor[3]);
                    mu.pbrParams = simd_make_float4(m->metallic, m->roughness, m->alphaCutoff, m->emissive);
                    mu.texFlags  = simd_make_int4(m->baseColorTex >= 0 ? 1 : 0, 0, 0, m->flags);
                    [sre setFragmentBytes:&mu length:sizeof(mu) atIndex:0];
                    id<MTLTexture> bt = (m->baseColorTex >= 0) ? sc->textures[(NSUInteger)m->baseColorTex] : sc->dummyWhite;
                    [sre setFragmentTexture:bt atIndex:0];
                }
                [sre drawIndexedPrimitives:MTLPrimitiveTypeTriangle
                                indexCount:dr->indexCount
                                 indexType:MTLIndexTypeUInt32
                               indexBuffer:sc->ib
                         indexBufferOffset:(NSUInteger)dr->firstIndex * 4];
            }
            [sre endEncoding];
        }

        // Six warm animated torch lights along the Sponza courtyard colonnades
        simd_float4 torches[6] = {
            simd_make_float4(-3.4f, 2.2f, -1.5f, 3.8f + 0.55f * sinf(tSec * 7.3f)),
            simd_make_float4( 3.4f, 2.2f, -1.5f, 3.8f + 0.55f * sinf(tSec * 6.9f + 1.1f)),
            simd_make_float4(-3.4f, 2.2f, -6.5f, 4.2f + 0.60f * sinf(tSec * 8.1f + 2.3f)),
            simd_make_float4( 3.4f, 2.2f, -6.5f, 4.2f + 0.60f * sinf(tSec * 7.7f + 3.4f)),
            simd_make_float4(-3.4f, 2.2f,  3.5f, 3.5f + 0.50f * sinf(tSec * 6.5f + 4.2f)),
            simd_make_float4( 3.4f, 2.2f,  3.5f, 3.5f + 0.50f * sinf(tSec * 7.1f + 5.1f)),
        };

        // CPU ray-AABB hover/grab selection for interactive 6-DoF hands/controllers (once per pair)
        // Ratchet #43: 30 Hz throttle — run the numDraws ray-AABB check only every
        // 3rd frame unless trigger/squeeze moved > 0.02 since the last check;
        // skipped frames reuse the cached selection verbatim.
        simd_float4 selPos[2]  = { simd_make_float4(0, 0, 0, 0), simd_make_float4(0, 0, 0, 0) };
        simd_float4 selMisc[2] = { simd_make_float4(0, 0, 0, 0), simd_make_float4(0, 0, 0, 0) };
        uint32_t hoverTick = sc->hoverFrame++;
        BOOL hoverBypass = NO;
        if (scene && sc->hoverCacheInit) {
            for (int h = 0; h < 2; h++) {
                if (fabsf(scene->hands[h].trigger - sc->lastHoverTrigger[h]) > 0.02f ||
                    fabsf(scene->hands[h].squeeze - sc->lastHoverSqueeze[h]) > 0.02f) {
                    hoverBypass = YES;
                }
            }
        }
        BOOL runHover = !sc->hoverCacheInit || hoverBypass || (hoverTick % 3u == 0u);
        if (scene && sc->hoverCacheInit && !runHover) {
            selPos[0] = sc->cachedSelPos[0];   selPos[1] = sc->cachedSelPos[1];
            selMisc[0] = sc->cachedSelMisc[0]; selMisc[1] = sc->cachedSelMisc[1];
        } else if (scene) {
            for (int h = 0; h < 2; h++) {
                const cloudxr_hand_state_t *hs = &scene->hands[h];
                if (hs->mode <= 0) continue;
                simd_float3 ro = simd_make_float3(hs->grip[0], hs->grip[1], hs->grip[2]);
                simd_float3 rd = simd_make_float3(hs->aim[0], hs->aim[1], hs->aim[2]);
                float rl = simd_length(rd);
                if (rl < 1e-4f) continue;
                rd /= rl;
                float bestT = 6.0f;
                int bestDraw = -1;
                for (uint32_t d = 0; d < sc->numDraws; d++) {
                    const cxr_draw_t *dr = &sc->draws[d];
                    // Only pick graspable props/chess pieces (compact AABB radius < 0.75m)
                    simd_float3 bmin = simd_make_float3(dr->aabbMin[0], dr->aabbMin[1], dr->aabbMin[2]);
                    simd_float3 bmax = simd_make_float3(dr->aabbMax[0], dr->aabbMax[1], dr->aabbMax[2]);
                    simd_float3 ext = (bmax - bmin) * 0.5f;
                    float rad = simd_length(ext);
                    if (rad < 0.01f || rad > 0.75f) continue;
                    simd_float3 ctr = (bmin + bmax) * 0.5f;
                    simd_float3 oc = ctr - ro;
                    float proj = simd_dot(oc, rd);
                    if (proj < 0.05f || proj > bestT) continue;
                    simd_float3 closest = ro + rd * proj;
                    if (simd_length(closest - ctr) <= rad * 1.15f) {
                        bestT = proj;
                        bestDraw = (int)d;
                    }
                }
                if (bestDraw >= 0) {
                    const cxr_draw_t *dr = &sc->draws[bestDraw];
                    simd_float3 bmin = simd_make_float3(dr->aabbMin[0], dr->aabbMin[1], dr->aabbMin[2]);
                    simd_float3 bmax = simd_make_float3(dr->aabbMax[0], dr->aabbMax[1], dr->aabbMax[2]);
                    simd_float3 ctr = (bmin + bmax) * 0.5f;
                    float rad = simd_length((bmax - bmin) * 0.5f) * 1.15f;
                    float grabK = fmaxf(hs->trigger, hs->squeeze);
                    grabK = fminf(1.0f, fmaxf(0.0f, (grabK - 0.30f) / 0.55f));
                    selPos[h] = simd_make_float4(ctr.x, ctr.y, ctr.z, rad);
                    selMisc[h] = simd_make_float4(1.0f, grabK, 0.0f, 0.0f);
                }
            }
            sc->cachedSelPos[0] = selPos[0];   sc->cachedSelPos[1] = selPos[1];
            sc->cachedSelMisc[0] = selMisc[0]; sc->cachedSelMisc[1] = selMisc[1];
            for (int h = 0; h < 2; h++) {
                sc->lastHoverTrigger[h] = scene->hands[h].trigger;
                sc->lastHoverSqueeze[h] = scene->hands[h].squeeze;
            }
            sc->hoverCacheInit = 1;
        }

        // Pass 2: Left & Right 4x MSAA HDR Stereo Render (opaque Early-Z HSR -> masked A2C -> sky -> hands)
        const float *c2ws[2]  = { left_c2w, right_c2w };
        const float *projs[2] = { left_proj, right_proj };
        simd_float4x4 invVPs[2];
        simd_float3   camPositions[2];
        uint64_t      submittedTris = 0;
        if (sc->lods) {
            select_lods(sc, c2ws, projs, 0.22f * fmaxf(selMisc[0].y, selMisc[1].y)); // 0.22 m: grab lift in pbr_vert
        }
        for (int eye = 0; eye < 2; eye++) {
            simd_float4x4 V  = view_from_c2w(c2ws[eye]);
            simd_float4x4 P  = mat4_from_gl_proj_to_metal(projs[eye]);
            simd_float4x4 VP = simd_mul(P, V);
            invVPs[eye] = simd_inverse(VP);
            camPositions[eye] = simd_make_float3(c2ws[eye][12], c2ws[eye][13], c2ws[eye][14]);
            simd_float4 planes[6];
            extract_frustum_planes(VP, planes);

            MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
            rp.colorAttachments[0].texture = sc->msaaColor[eye];
            rp.colorAttachments[0].resolveTexture = sc->resolvedHDR[eye];
            rp.colorAttachments[0].loadAction = MTLLoadActionDontCare;
            rp.colorAttachments[0].storeAction = MTLStoreActionMultisampleResolve;
            rp.depthAttachment.texture = sc->msaaDepth[eye];
            rp.depthAttachment.resolveTexture = sc->resolvedDepth[eye];
            rp.depthAttachment.depthResolveFilter = MTLMultisampleDepthResolveFilterSample0;
            rp.depthAttachment.loadAction = MTLLoadActionClear;
            rp.depthAttachment.clearDepth = 1.0;
            rp.depthAttachment.storeAction = MTLStoreActionMultisampleResolve;

            if (sc->stageSamples) {
                NSUInteger base = (NSUInteger)eye * STAGE_SAMPLES;
                rp.sampleBufferAttachments[0].sampleBuffer = sc->stageSamples;
                rp.sampleBufferAttachments[0].startOfVertexSampleIndex = base + STAGE_VERTEX_START;
                rp.sampleBufferAttachments[0].endOfVertexSampleIndex = base + STAGE_VERTEX_END;
                rp.sampleBufferAttachments[0].startOfFragmentSampleIndex = base + STAGE_FRAGMENT_START;
                rp.sampleBufferAttachments[0].endOfFragmentSampleIndex = base + STAGE_FRAGMENT_END;
            }

            id<MTLRenderCommandEncoder> re = [cb[eye] renderCommandEncoderWithDescriptor:rp];

            // 2a. PBR Scene Draws (opaque Early-Z HSR partition first, then masked 4x MSAA A2C)
            pbr_frame_u_t fu;
            fu.viewProj = VP;
            fu.lightViewProj = lightVP;
            fu.camPos = simd_make_float4(camPositions[eye], tSec);
            fu.sunDir = simd_make_float4(sunDir, 1.15f);
            for (int i = 0; i < 6; i++) fu.torchPos[i] = torches[i];
            fu.teleMeta = simd_make_float4(scene ? scene->tele_x : 0.0f,
                                           scene ? scene->tele_z : 0.0f,
                                           (scene && scene->tele_active) ? 1.0f : 0.0f, 0.85f);
            fu.selPos[0] = selPos[0];   fu.selPos[1] = selPos[1];
            fu.selMisc[0] = selMisc[0]; fu.selMisc[1] = selMisc[1];

            [re setRenderPipelineState:sc->pbrPSO];
            [re setDepthStencilState:sc->depthWriteState];
            [re setFrontFacingWinding:MTLWindingCounterClockwise];
            [re setVertexBuffer:sc->vb offset:0 atIndex:0];
            NSUInteger lastVBOffset = 0;
            [re setVertexBytes:&fu length:sizeof(fu) atIndex:1];
            [re setFragmentBytes:&fu length:sizeof(fu) atIndex:0];
            [re setFragmentTexture:sc->shadowDepth atIndex:3];
            [re setFragmentSamplerState:sc->pbrSmp atIndex:0];
            [re setFragmentSamplerState:sc->shadowSmp atIndex:1];

            int lastMat = -1;
            BOOL maskedActive = NO;
            // Grab lift is zero unless a hand is actively grabbing, so the
            // ungrabbed cull below stays the stored-box test.
            BOOL grabLiftActive = (selMisc[0].x > 0.5f && selMisc[0].y > 0.01f) ||
                                  (selMisc[1].x > 0.5f && selMisc[1].y > 0.01f);
            for (uint32_t d = 0; d < sc->numDraws; d++) {
                if (!maskedActive && d == sc->numOpaqueDraws) {
                    maskedActive = YES;
                    [re setRenderPipelineState:sc->pbrMaskedPSO];
                }
                const cxr_draw_t *dr = &sc->draws[d];
                if (grabLiftActive) {
                    // pbr_vert moves grabbed vertices up by as much as 0.22 m.
                    // Cull the lifted box so a prop lifted into view is drawn.
                    float lift = grab_lift_for_box(dr->aabbMin, dr->aabbMax, selPos, selMisc);
                    if (lift > 0.0f) {
                        float mn[3] = { dr->aabbMin[0], dr->aabbMin[1], dr->aabbMin[2] };
                        float mx[3] = { dr->aabbMax[0], dr->aabbMax[1] + lift, dr->aabbMax[2] };
                        if (!aabb_in_frustum(mn, mx, planes)) continue;
                    } else if (!aabb_in_frustum(dr->aabbMin, dr->aabbMax, planes)) {
                        continue;
                    }
                } else if (!aabb_in_frustum(dr->aabbMin, dr->aabbMax, planes)) {
                    continue;
                }
                if (dr->materialIndex != lastMat) {
                    lastMat = dr->materialIndex;
                    const cxr_mat_t *m = &sc->mats[lastMat];
                    [re setCullMode:(m->flags & 2) ? MTLCullModeNone : MTLCullModeBack];
                    pbr_mat_u_t mu;
                    mu.baseColor = simd_make_float4(m->baseColor[0], m->baseColor[1], m->baseColor[2], m->baseColor[3]);
                    mu.pbrParams = simd_make_float4(m->metallic, m->roughness, m->alphaCutoff, m->emissive);
                    mu.texFlags  = simd_make_int4(m->baseColorTex >= 0 ? 1 : 0,
                                                  m->normalTex >= 0 ? 1 : 0,
                                                  m->mrTex >= 0 ? 1 : 0,
                                                  m->flags);
                    [re setFragmentBytes:&mu length:sizeof(mu) atIndex:1];
                    [re setFragmentTexture:(m->baseColorTex >= 0) ? sc->textures[(NSUInteger)m->baseColorTex] : sc->dummyWhite atIndex:0];
                    [re setFragmentTexture:(m->normalTex >= 0)    ? sc->textures[(NSUInteger)m->normalTex]    : sc->dummyNormal atIndex:1];
                    [re setFragmentTexture:(m->mrTex >= 0)        ? sc->textures[(NSUInteger)m->mrTex]        : sc->dummyWhite atIndex:2];
                }
                uint32_t firstIndex = dr->firstIndex, indexCount = dr->indexCount;
                if (sc->lods && d < sc->numOpaqueDraws && sc->lodLevel[d] > 0) {
                    const cxr_lod_t *lod = &sc->lods[d].level[sc->lodLevel[d] - 1];
                    firstIndex = lod->firstIndex;
                    indexCount = lod->indexCount;
                }
                submittedTris += indexCount / 3;
                // The base goes into the buffer offset: with drawIndexedPrimitives'
                // baseVertex, GitHub's virtual Mac GPU drew nothing.
                const BOOL shortIdx = firstIndex == dr->firstIndex && sc->baseVertex[d] != UINT32_MAX;
                const NSUInteger vbOffset = shortIdx ? (NSUInteger)sc->baseVertex[d] * CXR_VERTEX_FLOATS * sizeof(float) : 0;
                if (vbOffset != lastVBOffset) {
                    [re setVertexBufferOffset:vbOffset atIndex:0];
                    lastVBOffset = vbOffset;
                }
                [re drawIndexedPrimitives:MTLPrimitiveTypeTriangle
                                indexCount:indexCount
                                 indexType:(shortIdx ? MTLIndexTypeUInt16 : MTLIndexTypeUInt32)
                               indexBuffer:(shortIdx ? sc->ib16 : sc->ib)
                         indexBufferOffset:(NSUInteger)firstIndex * (shortIdx ? 2 : 4)];
            }

            // 2b. Sky dome drawn AFTER opaque/masked geometry (Early-Z skips 85% occluded pixels!)
            sky_u_t su;
            for (int c = 0; c < 4; c++) su.c2w[c] = simd_make_float4(c2ws[eye][c*4], c2ws[eye][c*4+1], c2ws[eye][c*4+2], c2ws[eye][c*4+3]);
            for (int c = 0; c < 3; c++) su.proj[c] = simd_make_float4(projs[eye][c*4], projs[eye][c*4+1], projs[eye][c*4+2], projs[eye][c*4+3]);
            su.sunDir = simd_make_float4(sunDir, 1.0f);
            [re setRenderPipelineState:sc->skyPSO];
            [re setDepthStencilState:sc->depthSkyState];
            [re setCullMode:MTLCullModeNone];
            [re setVertexBytes:&su length:sizeof(su) atIndex:0];
            [re setFragmentBytes:&su length:sizeof(su) atIndex:0];
            [re drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:3];

            // 2c. Live 3D Hands / Controllers / Aim Lasers
            [re setDepthStencilState:sc->depthWriteState];
            encode_hands(sc, re, VP, sunDir, scene);
            [re endEncoding];

            // Ratchet #43: commit Eye 0 immediately after its render pass +
            // resolve finish, before encoding Eye 1 into cb[1], so the GPU
            // starts Eye 0 while the CPU encodes Eye 1's draws.
            if (eye == 0) {
                if (encode_eye_resolve(sc, cb[0], 0, pbL, scene, invVPs[0], lightVP, camPositions[0], sunDir) != 0) {
                    return -3;
                }
                [cb[0] commit];
            }
        }

        // Pass 3: Eye-staggered Resolve + Metal->VideoToolbox kick!
        // cb[0] was already committed above right after Eye 0's render+resolve
        // (before Eye 1 encoding); commit cb[1] now that Eye 1 is encoded.
        // As soon as Eye 0 GPU finishes (~4 ms), Eye 0 immediately kicks hevc.rtvc
        // on Media Engine 0 while Metal simultaneously renders Eye 1 (cb[1]).
        if (encode_eye_resolve(sc, cb[1], 1, pbR, scene, invVPs[1], lightVP, camPositions[1], sunDir) != 0) {
            [cb[0] waitUntilCompleted]; // eye 0 still writes this slot's pixels and timestamps
            return -3;
        }
        [cb[1] commit];

        [cb[0] waitUntilCompleted];
        if (!e) {
            [cb[1] waitUntilCompleted];
            scene_record_frame(sc, idx, cb[0], cb[1], submittedTris);
            return 0;
        }
        (void)q72e_wait_eye_ready(e, 0, 10000);
        int forceKey = 0;
        uint32_t epoch = 0;
        int rcBegin = q72e_begin_pair(e, &forceKey, &epoch);
        int rcL = rcBegin;
        if (rcBegin == 0) {
            rcL = q72e_submit_nv12_eye(e, 0, pair_id, pts_us, pbL, forceKey, epoch);
        }

        [cb[1] waitUntilCompleted];
        scene_record_frame(sc, idx, cb[0], cb[1], submittedTris);
        if ((idx & 3u) == 0u) {
            CVMetalTextureCacheFlush(sc->texCache, 0);
        }
        if (rcBegin != 0 || rcL != 0) {
            return (rcBegin != 0) ? rcBegin : rcL;
        }
        (void)q72e_wait_eye_ready(e, 1, 12000);
        return q72e_submit_nv12_eye(e, 1, pair_id, pts_us, pbR, forceKey, epoch);
    }
}
