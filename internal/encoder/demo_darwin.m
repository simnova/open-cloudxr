// demo_darwin.m — Apple Silicon Metal 6-DoF 3D stereo VR demo renderer.
// Renders left and right eyes directly into preallocated BT.709 420v NV12
// IOSurface-backed CVPixelBuffers using demo_stereo_nv12.metal (4x RGSS MSAA,
// analytical Möbius foveation, floor reflections, IGN dithering, and live
// 6-DoF controllers/hands + teleport ring) and submits into q72e_submit_nv12_pair.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <CoreVideo/CoreVideo.h>
#import <CoreVideo/CVMetalTextureCache.h>
#import <simd/simd.h>
#import <stdlib.h>
#import <string.h>
#import "dualvt.h"

#define DEMO_POOL_N 4

typedef struct {
    simd_float4 c2w[4];
    simd_float4 proj[3];
    simd_float4 params;        // x=timeSec, y=width, z=height, w=fovK
    simd_float4 fovCenter;     // x=cx, y=cy, z=teleX, w=teleZ
    simd_float4 teleMeta;      // x=teleActive, y=0, z=0, w=0
    simd_float4 handGrip[2];
    simd_float4 handAim[2];
    simd_float4 handThumb[2];
    simd_float4 handIndex[2];
    simd_float4 handMiddle[2];
    simd_float4 handRing[2];
    simd_float4 handPinky[2];
} demo_uniforms_t;

struct cloudxr_demo {
    int width;
    int height;
    id<MTLDevice> dev;
    id<MTLCommandQueue> cmdq;
    id<MTLComputePipelineState> pso;
    CVMetalTextureCacheRef texCache;
    CVPixelBufferRef pool[2][DEMO_POOL_N];
    uint32_t slotIdx;
};

