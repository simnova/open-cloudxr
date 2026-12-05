// hw_probe.m — Apple Silicon hardware capability prober for OPENCLOUDXR-v1.
//
// Probes via sysctl (brand string, CPU counts, memsize), IORegistry
// gpu-core-count (best-effort), MTLCreateSystemDefaultDevice (name,
// recommendedMaxWorkingSetSize, unified memory, Apple7/8/9 family),
// VTCopyVideoEncoderList, a throwaway 1792x1792 HEVC capability session
// (low-latency rate control, BaseFrameQP, Min/Max QP, LTR, AllowOpenGOP),
// a ~2 s dual-session Media Engine topology test (second-session p50 >
// 1.5x first-session p50 => single_engine_sbs, else dual_engine_parallel),
// and NSProcessInfo thermalState.
//
// Emits deterministic JSON (CapabilityProfile): sorted keys, fixed field
// order, no timestamps. Usage: ./hw_probe [output.json] (stdout if omitted).
//
// Build: clang -O2 -fobjc-arc -o hw_probe hw_probe.m -framework Foundation \
//   -framework Metal -framework VideoToolbox -framework CoreMedia \
//   -framework CoreVideo -framework IOKit
//
// NOTE on refcons: a VTCompressionSession output-callback refcon must be a
// stable object pointer. Never pass the address of a __block variable: when
// a block is copied to the heap the __block storage moves and the captured
// address goes stale (observed as a SIGSEGV inside VT's async emit path).
// This probe passes the dispatch_semaphore_t object itself as the refcon and
// keeps per-arm latency arrays as ordinary ARC locals captured by the
// dispatch blocks.

#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <VideoToolbox/VideoToolbox.h>
#import <CoreMedia/CoreMedia.h>
#import <sys/sysctl.h>
#import <IOKit/IOKitLib.h>
#import <dispatch/dispatch.h>
#import <math.h>
#import <string.h>

// ---------------------------------------------------------------- sysctl ---

static NSString *SysctlString(const char *name) {
    char buf[256];
    size_t len = sizeof(buf);
    if (sysctlbyname(name, buf, &len, NULL, 0) != 0) return nil;
    // len includes the NUL; guard against a full buffer without one.
    if (len >= sizeof(buf)) len = sizeof(buf) - 1;
    buf[len] = '\0';
    // sysctl strings report len including NUL; trim it.
    size_t slen = strlen(buf);
    return [[NSString alloc] initWithBytes:buf length:slen encoding:NSUTF8StringEncoding];
}

static NSNumber *SysctlNumber(const char *name) {
    uint64_t v = 0;
    size_t len = sizeof(v);
    if (sysctlbyname(name, &v, &len, NULL, 0) != 0) return nil;
    if (len == 4) return @((uint32_t)v);
    return @(v);
}

// ------------------------------------------------------------- IORegistry ---

// Best-effort gpu-core-count from the AGX accelerator node. Returns nil when
// absent (older OS / changed topology); the chip name remains authoritative.
static NSNumber *GPUCoreCount(void) {
    NSNumber *out = nil;
    io_iterator_t it = IO_OBJECT_NULL;
    // "AGXAccelerator" is the Apple Silicon GPU accelerator service name.
    if (IOServiceGetMatchingServices(kIOMainPortDefault,
            IOServiceMatching("AGXAccelerator"), &it) != KERN_SUCCESS) {
        return nil;
    }
    io_service_t svc = IOIteratorNext(it);
    if (svc != IO_OBJECT_NULL) {
        CFTypeRef v = IORegistryEntryCreateCFProperty(svc,
            CFSTR("gpu-core-count"), kCFAllocatorDefault, 0);
        if (v != NULL) {
            if (CFGetTypeID(v) == CFNumberGetTypeID()) out = (__bridge NSNumber *)v;
            CFRelease(v);
        }
        IOObjectRelease(svc);
    }
    IOObjectRelease(it);
    return out;
}

// ------------------------------------------------------------------ Metal ---

