// fov_rtvc_bench.m — Real Apple M1 Max Metal + VideoToolbox hevc.rtvc + VTDecompressionSession
// optical & latency benchmark for OPENCLOUDXR-FOV-v1 (Tier 0 Uniform vs Tier 1 Fixed vs Tier 2 Eye-Tracked).
// Zero mocks: compiles & executes metal/foveated_bgra_nv12.metal on the real Metal GPU,
// encodes at 1792x1792 @ 90 fps 15 Mbps via com.apple.videotoolbox.videoencoder.hevc.rtvc,
// decodes via VTDecompressionSession, unwarps on GPU via foveated_unwarp_bgra, and scores
// fovea / mid-ring / periphery PSNR, SSIM, and edge retention against 2304x2304 ground truth.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <CoreVideo/CoreVideo.h>
#import <CoreVideo/CVMetalTextureCache.h>
#import <CoreMedia/CoreMedia.h>
#import <VideoToolbox/VideoToolbox.h>
#import <mach/mach_time.h>
#import <math.h>
#import <stdio.h>
#import <stdlib.h>

#define REF_W 2304
#define REF_H 2304
#define ENC_W 1792
#define ENC_H 1792
#define NFR 90
#define MOTION_END 45
#define FPS 90

typedef struct {
  float center[2];
  float strength[2];
  uint32_t dstSize[2];
} FovParams;

static mach_timebase_info_data_t gTB;
static double nowMs(void) {
  return (double)(mach_absolute_time() * gTB.numer / gTB.denom) / 1e6;
}
static int cmpD(const void *a, const void *b) {
  double x = *(const double *)a, y = *(const double *)b;
  return (x < y) ? -1 : (x > y);
}
static double pctD(double *a, size_t n, double p) {
  if (!n) return 0;
  qsort(a, n, sizeof(double), cmpD);
  return a[(size_t)(p * (n - 1))];
}

// High-frequency ground-truth 2304x2304 clinical + text + eyelash/strand scene.
static uint32_t hash2(int x, int y) {
  uint32_t h = (uint32_t)(x * 73 + y * 149 + x * y * 31 + (x ^ (y << 3)) * 17);
  h ^= h >> 11; h *= 0x9E3779B1u; h ^= h >> 13;
  return h;
}
static void genRef2304(uint8_t *dst, size_t stride, int f) {
  int still = (f >= MOTION_END);
  int pan = still ? (MOTION_END - 1) * 5 : f * 5;
  for (int y = 0; y < REF_H; y++) {
    uint32_t *row = (uint32_t *)(dst + (size_t)y * stride);
    for (int x = 0; x < REF_W; x++) {
      int sx = x + pan;
      // Smooth warm clinical gradient background
      int r = 42 + ((y * 55) / REF_H) + (int)(12.0 * sin(sx * 0.004));
      int g = 46 + ((y * 52) / REF_H) + (int)(10.0 * sin(y * 0.005));
      int b = 58 + ((x * 40) / REF_W);
      // 1-2px fine hair/eyelash curves across the entire frame (tests optical Nyquist!)
      int lash1 = ((sx + (int)(26.0 * sin(y * 0.025))) % 9) == 0;
      int lash2 = ((y + (int)(18.0 * sin(sx * 0.020))) % 11) == 0;
      if (lash1) { r -= 38; g -= 40; b -= 36; }
      if (lash2) { r += 24; g += 22; b += 20; }
      // Crisp 1px micro-text glyphs + hairline grid everywhere (uniformly distributed so center & off-center are fair)
      if ((x % 32) == 0 || (y % 32) == 0) { r = 105; g = 120; b = 140; }
      int cx = sx / 6, cy = y / 12;
      int gx = sx % 6, gy = y % 12;
      if (gx >= 1 && gx <= 4 && gy >= 2 && gy <= 9) {
        uint32_t h = hash2(cx, cy);
        if ((h >> ((gx + gy * 4) % 24)) & 1u) {
          if ((cy % 5) == 0) { r = 90; g = 238; b = 145; }
          else { r = 238; g = 242; b = 248; }
        }
      }
      // Subtle ±1 LSB parity dither during still hold
      if (still) {
        int d = (((x + y + f) & 1) == 0) ? 1 : -1;
        r += d; g += d; b += d;
      }
      if (r < 0) r = 0; else if (r > 255) r = 255;
      if (g < 0) g = 0; else if (g > 255) g = 255;
      if (b < 0) b = 0; else if (b > 255) b = 255;
      row[x] = 0xFF000000u | ((uint32_t)r << 16) | ((uint32_t)g << 8) | (uint32_t)b; // BGRA little-endian
    }
  }
}

