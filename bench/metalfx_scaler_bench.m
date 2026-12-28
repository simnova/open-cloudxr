// metalfx_scaler_bench.m - GPU cost of the MetalFX scalers alone, per stereo
// pair (one scaler per eye), without any scene rendering. Compare the result
// with the fragment time that a lower render resolution saves.
//
// clang -fobjc-arc -O2 -mmacosx-version-min=14.0 -framework Foundation \
//   -framework Metal -framework MetalFX bench/metalfx_scaler_bench.m -o build/metalfx_scaler_bench
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <MetalFX/MetalFX.h>

enum { OUT = 1792, WARMUP = 30, PAIRS = 180 };

static id<MTLTexture> make_tex(id<MTLDevice> dev, MTLPixelFormat fmt, int size, MTLTextureUsage usage) {
    MTLTextureDescriptor *d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:fmt
                                                                                width:(NSUInteger)size height:(NSUInteger)size mipmapped:NO];
    d.storageMode = MTLStorageModePrivate;
    d.usage = usage | MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
    return [dev newTextureWithDescriptor:d];
}

static void clear_tex(id<MTLCommandBuffer> cb, id<MTLTexture> color, id<MTLTexture> depth) {
    MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
    if (color) {
        rp.colorAttachments[0].texture = color;
        rp.colorAttachments[0].loadAction = MTLLoadActionClear;
        rp.colorAttachments[0].storeAction = MTLStoreActionStore;
    }
    if (depth) {
        rp.depthAttachment.texture = depth;
        rp.depthAttachment.loadAction = MTLLoadActionClear;
        rp.depthAttachment.clearDepth = 0.5;
        rp.depthAttachment.storeAction = MTLStoreActionStore;
    }
    [[cb renderCommandEncoderWithDescriptor:rp] endEncoding];
}

static int cmp_double(const void *a, const void *b) {
    double x = *(const double *)a, y = *(const double *)b;
    return (x > y) - (x < y);
}

static int run_case(id<MTLDevice> dev, id<MTLCommandQueue> q, BOOL temporal, int in, BOOL paced) {
    id<MTLFXSpatialScaler> sp[2];
    id<MTLFXTemporalScaler> tp[2];
    id<MTLCommandBuffer> init = [q commandBuffer];
    for (int e = 0; e < 2; e++) {
        if (temporal) {
            MTLFXTemporalScalerDescriptor *d = [[MTLFXTemporalScalerDescriptor alloc] init];
            d.colorTextureFormat = d.outputTextureFormat = MTLPixelFormatRGBA16Float;
            d.depthTextureFormat = MTLPixelFormatDepth32Float;
            d.motionTextureFormat = MTLPixelFormatRG16Float;
            d.inputWidth = d.inputHeight = (NSUInteger)in;
            d.outputWidth = d.outputHeight = OUT;
            d.autoExposureEnabled = NO;
            tp[e] = [d newTemporalScalerWithDevice:dev];
            if (!tp[e]) return -1;
            tp[e].colorTexture = make_tex(dev, MTLPixelFormatRGBA16Float, in, tp[e].colorTextureUsage);
            tp[e].depthTexture = make_tex(dev, MTLPixelFormatDepth32Float, in, tp[e].depthTextureUsage);
            tp[e].motionTexture = make_tex(dev, MTLPixelFormatRG16Float, in, tp[e].motionTextureUsage);
            tp[e].outputTexture = make_tex(dev, MTLPixelFormatRGBA16Float, OUT, tp[e].outputTextureUsage);
            clear_tex(init, tp[e].colorTexture, tp[e].depthTexture);
            clear_tex(init, tp[e].motionTexture, nil);
        } else {
            MTLFXSpatialScalerDescriptor *d = [[MTLFXSpatialScalerDescriptor alloc] init];
            d.colorTextureFormat = d.outputTextureFormat = MTLPixelFormatRGBA16Float;
            d.inputWidth = d.inputHeight = (NSUInteger)in;
            d.outputWidth = d.outputHeight = OUT;
            d.colorProcessingMode = MTLFXSpatialScalerColorProcessingModeHDR;
            sp[e] = [d newSpatialScalerWithDevice:dev];
            if (!sp[e]) return -1;
            sp[e].colorTexture = make_tex(dev, MTLPixelFormatRGBA16Float, in, sp[e].colorTextureUsage);
            sp[e].outputTexture = make_tex(dev, MTLPixelFormatRGBA16Float, OUT, sp[e].outputTextureUsage);
            clear_tex(init, sp[e].colorTexture, nil);
        }
    }
    [init commit];
    [init waitUntilCompleted];

    static double ms[PAIRS];
    double next = CFAbsoluteTimeGetCurrent();
    for (int i = 0; i < WARMUP + PAIRS; i++) {
        @autoreleasepool {
            double sum = 0;
            for (int e = 0; e < 2; e++) {
                id<MTLCommandBuffer> cb = [q commandBuffer];
                if (temporal) {
                    tp[e].reset = (i == 0);
                    tp[e].jitterOffsetX = (float)(i & 1) * 0.5f - 0.25f;
                    tp[e].jitterOffsetY = (float)((i >> 1) & 1) * 0.5f - 0.25f;
                    [tp[e] encodeToCommandBuffer:cb];
                } else {
                    [sp[e] encodeToCommandBuffer:cb];
                }
                [cb commit];
                [cb waitUntilCompleted];
                if (cb.status != MTLCommandBufferStatusCompleted) return -2;
                sum += (cb.GPUEndTime - cb.GPUStartTime) * 1000.0;
            }
            if (i >= WARMUP) ms[i - WARMUP] = sum;
        }
        if (paced) {
            next += 1.0 / 90.0;
            double wait = next - CFAbsoluteTimeGetCurrent();
            if (wait > 0) [NSThread sleepForTimeInterval:wait];
        }
    }
    qsort(ms, PAIRS, sizeof(ms[0]), cmp_double);
    printf("%-8s %4d->%d paced=%d  GPU ms/pair: min=%.2f p50=%.2f p95=%.2f\n",
           temporal ? "temporal" : "spatial", in, OUT, paced, ms[0], ms[PAIRS / 2], ms[PAIRS * 95 / 100]);
    return 0;
}

int main(void) {
    @autoreleasepool {
        id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
        if (!dev || ![MTLFXTemporalScalerDescriptor supportsDevice:dev] || ![MTLFXSpatialScalerDescriptor supportsDevice:dev]) {
            fprintf(stderr, "MetalFX unavailable\n");
            return 1;
        }
        id<MTLCommandQueue> q = [dev newCommandQueue];
        printf("device: %s\n", dev.name.UTF8String);
        const int inputs[2] = { 1202, 896 };
        for (int paced = 1; paced >= 0; paced--)
            for (int i = 0; i < 2; i++)
                for (int temporal = 0; temporal < 2; temporal++)
                    if (run_case(dev, q, temporal, inputs[i], paced) != 0) {
                        fprintf(stderr, "case failed: temporal=%d input=%d\n", temporal, inputs[i]);
                        return 1;
                    }
    }
    return 0;
}