static NSDictionary *ProbeMetal(void) {
    id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
    if (dev == nil) return @{@"present": @NO};
    NSInteger family = 0; // highest Apple GPU family reported
#if defined(MTLGPUFamilyApple9)
    if (@available(macOS 15.0, *)) {
        if ([dev supportsFamily:MTLGPUFamilyApple9]) family = 9;
    }
#endif
    if (family == 0) {
        if ([dev supportsFamily:MTLGPUFamilyApple8]) family = 8;
        else if ([dev supportsFamily:MTLGPUFamilyApple7]) family = 7;
    }
    return @{
        @"present": @YES,
        @"name": dev.name ?: @"unknown",
        @"registryID": @([dev registryID]),
        @"recommendedMaxWorkingSetSize_bytes": @([dev recommendedMaxWorkingSetSize]),
        @"hasUnifiedMemory": @([dev hasUnifiedMemory]),
        @"appleFamily": @(family),
        @"gpuCoreCount": GPUCoreCount() ?: [NSNull null],
    };
}

// --------------------------------------------------------------- encoders ---

static NSArray *ProbeEncoders(void) {
    CFArrayRef list = NULL;
    if (VTCopyVideoEncoderList(NULL, &list) != noErr || list == NULL) return @[];
    NSMutableArray *out = [NSMutableArray array];
    for (NSDictionary *dd in (__bridge NSArray *)list) {
        NSString *codec = @"?";
        CFTypeRef ct = (__bridge CFTypeRef)(dd[(__bridge NSString *)kVTVideoEncoderList_CodecType]);
        if (ct != NULL && CFGetTypeID(ct) == CFNumberGetTypeID()) {
            int32_t fourcc = 0;
            if (CFNumberGetValue((CFNumberRef)ct, kCFNumberSInt32Type, &fourcc) && fourcc != 0) {
                char s[5] = {(char)(fourcc >> 24), (char)(fourcc >> 16), (char)(fourcc >> 8), (char)fourcc, 0};
                codec = [NSString stringWithUTF8String:s] ?: @"?";
            } else {
                codec = [NSString stringWithFormat:@"#%@", (__bridge id)ct];
            }
        }
        [out addObject:@{
            @"codecType": codec,
            @"encoderID": dd[(__bridge NSString *)kVTVideoEncoderList_EncoderID] ?: @"?",
            @"displayName": dd[(__bridge NSString *)kVTVideoEncoderList_DisplayName] ?: @"?",
        }];
    }
    CFRelease(list);
    // Sort by encoderID for determinism.
    return [out sortedArrayUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
        return [a[@"encoderID"] compare:b[@"encoderID"]];
    }];
}

// ------------------------------------------------------- session helpers ---

static VTCompressionSessionRef MakeHEVC1792(void *cbRefcon, OSStatus *createStatus);
static VTCompressionSessionRef MakeHEVC1792LLRC(void *cbRefcon, BOOL llrc, OSStatus *createStatus);

static OSStatus TrySet(VTCompressionSessionRef s, CFStringRef key, CFTypeRef val) {
    return VTSessionSetProperty(s, key, val);
}

static NSDictionary *TryCopy(VTCompressionSessionRef s, CFStringRef key) {
    CFTypeRef v = NULL;
    OSStatus st = VTSessionCopyProperty(s, key, kCFAllocatorDefault, &v);
    id obj = nil;
    if (st == noErr && v != NULL) {
        // Only bridge plist-safe scalars; anything else becomes its description.
        if (CFGetTypeID(v) == CFNumberGetTypeID() || CFGetTypeID(v) == CFBooleanGetTypeID() ||
            CFGetTypeID(v) == CFStringGetTypeID()) {
            obj = (__bridge id)v;
        } else {
            obj = [NSString stringWithFormat:@"%@", (__bridge id)v];
        }
        CFRelease(v);
    }
    return @{@"status": @(st), @"value": obj ?: [NSNull null]};
}

// The output-callback refcon is the per-arm dispatch_semaphore_t object.
// EncodeFrame requires a non-NULL output callback (NULL => kVTParameterErr).
static void EncodeCB(void *refcon, void *sourceFrame, OSStatus status,
                     VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
    (void)sourceFrame; (void)flags; (void)sample; (void)status;
    dispatch_semaphore_t sem = (__bridge dispatch_semaphore_t)refcon;
    dispatch_semaphore_signal(sem);
}