static CVPixelBufferRef demo_make_nv12(int w, int h) {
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

static demo_uniforms_t pack_uniforms(const float *c2w, const float *proj,
                                     const cloudxr_demo_scene_params_t *scene,
                                     int w, int h) {
    demo_uniforms_t u;
    memset(&u, 0, sizeof(u));
    u.c2w[0]  = simd_make_float4(c2w[0],  c2w[1],  c2w[2],  c2w[3]);
    u.c2w[1]  = simd_make_float4(c2w[4],  c2w[5],  c2w[6],  c2w[7]);
    u.c2w[2]  = simd_make_float4(c2w[8],  c2w[9],  c2w[10], c2w[11]);
    u.c2w[3]  = simd_make_float4(c2w[12], c2w[13], c2w[14], c2w[15]);
    u.proj[0] = simd_make_float4(proj[0], proj[1], proj[2], proj[3]);
    u.proj[1] = simd_make_float4(proj[4], proj[5], proj[6], proj[7]);
    u.proj[2] = simd_make_float4(proj[8], proj[9], proj[10], proj[11]);

    float tSec = scene ? scene->time_sec : 0.0f;
    float fovK = scene ? scene->fov_k : 0.0f;
    float cx   = (scene && scene->fov_cx > 0.0f) ? scene->fov_cx : 0.5f;
    float cy   = (scene && scene->fov_cy > 0.0f) ? scene->fov_cy : 0.5f;
    float heroGlow = 0.0f;
    if (scene) {
        simd_float3 s0 = simd_make_float3(0.0f, 1.55f + 0.10f * sinf(tSec * 1.6f), -2.2f);
        for (int i = 0; i < 2; i++) {
            const cloudxr_hand_state_t *hs = &scene->hands[i];
            if (hs->mode > 0) {
                simd_float3 ad = simd_make_float3(hs->aim[0], hs->aim[1], hs->aim[2]);
                float al = simd_length(ad);
                if (al > 0.5f) {
                    ad /= al;
                    simd_float3 oc = simd_make_float3(hs->grip[0], hs->grip[1], hs->grip[2]) - s0;
                    float b = simd_dot(oc, ad);
                    float c = simd_dot(oc, oc) - 0.38f * 0.38f;
                    if (b * b >= c && -b > 0.03f) {
                        float g = 0.45f + 0.55f * hs->trigger;
                        if (g > heroGlow) heroGlow = g;
                    }
                }
            }
        }
    }
    u.params = simd_make_float4(tSec, (float)w, (float)h, fovK);
    u.fovCenter = simd_make_float4(cx, cy, scene ? scene->tele_x : 0.0f, scene ? scene->tele_z : 0.0f);
    u.teleMeta = simd_make_float4((scene && scene->tele_active) ? 1.0f : 0.0f, heroGlow, 0.0f, 0.0f);

    if (scene) {
        for (int i = 0; i < 2; i++) {
            const cloudxr_hand_state_t *hs = &scene->hands[i];
            u.handGrip[i]   = simd_make_float4(hs->grip[0], hs->grip[1], hs->grip[2], (float)hs->mode);
            u.handAim[i]    = simd_make_float4(hs->aim[0],  hs->aim[1],  hs->aim[2],  hs->trigger);
            u.handThumb[i]  = simd_make_float4(hs->tips[0][0], hs->tips[0][1], hs->tips[0][2], hs->tips[0][3]);
            u.handIndex[i]  = simd_make_float4(hs->tips[1][0], hs->tips[1][1], hs->tips[1][2], hs->tips[1][3]);
            u.handMiddle[i] = simd_make_float4(hs->tips[2][0], hs->tips[2][1], hs->tips[2][2], hs->tips[2][3]);
            u.handRing[i]   = simd_make_float4(hs->tips[3][0], hs->tips[3][1], hs->tips[3][2], hs->tips[3][3]);
            u.handPinky[i]  = simd_make_float4(hs->tips[4][0], hs->tips[4][1], hs->tips[4][2], hs->tips[4][3]);
        }
    }
    return u;
}

int cloudxr_demo_create(int raster, const char *metal_src, cloudxr_demo_t *out) {
    if (!out || !metal_src) return -1;
    *out = NULL;
    int w = 0, h = 0;
    if (q72e_raster_dims(raster, &w, &h) != 0) return -1;

    @autoreleasepool {
        id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
        if (!dev) return -2;
        id<MTLCommandQueue> cmdq = [dev newCommandQueue];
        if (!cmdq) return -3;

        NSError *err = nil;
        NSString *src = [NSString stringWithUTF8String:metal_src];
        id<MTLLibrary> lib = [dev newLibraryWithSource:src options:nil error:&err];
        if (!lib) {
            fprintf(stderr, "cloudxr_demo: metal compile failed: %s\n",
                    err ? [[err localizedDescription] UTF8String] : "unknown");
            return -4;
        }
        id<MTLFunction> fn = [lib newFunctionWithName:@"demo_stereo_to_nv12"];
        if (!fn) return -5;
        id<MTLComputePipelineState> pso = [dev newComputePipelineStateWithFunction:fn error:&err];
        if (!pso) return -6;

        CVMetalTextureCacheRef cache = NULL;
        if (CVMetalTextureCacheCreate(kCFAllocatorDefault, NULL, dev, NULL, &cache) != kCVReturnSuccess || !cache) {
            return -7;
        }

        struct cloudxr_demo *d = (struct cloudxr_demo *)calloc(1, sizeof(*d));
        if (!d) {
            CFRelease(cache);
            return -8;
        }
        d->width = w;
        d->height = h;
        d->dev = dev;
        d->cmdq = cmdq;
        d->pso = pso;
        d->texCache = cache;

        for (int eye = 0; eye < 2; eye++) {
            for (int i = 0; i < DEMO_POOL_N; i++) {
                d->pool[eye][i] = demo_make_nv12(w, h);
                if (!d->pool[eye][i]) {
                    cloudxr_demo_destroy(d);
                    return -9;
                }
            }
        }
        *out = d;
        return 0;
    }
}

void cloudxr_demo_destroy(cloudxr_demo_t d) {
    if (!d) return;
    @autoreleasepool {
        for (int eye = 0; eye < 2; eye++) {
            for (int i = 0; i < DEMO_POOL_N; i++) {
                if (d->pool[eye][i]) {
                    CVPixelBufferRelease(d->pool[eye][i]);
                    d->pool[eye][i] = NULL;
                }
            }
        }
        if (d->texCache) {
            CVMetalTextureCacheFlush(d->texCache, 0);
            CFRelease(d->texCache);
            d->texCache = NULL;
        }
        d->pso = nil;
        d->cmdq = nil;
        d->dev = nil;
        free(d);
    }
}

static int encode_eye_pass(struct cloudxr_demo *d, id<MTLCommandBuffer> cb,
                           CVPixelBufferRef dstPB, const demo_uniforms_t *u) {
    CVMetalTextureRef yRef = NULL, uvRef = NULL;
    if (CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, d->texCache, dstPB, NULL,
            MTLPixelFormatR8Unorm, (size_t)d->width, (size_t)d->height, 0, &yRef) != kCVReturnSuccess || !yRef) {
        return -1;
    }
    if (CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, d->texCache, dstPB, NULL,
            MTLPixelFormatRG8Unorm, (size_t)(d->width / 2), (size_t)(d->height / 2), 1, &uvRef) != kCVReturnSuccess || !uvRef) {
        CFRelease(yRef);
        return -1;
    }
    id<MTLTexture> texY = CVMetalTextureGetTexture(yRef);
    id<MTLTexture> texUV = CVMetalTextureGetTexture(uvRef);

    id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
    [enc setComputePipelineState:d->pso];
    [enc setTexture:texY atIndex:0];
    [enc setTexture:texUV atIndex:1];
    [enc setBytes:u length:sizeof(*u) atIndex:0];
    MTLSize tg = MTLSizeMake(16, 16, 1);
    MTLSize grid = MTLSizeMake(((NSUInteger)d->width + 15) / 16, ((NSUInteger)d->height + 15) / 16, 1);
    [enc dispatchThreadgroups:grid threadsPerThreadgroup:tg];
    [enc endEncoding];

    CFRelease(uvRef);
    CFRelease(yRef);
    return 0;
}