typedef struct {
  CMSampleBufferRef bufs[NFR];
  double encMs[NFR];
  size_t bytes[NFR];
  size_t count;
  double tStart;
  dispatch_semaphore_t sem;
} EncCtx;

static void encCb(void *ref, void *sf, OSStatus st, VTEncodeInfoFlags fl, CMSampleBufferRef sb) {
  (void)sf; (void)fl;
  EncCtx *c = (EncCtx *)ref;
  if (st == noErr && sb && c->count < NFR) {
    size_t i = c->count++;
    CFRetain(sb);
    c->bufs[i] = sb;
    c->bytes[i] = CMSampleBufferGetTotalSampleSize(sb);
    c->encMs[i] = nowMs() - c->tStart;
  }
  dispatch_semaphore_signal(c->sem);
}

typedef struct {
  CVPixelBufferRef outPx;
  int wantIdx;
  dispatch_semaphore_t sem;
} DecCtx;

static void decCb(void *ref, void *sf, OSStatus st, VTDecodeInfoFlags fl,
                  CVImageBufferRef img, CMTime pts, CMTime dur) {
  (void)fl; (void)pts; (void)dur;
  DecCtx *c = (DecCtx *)ref;
  int idx = (int)(intptr_t)sf;
  if (st == noErr && img && idx == c->wantIdx) {
    if (c->outPx) CVPixelBufferRelease(c->outPx);
    c->outPx = (CVPixelBufferRef)CVBufferRetain(img);
  }
  dispatch_semaphore_signal(c->sem);
}

typedef struct {
  double psnr[3]; // 0=fovea (r<=0.20), 1=mid (0.20<r<=0.50), 2=periphery (r>0.50)
  double ssim[3];
  double edgeRet[3];
} RegionMetrics;