static VTCompressionSessionRef MakeHEVC1792LLRC(void *cbRefcon, BOOL llrc, OSStatus *createStatus) {
    // Low-latency hardware encoder specification (Chromium rtvc path analogue)
    // when llrc is YES; plain RequireHardware otherwise (production pipe config).
    NSDictionary *spec = llrc ? @{
        (__bridge NSString *)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: @YES,
        (__bridge NSString *)kVTVideoEncoderSpecification_EnableLowLatencyRateControl: @YES,
    } : @{
        (__bridge NSString *)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: @YES,
    };
    VTCompressionSessionRef s = NULL;
    VTCompressionOutputCallback cb = (cbRefcon != NULL) ? EncodeCB : NULL;
    OSStatus st = VTCompressionSessionCreate(NULL, 1792, 1792,
        kCMVideoCodecType_HEVC, (__bridge CFDictionaryRef)spec,
        NULL, NULL, cb, cbRefcon, &s);
    if (createStatus) *createStatus = st;
    if (st != noErr || s == NULL) return NULL;
    VTSessionSetProperty(s, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
    VTSessionSetProperty(s, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
    VTSessionSetProperty(s, kVTCompressionPropertyKey_AllowOpenGOP, kCFBooleanFalse);
    VTSessionSetProperty(s, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFTypeRef)@(90));
    VTSessionSetProperty(s, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFTypeRef)@(15000000));
    VTSessionSetProperty(s, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFTypeRef)@(16200));
    VTSessionSetProperty(s, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, (__bridge CFTypeRef)@(180));
    VTCompressionSessionPrepareToEncodeFrames(s);
    return s;
}

static VTCompressionSessionRef MakeHEVC1792(void *cbRefcon, OSStatus *createStatus) {
    return MakeHEVC1792LLRC(cbRefcon, YES, createStatus); // capability probe uses LLRC
}

static NSDictionary *ProbeHEVC1792(void) {
    OSStatus cs = 0;
    VTCompressionSessionRef s = MakeHEVC1792(NULL, &cs);
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    d[@"create_status"] = @(cs);
    if (s == NULL) {
        d[@"available"] = @NO;
        return d;
    }
    d[@"available"] = @YES;
    d[@"usingHardwareAcceleratedVideoEncoder"] = TryCopy(s, CFSTR("UsingHardwareAcceleratedVideoEncoder"));
    d[@"allowOpenGOP_false_status"] = @(TrySet(s, CFSTR("AllowOpenGOP"), kCFBooleanFalse));
    d[@"allowFrameReordering_false_status"] = @(TrySet(s, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse));
    d[@"maxAllowedFrameQP_set28_status"] = @(TrySet(s, CFSTR("MaxAllowedFrameQP"), (__bridge CFTypeRef)@(28)));
    d[@"minAllowedFrameQP_set8_status"] = @(TrySet(s, CFSTR("MinAllowedFrameQP"), (__bridge CFTypeRef)@(8)));
    d[@"supportsBaseFrameQP"] = TryCopy(s, CFSTR("SupportsBaseFrameQP"));
    d[@"enableLTR_setTrue_status"] = @(TrySet(s, CFSTR("EnableLTR"), kCFBooleanTrue));
    d[@"baseLayerFrameRateFraction"] = TryCopy(s, CFSTR("BaseLayerFrameRateFraction"));
    d[@"spatialAdaptiveQPLevel"] = TryCopy(s, CFSTR("SpatialAdaptiveQPLevel"));
    VTCompressionSessionInvalidate(s);
    CFRelease(s);
    return d;
}

// ------------------------------------------------------------ topology test ---