int cloudxr_demo_render_submit(cloudxr_demo_t d, q72e_t e, uint64_t pair_id,
                               int64_t pts_us,
                               const cloudxr_demo_scene_params_t *scene,
                               const float *left_c2w, const float *left_proj,
                               const float *right_c2w, const float *right_proj) {
    if (!d || !e || !left_c2w || !left_proj || !right_c2w || !right_proj) return -1;
    @autoreleasepool {
        // Overlap GPU Metal rendering into pool[idx] WHILE Apple Silicon's
        // Media Engine finishes encoding pool[(idx-1)%4] in parallel!
        // With DEMO_POOL_N = 4 and maxInflight = 1, pool[idx] is guaranteed free.
        uint32_t idx = d->slotIdx++ % DEMO_POOL_N;
        CVPixelBufferRef pbL = d->pool[0][idx];
        CVPixelBufferRef pbR = d->pool[1][idx];

        demo_uniforms_t uL = pack_uniforms(left_c2w, left_proj, scene, d->width, d->height);
        demo_uniforms_t uR = pack_uniforms(right_c2w, right_proj, scene, d->width, d->height);

        id<MTLCommandBuffer> cb = [d->cmdq commandBuffer];
        if (!cb) return -2;
        if (encode_eye_pass(d, cb, pbL, &uL) != 0 || encode_eye_pass(d, cb, pbR, &uR) != 0) {
            return -3;
        }
        [cb commit];
        [cb waitUntilCompleted];
        if ((idx & 3u) == 0u) {
            CVMetalTextureCacheFlush(d->texCache, 0);
        }
        // Wait up to 8 ms on condvar for the previous frame's VT encode to finish
        // so we submit IMMEDIATELY on completion (85-90 Hz) without dropping!
        (void)q72e_wait_ready(e, 8000);
        return q72e_submit_nv12_pair(e, pair_id, pts_us, pbL, pbR);
    }
}