static RegionMetrics scoreRegions(CVPixelBufferRef refPx, CVPixelBufferRef testPx, float cx, float cy) {
  RegionMetrics out = {{0}, {0}, {0}};
  CVPixelBufferLockBaseAddress(refPx, kCVPixelBufferLock_ReadOnly);
  CVPixelBufferLockBaseAddress(testPx, kCVPixelBufferLock_ReadOnly);
  const uint8_t *rb = CVPixelBufferGetBaseAddress(refPx);
  const uint8_t *tb = CVPixelBufferGetBaseAddress(testPx);
  size_t rs = CVPixelBufferGetBytesPerRow(refPx);
  size_t ts = CVPixelBufferGetBytesPerRow(testPx);

  double sse[3] = {0}, sX[3] = {0}, sY[3] = {0}, sXX[3] = {0}, sYY[3] = {0}, sXY[3] = {0};
  double eS[3] = {0}, eT[3] = {0};
  long cnt[3] = {0}, scnt[3] = {0};

  for (int y = 0; y < REF_H; y++) {
    const uint32_t *rr = (const uint32_t *)(rb + (size_t)y * rs);
    const uint32_t *tr = (const uint32_t *)(tb + (size_t)y * ts);
    const uint32_t *rrN = (y + 1 < REF_H) ? (const uint32_t *)(rb + (size_t)(y + 1) * rs) : rr;
    const uint32_t *trN = (y + 1 < REF_H) ? (const uint32_t *)(tb + (size_t)(y + 1) * ts) : tr;
    float vy = ((float)y + 0.5f) / (float)REF_H;
    for (int x = 0; x < REF_W; x++) {
      float ux = ((float)x + 0.5f) / (float)REF_W;
      float rdist = hypotf(ux - cx, vy - cy);
      int b = (rdist <= 0.20f) ? 0 : ((rdist <= 0.50f) ? 1 : 2);
      uint32_t rp = rr[x], tp = tr[x];
      int rB = rp & 255, rG = (rp >> 8) & 255, rR = (rp >> 16) & 255;
      int tB = tp & 255, tG = (tp >> 8) & 255, tR = (tp >> 16) & 255;
      int ry = (rR * 77 + rG * 150 + rB * 29) >> 8;
      int ty = (tR * 77 + tG * 150 + tB * 29) >> 8;
      int dd = ry - ty;
      sse[b] += (double)dd * dd;
      cnt[b]++;
      if (((x & 1) == 0) && ((y & 1) == 0)) {
        sX[b] += ry; sY[b] += ty;
        sXX[b] += (double)ry * ry; sYY[b] += (double)ty * ty; sXY[b] += (double)ry * ty;
        scnt[b]++;
        if (x + 1 < REF_W && y + 1 < REF_H) {
          uint32_t rpX = rr[x + 1], rpY = rrN[x];
          uint32_t tpX = tr[x + 1], tpY = trN[x];
          int ryX = (((rpX >> 16) & 255) * 77 + ((rpX >> 8) & 255) * 150 + (rpX & 255) * 29) >> 8;
          int ryY = (((rpY >> 16) & 255) * 77 + ((rpY >> 8) & 255) * 150 + (rpY & 255) * 29) >> 8;
          int tyX = (((tpX >> 16) & 255) * 77 + ((tpX >> 8) & 255) * 150 + (tpX & 255) * 29) >> 8;
          int tyY = (((tpY >> 16) & 255) * 77 + ((tpY >> 8) & 255) * 150 + (tpY & 255) * 29) >> 8;
          eS[b] += abs(ryX - ry) + abs(ryY - ry);
          eT[b] += abs(tyX - ty) + abs(tyY - ty);
        }
      }
    }
  }
  CVPixelBufferUnlockBaseAddress(testPx, kCVPixelBufferLock_ReadOnly);
  CVPixelBufferUnlockBaseAddress(refPx, kCVPixelBufferLock_ReadOnly);

  for (int b = 0; b < 3; b++) {
    double mse = cnt[b] > 0 ? sse[b] / cnt[b] : 0;
    out.psnr[b] = mse > 0 ? 10.0 * log10(65025.0 / mse) : 99.0;
    if (scnt[b] > 0) {
      double mx = sX[b] / scnt[b], my = sY[b] / scnt[b];
      double vx = sXX[b] / scnt[b] - mx * mx, vy = sYY[b] / scnt[b] - my * my;
      double cv = sXY[b] / scnt[b] - mx * my;
      double den = (mx * mx + my * my + 6.5025) * (vx + vy + 58.5225);
      out.ssim[b] = den > 0 ? (2 * mx * my + 6.5025) * (2 * cv + 58.5225) / den : 1.0;
    }
    out.edgeRet[b] = eS[b] > 0 ? eT[b] / eS[b] : 1.0;
  }
  return out;
}