static CVPixelBufferRef Black1792(void) {
    CVPixelBufferRef pb = NULL;
    NSDictionary *attrs = @{
        (__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{},
    };
    if (CVPixelBufferCreate(NULL, 1792, 1792,
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            (__bridge CFDictionaryRef)attrs, &pb) != kCVReturnSuccess) return NULL;
    CVPixelBufferLockBaseAddress(pb, 0);
    size_t h0 = CVPixelBufferGetHeightOfPlane(pb, 0);
    memset(CVPixelBufferGetBaseAddressOfPlane(pb, 0), 0,
        CVPixelBufferGetBytesPerRowOfPlane(pb, 0) * h0);
    size_t h1 = CVPixelBufferGetHeightOfPlane(pb, 1);
    memset(CVPixelBufferGetBaseAddressOfPlane(pb, 1), 128,
        CVPixelBufferGetBytesPerRowOfPlane(pb, 1) * h1);
    CVPixelBufferUnlockBaseAddress(pb, 0);
    return pb;
}

static double P50(NSArray<NSNumber *> *a) {
    if (a.count == 0) return -1;
    NSArray *s = [a sortedArrayUsingSelector:@selector(compare:)];
    return [s[s.count / 2] doubleValue];
}

static double Round3(double x) { return round(x * 1000) / 1000; }

// Encode nFrames sequentially on s, waiting per frame; append per-frame
// call-to-callback latency (ms) into lat. firstErr records the first
// EncodeFrame OSStatus (0 when all accepted); a 5 s callback timeout records
// -2 and aborts so a wedged encoder cannot hang the probe. The refcon bound
// at session creation is the sem object; lat is touched only by the issuing
// thread, so no cross-thread struct sharing is involved.
static void RunBurst(VTCompressionSessionRef s, CVPixelBufferRef pb, int nFrames,
                     dispatch_semaphore_t sem, NSMutableArray<NSNumber *> *lat,
                     OSStatus *firstErr) {
    for (int i = 0; i < nFrames; i++) {
        CMTime pts = CMTimeMake(i, 90);
        NSDate *t0 = [NSDate date];
        OSStatus st = VTCompressionSessionEncodeFrame(s, pb, pts,
            kCMTimeInvalid, NULL, NULL, NULL);
        if (st != noErr) {
            if (*firstErr == 0) *firstErr = st;
            break;
        }
        if (dispatch_semaphore_wait(sem,
                dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC))) != 0) {
            if (*firstErr == 0) *firstErr = -2;
            break;
        }
        [lat addObject:@([[NSDate date] timeIntervalSinceDate:t0] * 1000.0)];
    }
    VTCompressionSessionCompleteFrames(s, kCMTimeInvalid);
}

// One topology arm for one encoder spec: solo burst, then a dual-session
// concurrent burst. Returns solo/dual p50s and the contention ratio.
static NSDictionary *TopologyArm(BOOL llrc, int kFrames) {
    // Solo: one live session (creation binds semA as callback refcon).
    dispatch_semaphore_t semA = dispatch_semaphore_create(0);
    NSMutableArray<NSNumber *> *latA = [NSMutableArray array];
    OSStatus cs1 = 0;
    VTCompressionSessionRef s1 = MakeHEVC1792LLRC((__bridge void *)semA, llrc, &cs1);
    if (s1 == NULL) return @{@"verdict": @"unknown", @"create_status": @(cs1)};
    CVPixelBufferRef pb1 = Black1792();

    OSStatus errA = 0;
    RunBurst(s1, pb1, kFrames, semA, latA, &errA);
    double p50A = P50(latA);
    VTCompressionSessionInvalidate(s1);
    CFRelease(s1);

    // Dual: two fresh live sessions (each bound to its own sem object),
    // issued concurrently on two queues with independent pixel buffers.
    dispatch_semaphore_t semB1 = dispatch_semaphore_create(0);
    dispatch_semaphore_t semB2 = dispatch_semaphore_create(0);
    NSMutableArray<NSNumber *> *latB1 = [NSMutableArray array];
    NSMutableArray<NSNumber *> *latB2 = [NSMutableArray array];
    OSStatus csB1 = 0, csB2 = 0;
    VTCompressionSessionRef sB1 = MakeHEVC1792LLRC((__bridge void *)semB1, llrc, &csB1);
    VTCompressionSessionRef sB2 = MakeHEVC1792LLRC((__bridge void *)semB2, llrc, &csB2);
    CVPixelBufferRef pb2 = Black1792();
    NSDictionary *out;
    if (sB1 == NULL || sB2 == NULL || pb1 == NULL || pb2 == NULL) {
        out = @{@"verdict": @"unknown",
                @"solo_p50_ms": @(Round3(p50A)),
                @"solo_encode_status": @(errA),
                @"solo_frames": @(latA.count),
                @"second_create_status": @(csB2)};
        if (sB1) { VTCompressionSessionInvalidate(sB1); CFRelease(sB1); }
        if (sB2) { VTCompressionSessionInvalidate(sB2); CFRelease(sB2); }
    } else {
        dispatch_group_t g = dispatch_group_create();
        __block OSStatus errB1 = 0, errB2 = 0;
        dispatch_group_async(g, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            RunBurst(sB1, pb1, kFrames, semB1, latB1, &errB1);
        });
        dispatch_group_async(g, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            RunBurst(sB2, pb2, kFrames, semB2, latB2, &errB2);
        });
        dispatch_group_wait(g, DISPATCH_TIME_FOREVER);
        double p50B1 = P50(latB1), p50B2 = P50(latB2);
        double p50B = p50B2; // the *second* session is the contention probe
        double ratio = (p50A > 0) ? p50B / p50A : -1;
        NSString *verdict = (ratio > 1.5) ? @"single_engine_sbs" : @"dual_engine_parallel";
        out = @{
            @"verdict": verdict,
            @"solo_p50_ms": @(Round3(p50A)),
            @"solo_encode_status": @(errA),
            @"solo_frames": @(latA.count),
            @"dual_first_p50_ms": @(Round3(p50B1)),
            @"dual_first_encode_status": @(errB1),
            @"dual_first_frames": @(latB1.count),
            @"dual_second_p50_ms": @(Round3(p50B)),
            @"dual_second_encode_status": @(errB2),
            @"dual_second_frames": @(latB2.count),
            @"ratio_second_vs_solo": @(Round3(ratio)),
        };
        VTCompressionSessionInvalidate(sB1);
        CFRelease(sB1);
        VTCompressionSessionInvalidate(sB2);
        CFRelease(sB2);
    }
    if (pb1) CVPixelBufferRelease(pb1);
    if (pb2) CVPixelBufferRelease(pb2);
    return out;
}

