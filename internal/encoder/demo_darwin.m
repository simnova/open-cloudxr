// demo_darwin.m — Apple Silicon Metal 6-DoF 3D stereo VR demo renderer.
// Renders left and right eyes directly into preallocated BT.709 420v NV12
// IOSurface-backed CVPixelBuffers using demo_stereo_nv12.metal and submits
// them cleanly into q72e_submit_nv12_pair.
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
    simd_float4 c2w0;
    simd_float4 c2w1;
    simd_float4 c2w2;
    simd_float4 c2w3;
    simd_float4 proj0;
    simd_float4 proj1;
    simd_float4 proj2;
    float       timeSec;
    uint32_t    width;
    uint32_t    height;
    uint32_t    pad;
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
                                     float timeSec, int w, int h) {
    demo_uniforms_t u;
    memset(&u, 0, sizeof(u));
    u.c2w0  = simd_make_float4(c2w[0],  c2w[1],  c2w[2],  c2w[3]);
    u.c2w1  = simd_make_float4(c2w[4],  c2w[5],  c2w[6],  c2w[7]);
    u.c2w2  = simd_make_float4(c2w[8],  c2w[9],  c2w[10], c2w[11]);
    u.c2w3  = simd_make_float4(c2w[12], c2w[13], c2w[14], c2w[15]);
    u.proj0 = simd_make_float4(proj[0], proj[1], proj[2], proj[3]);
    u.proj1 = simd_make_float4(proj[4], proj[5], proj[6], proj[7]);
    u.proj2 = simd_make_float4(proj[8], proj[9], proj[10], proj[11]);
    u.timeSec = timeSec;
    u.width = (uint32_t)w;
    u.height = (uint32_t)h;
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
                               int64_t pts_us, float time_sec,
                               const float *left_c2w, const float *left_proj,
                               const float *right_c2w, const float *right_proj) {
    if (!d || !e || !left_c2w || !left_proj || !right_c2w || !right_proj) return -1;
    @autoreleasepool {
        uint32_t idx = d->slotIdx++ % DEMO_POOL_N;
        CVPixelBufferRef pbL = d->pool[0][idx];
        CVPixelBufferRef pbR = d->pool[1][idx];

        demo_uniforms_t uL = pack_uniforms(left_c2w, left_proj, time_sec, d->width, d->height);
        demo_uniforms_t uR = pack_uniforms(right_c2w, right_proj, time_sec, d->width, d->height);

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
        return q72e_submit_nv12_pair(e, pair_id, pts_us, pbL, pbR);
    }
}