static CVPixelBufferRef makeBGRA(int w, int h) {
  NSDictionary *attrs = @{(id)kCVPixelBufferIOSurfacePropertiesKey: @{}};
  CVPixelBufferRef px = NULL;
  CVPixelBufferCreate(NULL, w, h, kCVPixelFormatType_32BGRA, (__bridge CFDictionaryRef)attrs, &px);
  return px;
}
static CVPixelBufferRef makeNV12(int w, int h) {
  NSDictionary *attrs = @{(id)kCVPixelBufferIOSurfacePropertiesKey: @{}};
  CVPixelBufferRef px = NULL;
  CVPixelBufferCreate(NULL, w, h, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, (__bridge CFDictionaryRef)attrs, &px);
  CVBufferSetAttachment(px, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
  CVBufferSetAttachment(px, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
  CVBufferSetAttachment(px, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
  return px;
}

int main(int argc, char **argv) {
  @autoreleasepool {
    mach_timebase_info(&gTB);
    const char *metalPath = (argc > 1) ? argv[1] : "../metal/foveated_bgra_nv12.metal";
    const char *outJsonPath = (argc > 2) ? argv[2] : "FOV-RTVC-RESULT.json";

    id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
    id<MTLCommandQueue> mq = [dev newCommandQueue];
    CVMetalTextureCacheRef mcache = NULL;
    CVMetalTextureCacheCreate(kCFAllocatorDefault, NULL, dev, NULL, &mcache);

    NSError *err = nil;
    NSString *src = [NSString stringWithContentsOfFile:[NSString stringWithUTF8String:metalPath]
                                              encoding:NSUTF8StringEncoding error:&err];
    if (!src) { fprintf(stderr, "Metal source load failed: %s\n", metalPath); return 2; }
    MTLCompileOptions *opts = [[MTLCompileOptions alloc] init];
    opts.languageVersion = MTLLanguageVersion2_4;
    id<MTLLibrary> lib = [dev newLibraryWithSource:src options:opts error:&err];
    if (!lib) { fprintf(stderr, "Metal compile failed: %s\n", [[err description] UTF8String]); return 2; }
    id<MTLComputePipelineState> pWarp = [dev newComputePipelineStateWithFunction:[lib newFunctionWithName:@"foveated_bgra_to_nv12"] error:&err];
    id<MTLComputePipelineState> pUnwarp = [dev newComputePipelineStateWithFunction:[lib newFunctionWithName:@"foveated_unwarp_bgra"] error:&err];
    if (!pWarp || !pUnwarp) { fprintf(stderr, "Metal pipeline failed\n"); return 2; }

    typedef struct {
      const char *name;
      int preDownscaleTo1792;
      float cx, cy, k;
    } Arm;
    Arm arms[] = {
      {"U0_uniform_1792",        1, 0.50f, 0.50f, 0.00f},
      {"F1a_fixed_k035_1792",    1, 0.50f, 0.50f, 0.35f},
      {"F1b_fixed_k035_2304",    0, 0.50f, 0.50f, 0.35f},
      {"F2_eyetrack_k085_2304",  0, 0.68f, 0.38f, 0.85f},
    };
    int nArms = (int)(sizeof(arms) / sizeof(arms[0]));

    // Pre-generate final still-hold ground truth frame (frame 85) + reusable source buffers
    CVPixelBufferRef refPx = makeBGRA(REF_W, REF_H);
    CVPixelBufferRef src1792 = makeBGRA(ENC_W, ENC_H);
    CVPixelBufferRef nv12Px = makeNV12(ENC_W, ENC_H);
    CVPixelBufferRef unwarpOut = makeBGRA(REF_W, REF_H);

    NSMutableArray *results = [NSMutableArray array];
    for (int ai = 0; ai < nArms; ai++) {
      Arm a = arms[ai];
      EncCtx ectx = {0};
      ectx.sem = dispatch_semaphore_create(0);
      NSDictionary *spec = @{
        (__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: @YES,
        (__bridge NSString *)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: @YES,
        @"EnableLowLatencyRateControl": @YES,
      };
      VTCompressionSessionRef sess = NULL;
      OSStatus cs = VTCompressionSessionCreate(NULL, ENC_W, ENC_H, kCMVideoCodecType_HEVC,
                                               (__bridge CFDictionaryRef)spec, NULL, NULL, encCb, &ectx, &sess);
      if (cs || !sess) { fprintf(stderr, "VT create failed %d\n", (int)cs); return 3; }
      VTSessionSetProperty(sess, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_HEVC_Main_AutoLevel);
      VTSessionSetProperty(sess, kVTCompressionPropertyKey_AverageBitRate, @15000000);
      VTSessionSetProperty(sess, kVTCompressionPropertyKey_ExpectedFrameRate, @90);
      VTSessionSetProperty(sess, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
      VTSessionSetProperty(sess, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
      NSArray *drl = @[@250000, @0.033];
      VTSessionSetProperty(sess, kVTCompressionPropertyKey_DataRateLimits, (__bridge CFTypeRef)drl);
      VTCompressionSessionPrepareToEncodeFrames(sess);

      double warpMs[NFR];
      for (int f = 0; f < NFR; f++) {
        CVPixelBufferLockBaseAddress(refPx, 0);
        genRef2304(CVPixelBufferGetBaseAddress(refPx), CVPixelBufferGetBytesPerRow(refPx), f);
        CVPixelBufferUnlockBaseAddress(refPx, 0);

        CVPixelBufferRef inputForWarp = refPx;
        if (a.preDownscaleTo1792) {
          // Uniform bilinear downsample 2304 -> 1792 using our unwarp kernel with k=0
          FovParams idP = {{0.5f, 0.5f}, {0.0f, 0.0f}, {ENC_W, ENC_H}};
          CVMetalTextureRef tIn = NULL, tOut = NULL;
          CVMetalTextureCacheCreateTextureFromImage(NULL, mcache, refPx, NULL, MTLPixelFormatBGRA8Unorm, REF_W, REF_H, 0, &tIn);
          CVMetalTextureCacheCreateTextureFromImage(NULL, mcache, src1792, NULL, MTLPixelFormatBGRA8Unorm, ENC_W, ENC_H, 0, &tOut);
          id<MTLCommandBuffer> cmd = [mq commandBuffer];
          id<MTLComputeCommandEncoder> enc = [cmd computeCommandEncoder];
          [enc setComputePipelineState:pUnwarp];
          [enc setTexture:CVMetalTextureGetTexture(tIn) atIndex:0];
          [enc setTexture:CVMetalTextureGetTexture(tOut) atIndex:1];
          [enc setBytes:&idP length:sizeof(idP) atIndex:0];
          [enc dispatchThreadgroups:MTLSizeMake((ENC_W+15)/16, (ENC_H+15)/16, 1) threadsPerThreadgroup:MTLSizeMake(16, 16, 1)];
          [enc endEncoding]; [cmd commit]; [cmd waitUntilCompleted];
          CFRelease(tIn); CFRelease(tOut);
          inputForWarp = src1792;
        }

        // Timed fused Metal foveated warp + BT.709 NV12 pass
        double tw0 = nowMs();
        FovParams fp = {{a.cx, a.cy}, {a.k, a.k}, {ENC_W, ENC_H}};
        CVMetalTextureRef tSrc = NULL, tY = NULL, tUV = NULL;
        size_t inW = CVPixelBufferGetWidth(inputForWarp), inH = CVPixelBufferGetHeight(inputForWarp);
        CVMetalTextureCacheCreateTextureFromImage(NULL, mcache, inputForWarp, NULL, MTLPixelFormatBGRA8Unorm, inW, inH, 0, &tSrc);
        CVMetalTextureCacheCreateTextureFromImage(NULL, mcache, nv12Px, NULL, MTLPixelFormatR8Unorm, ENC_W, ENC_H, 0, &tY);
        CVMetalTextureCacheCreateTextureFromImage(NULL, mcache, nv12Px, NULL, MTLPixelFormatRG8Unorm, ENC_W/2, ENC_H/2, 1, &tUV);
        id<MTLCommandBuffer> cmd = [mq commandBuffer];
        id<MTLComputeCommandEncoder> enc = [cmd computeCommandEncoder];
        [enc setComputePipelineState:pWarp];
        [enc setTexture:CVMetalTextureGetTexture(tSrc) atIndex:0];
        [enc setTexture:CVMetalTextureGetTexture(tY) atIndex:1];
        [enc setTexture:CVMetalTextureGetTexture(tUV) atIndex:2];
        [enc setBytes:&fp length:sizeof(fp) atIndex:0];
        [enc dispatchThreadgroups:MTLSizeMake((ENC_W+15)/16, (ENC_H+15)/16, 1) threadsPerThreadgroup:MTLSizeMake(16, 16, 1)];
        [enc endEncoding]; [cmd commit]; [cmd waitUntilCompleted];
        warpMs[f] = nowMs() - tw0;
        CFRelease(tSrc); CFRelease(tY); CFRelease(tUV);

        // Encode via hevc.rtvc + 2-frame BaseFrameQP=26 still-hold pulse at frames 55..56 (matching A3!)
        NSDictionary *fopts = (f == 55 || f == 56) ? @{@"BaseFrameQP": @26} : nil;
        ectx.tStart = nowMs();
        VTCompressionSessionEncodeFrame(sess, nv12Px, CMTimeMake(f, FPS), CMTimeMake(1, FPS),
                                        (__bridge CFDictionaryRef)fopts, NULL, NULL);
        dispatch_semaphore_wait(ectx.sem, DISPATCH_TIME_FOREVER);
      }
      VTCompressionSessionCompleteFrames(sess, kCMTimeInvalid);
      VTCompressionSessionInvalidate(sess);
      CFRelease(sess);

      // Decode up to last available frame (<= 85) via real VTDecompressionSession into 32BGRA
      if (ectx.count == 0) { fprintf(stderr, "Arm %s encoded 0 frames\n", a.name); return 4; }
      int evalFrame = (ectx.count > 85) ? 85 : (int)(ectx.count - 1);
      CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(ectx.bufs[0]);
      NSDictionary *dstAttrs = @{
        (__bridge NSString *)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
        (__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{},
      };
      DecCtx dctx = {0};
      dctx.wantIdx = evalFrame;
      dctx.sem = dispatch_semaphore_create(0);
      VTDecompressionOutputCallbackRecord dcb = {decCb, &dctx};
      VTDecompressionSessionRef dsess = NULL;
      VTDecompressionSessionCreate(NULL, fmt, NULL, (__bridge CFDictionaryRef)dstAttrs, &dcb, &dsess);
      for (int f = 0; f <= evalFrame && f < (int)ectx.count; f++) {
        VTDecompressionSessionDecodeFrame(dsess, ectx.bufs[f], 0, (void *)(intptr_t)f, NULL);
        dispatch_semaphore_wait(dctx.sem, DISPATCH_TIME_FOREVER);
      }
      VTDecompressionSessionWaitForAsynchronousFrames(dsess);
      VTDecompressionSessionInvalidate(dsess);
      CFRelease(dsess);
      if (!dctx.outPx) { fprintf(stderr, "Arm %s decode returned NULL for frame %d (count=%zu)\n", a.name, evalFrame, ectx.count); return 5; }

      CVMetalTextureCacheFlush(mcache, 0);
      // Unwarp decoded 1792x1792 BGRA -> 2304x2304 linear BGRA on GPU (exact Quest shader mirror!)
      FovParams up = {{a.cx, a.cy}, {a.k, a.k}, {ENC_W, ENC_H}};
      CVMetalTextureRef tDec = NULL, tUnw = NULL;
      CVMetalTextureCacheCreateTextureFromImage(NULL, mcache, dctx.outPx, NULL, MTLPixelFormatBGRA8Unorm, ENC_W, ENC_H, 0, &tDec);
      CVMetalTextureCacheCreateTextureFromImage(NULL, mcache, unwarpOut, NULL, MTLPixelFormatBGRA8Unorm, REF_W, REF_H, 0, &tUnw);
      id<MTLCommandBuffer> ucmd = [mq commandBuffer];
      id<MTLComputeCommandEncoder> uenc = [ucmd computeCommandEncoder];
      [uenc setComputePipelineState:pUnwarp];
      [uenc setTexture:CVMetalTextureGetTexture(tDec) atIndex:0];
      [uenc setTexture:CVMetalTextureGetTexture(tUnw) atIndex:1];
      [uenc setBytes:&up length:sizeof(up) atIndex:0];
      [uenc dispatchThreadgroups:MTLSizeMake((REF_W+15)/16, (REF_H+15)/16, 1) threadsPerThreadgroup:MTLSizeMake(16, 16, 1)];
      [uenc endEncoding]; [ucmd commit]; [ucmd waitUntilCompleted];
      CFRelease(tDec); CFRelease(tUnw);

      // Score frame 85 against exact 2304x2304 ground truth around gaze center (a.cx, a.cy)
      CVPixelBufferLockBaseAddress(refPx, 0);
      genRef2304(CVPixelBufferGetBaseAddress(refPx), CVPixelBufferGetBytesPerRow(refPx), evalFrame);
      CVPixelBufferUnlockBaseAddress(refPx, 0);
      RegionMetrics rm = scoreRegions(refPx, unwarpOut, a.cx, a.cy);

      // Compute bitrate & latency stats
      double totBytes = 0;
      double auArr[NFR];
      for (size_t i = 0; i < ectx.count; i++) {
        totBytes += (double)ectx.bytes[i];
        auArr[i] = (double)ectx.bytes[i];
        CFRelease(ectx.bufs[i]);
      }
      if (dctx.outPx) CVPixelBufferRelease(dctx.outPx);
      double meanMbps = (totBytes * 8.0 / 1e6) / ((double)ectx.count / FPS);
      double wP50 = pctD(warpMs, NFR, 0.50), wP95 = pctD(warpMs, NFR, 0.95);
      double eP50 = pctD(ectx.encMs, ectx.count, 0.50), eP95 = pctD(ectx.encMs, ectx.count, 0.95);
      double auP95 = pctD(auArr, ectx.count, 0.95);

      printf("%-22s k=%.2f c=(%.2f,%.2f) | FOVEA PSNR=%5.2f dB SSIM=%.4f edge=%.3f | MID=%5.2f | PERIPH=%5.2f | warp=%.2f/%.2fms enc=%.2f/%.2fms mbps=%.2f\n",
             a.name, a.k, a.cx, a.cy,
             rm.psnr[0], rm.ssim[0], rm.edgeRet[0], rm.psnr[1], rm.psnr[2],
             wP50, wP95, eP50, eP95, meanMbps);

      [results addObject:@{
        @"arm": [NSString stringWithUTF8String:a.name],
        @"preDownscaleTo1792": @(a.preDownscaleTo1792 ? YES : NO),
        @"center": @[@(a.cx), @(a.cy)],
        @"k": @(a.k),
        @"fovealLinearGain": @(1.0 + a.k),
        @"fovealEquivPx": @((int)round(ENC_W * (1.0 + a.k))),
        @"fovea": @{@"psnr_db": @(rm.psnr[0]), @"ssim": @(rm.ssim[0]), @"edge_retention": @(rm.edgeRet[0])},
        @"midRing": @{@"psnr_db": @(rm.psnr[1]), @"ssim": @(rm.ssim[1]), @"edge_retention": @(rm.edgeRet[1])},
        @"periphery": @{@"psnr_db": @(rm.psnr[2]), @"ssim": @(rm.ssim[2]), @"edge_retention": @(rm.edgeRet[2])},
        @"metalWarpMs": @{@"p50": @(wP50), @"p95": @(wP95)},
        @"vtRtvcEncMs": @{@"p50": @(eP50), @"p95": @(eP95)},
        @"auBytesP95": @((long)auP95),
        @"meanMbps": @(meanMbps),
        @"framesEncoded": @(ectx.count),
      }];
    }

    NSDictionary *doc = @{
      @"device": dev.name,
      @"refResolution": @[@(REF_W), @(REF_H)],
      @"encodedResolution": @[@(ENC_W), @(ENC_H)],
      @"fps": @(FPS),
      @"targetMbps": @15,
      @"encoder": @"com.apple.videotoolbox.videoencoder.hevc.rtvc+BaseFrameQP26",
      @"arms": results,
    };
    NSData *jd = [NSJSONSerialization dataWithJSONObject:doc options:NSJSONWritingPrettyPrinted error:&err];
    [jd writeToFile:[NSString stringWithUTF8String:outJsonPath] atomically:YES];
    printf("SAVED: %s\n", outJsonPath);

    CVPixelBufferRelease(refPx); CVPixelBufferRelease(src1792);
    CVPixelBufferRelease(nv12Px); CVPixelBufferRelease(unwarpOut);
    CFRelease(mcache);
  }
  return 0;
}