static NSDictionary *ProbeTopology(void) {
    const int kFrames = 90; // ~1 s of 90 fps issue per arm
    // LLRC (rtvc) arm first, then the plain production-pipe arm. The
    // top-level verdict follows the plain arm; the LLRC arm selects the
    // BaseFrameQP refresh path, which may serialize on one engine.
    NSDictionary *llrc = TopologyArm(YES, kFrames);
    NSDictionary *plain = TopologyArm(NO, kFrames);
    NSString *verdict = plain[@"verdict"];
    if (![verdict isKindOfClass:[NSString class]]) verdict = @"unknown";
    return @{
        @"verdict": verdict,
        @"framesPerPhase": @(kFrames),
        @"width": @1792, @"height": @1792, @"codec": @"hevc",
        @"llrc": llrc,
        @"plain": plain,
    };
}

// ------------------------------------------------------------------- main ---

static NSString *ThermalName(NSProcessInfoThermalState s) {
    switch (s) {
        case NSProcessInfoThermalStateNominal: return @"nominal";
        case NSProcessInfoThermalStateFair: return @"fair";
        case NSProcessInfoThermalStateSerious: return @"serious";
        case NSProcessInfoThermalStateCritical: return @"critical";
        default: return @"unknown";
    }
}

char *cloudxr_hw_probe_json(void) {
    @autoreleasepool {
        NSNumber *ncpu = SysctlNumber("hw.ncpu") ?: @0;
        NSNumber *mem = SysctlNumber("hw.memsize") ?: @0;
        NSDictionary *profile = @{
            @"device": @{
                @"brand_string": SysctlString("machdep.cpu.brand_string") ?: @"unknown",
                @"ncpu": ncpu,
                @"perflevel0_physicalcpu": SysctlNumber("hw.perflevel0.physicalcpu") ?: [NSNull null],
                @"perflevel1_physicalcpu": SysctlNumber("hw.perflevel1.physicalcpu") ?: [NSNull null],
                @"memsize_bytes": mem,
                @"memsize_gb": @([mem unsignedLongLongValue] / 1000000000ULL),
            },
            @"gpu": ProbeMetal(),
            @"encoders": ProbeEncoders(),
            @"hevc1792": ProbeHEVC1792(),
            @"topology": ProbeTopology(),
            @"thermal": @{
                @"state": @([[NSProcessInfo processInfo] thermalState]),
                @"stateName": ThermalName([[NSProcessInfo processInfo] thermalState]),
            },
        };
        NSError *err = nil;
        NSData *json = [NSJSONSerialization dataWithJSONObject:profile
            options:NSJSONWritingSortedKeys | NSJSONWritingPrettyPrinted error:&err];
        if (json == nil) {
            return NULL;
        }
        char *out = (char *)malloc(json.length + 1);
        if (!out) return NULL;
        memcpy(out, json.bytes, json.length);
        out[json.length] = '\0';
        return out;
    }
}
