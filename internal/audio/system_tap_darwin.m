//go:build darwin

#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreFoundation/CoreFoundation.h>
#import <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <string.h>
#include <stdio.h>
#include <math.h>

#include "sysaudio_ring.h"

#define OCXR_SR 48000

static AudioObjectID gTap = kAudioObjectUnknown;
static AudioObjectID gDev = kAudioObjectUnknown;
static AudioDeviceIOProcID gProc = NULL;
static _Atomic int gOpen = 0;
static ocxr_ring gRing;
static pthread_mutex_t gMu = PTHREAD_MUTEX_INITIALIZER;
static double gDevRate = 48000.0;
static double gFrac = 0.0;
static float gPrevL = 0.0f;
static float gPrevR = 0.0f;

static void setErr(char *b, size_t cap, const char *msg, OSStatus s) {
  if (!b || cap == 0) return;
  if (s != 0) {
    snprintf(b, cap, "%s (OSStatus %d)", msg, (int)s);
  } else {
    snprintf(b, cap, "%s", msg);
  }
}

static inline int16_t f2s(float f) {
  if (f > 1.0f) f = 1.0f;
  if (f < -1.0f) f = -1.0f;
  return (int16_t)lroundf(f * 32767.0f);
}

// Announces a callback of nfr device frames, converted to 48 kHz ring frames.
static inline void beginBurst(uint32_t nfr) {
  ocxr_ring_begin_burst(&gRing, (uint32_t)ceil((double)nfr * (double)OCXR_SR / gDevRate));
}

static inline void pushResampled(float l, float r) {
  if (fabs(gDevRate - (double)OCXR_SR) < 1.0) {
    ocxr_ring_push(&gRing, f2s(l), f2s(r));
    gPrevL = l;
    gPrevR = r;
    return;
  }
  double step = (double)OCXR_SR / gDevRate; // output frames per input frame
  gFrac += step;
  while (gFrac >= 1.0) {
    float t = (float)(1.0 - (gFrac - 1.0) / step);
    if (t < 0.0f) t = 0.0f;
    if (t > 1.0f) t = 1.0f;
    float ol = gPrevL + (l - gPrevL) * t;
    float orr = gPrevR + (r - gPrevR) * t;
    ocxr_ring_push(&gRing, f2s(ol), f2s(orr));
    gFrac -= 1.0;
  }
  gPrevL = l;
  gPrevR = r;
}

static OSStatus TapIOProc(AudioObjectID dev,
                          const AudioTimeStamp *now,
                          const AudioBufferList *inData,
                          const AudioTimeStamp *inTime,
                          AudioBufferList *outData,
                          const AudioTimeStamp *outTime,
                          void *ctx) {
  (void)dev; (void)now; (void)inTime; (void)outData; (void)outTime; (void)ctx;
  if (!inData || inData->mNumberBuffers == 0) return noErr;
  if (inData->mNumberBuffers == 1) {
    const AudioBuffer *b = &inData->mBuffers[0];
    if (!b->mData || b->mDataByteSize == 0) return noErr;
    const float *p = (const float *)b->mData;
    if (b->mNumberChannels >= 2) {
      uint32_t ch = b->mNumberChannels;
      uint32_t nfr = b->mDataByteSize / (ch * (uint32_t)sizeof(float));
      beginBurst(nfr);
      for (uint32_t i = 0; i < nfr; i++) {
        pushResampled(p[i * ch], p[i * ch + 1]);
      }
    } else {
      uint32_t nfr = b->mDataByteSize / (uint32_t)sizeof(float);
      beginBurst(nfr);
      for (uint32_t i = 0; i < nfr; i++) {
        pushResampled(p[i], p[i]);
      }
    }
  } else {
    const float *L = (const float *)inData->mBuffers[0].mData;
    const float *R = (const float *)inData->mBuffers[1].mData;
    if (!L || !R) return noErr;
    uint32_t nL = inData->mBuffers[0].mDataByteSize / (uint32_t)sizeof(float);
    uint32_t nR = inData->mBuffers[1].mDataByteSize / (uint32_t)sizeof(float);
    uint32_t nfr = nL < nR ? nL : nR;
    beginBurst(nfr);
    for (uint32_t i = 0; i < nfr; i++) {
      pushResampled(L[i], R[i]);
    }
  }
  return noErr;
}

static void teardownLocked(void) {
  atomic_store_explicit(&gOpen, 0, memory_order_release);
  if (gDev != kAudioObjectUnknown && gProc != NULL) {
    AudioDeviceStop(gDev, gProc);
    AudioDeviceDestroyIOProcID(gDev, gProc);
  }
  gProc = NULL;
  if (gDev != kAudioObjectUnknown) {
    AudioHardwareDestroyAggregateDevice(gDev);
    gDev = kAudioObjectUnknown;
  }
  if (gTap != kAudioObjectUnknown) {
    if (@available(macOS 14.2, *)) {
      AudioHardwareDestroyProcessTap(gTap);
    }
    gTap = kAudioObjectUnknown;
  }
  gFrac = 0.0;
  gPrevL = 0.0f;
  gPrevR = 0.0f;
}

int ocxr_sysaudio_open(char *errBuf, size_t errCap) {
  int rc = -1;
  OSStatus s = noErr;
  pthread_mutex_lock(&gMu);
  @autoreleasepool {
    if (gDev != kAudioObjectUnknown) {
      rc = 0;
      goto done;
    }
    if (@available(macOS 14.2, *)) {
      CATapDescription *desc = [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:@[]];
      if (!desc) {
        setErr(errBuf, errCap, "CATapDescription allocation failed", 0);
        goto done;
      }
      desc.name = @"opencloudxr-system-tap";
      desc.muteBehavior = CATapUnmuted;
      NSString *tapUID = desc.UUID.UUIDString;

      s = AudioHardwareCreateProcessTap(desc, &gTap);
      if (s != noErr || gTap == kAudioObjectUnknown) {
        gTap = kAudioObjectUnknown;
        setErr(errBuf, errCap, "AudioHardwareCreateProcessTap failed (grant System Audio Recording permission in System Settings)", s);
        goto done;
      }

      NSDictionary *subTap = @{
        @kAudioSubTapUIDKey: tapUID,
        @kAudioSubTapDriftCompensationKey: @YES,
      };
      NSDictionary *agg = @{
        @kAudioAggregateDeviceNameKey: @"opencloudxr System Tap",
        @kAudioAggregateDeviceUIDKey: [NSString stringWithFormat:@"com.simnova.opencloudxr.tap.%@", tapUID],
        @kAudioAggregateDeviceIsPrivateKey: @YES,
        @kAudioAggregateDeviceIsStackedKey: @NO,
        @kAudioAggregateDeviceTapAutoStartKey: @YES,
        @kAudioAggregateDeviceTapListKey: @[subTap],
      };

      s = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)agg, &gDev);
      if (s != noErr || gDev == kAudioObjectUnknown) {
        gDev = kAudioObjectUnknown;
        setErr(errBuf, errCap, "AudioHardwareCreateAggregateDevice failed", s);
        teardownLocked();
        goto done;
      }

      AudioObjectPropertyAddress pa = {
        kAudioDevicePropertyNominalSampleRate,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain,
      };
      Float64 rate = 48000.0;
      UInt32 sz = sizeof(rate);
      if (AudioObjectGetPropertyData(gDev, &pa, 0, NULL, &sz, &rate) == noErr &&
          rate >= 8000.0 && rate <= 192000.0) {
        gDevRate = rate;
      } else {
        gDevRate = 48000.0;
      }

      s = AudioDeviceCreateIOProcID(gDev, TapIOProc, NULL, &gProc);
      if (s != noErr) {
        setErr(errBuf, errCap, "AudioDeviceCreateIOProcID failed", s);
        teardownLocked();
        goto done;
      }
      // Reset here, not in teardown, where a last read may still be running.
      ocxr_ring_reset(&gRing, 0);
      s = AudioDeviceStart(gDev, gProc);
      if (s != noErr) {
        setErr(errBuf, errCap, "AudioDeviceStart failed", s);
        teardownLocked();
        goto done;
      }
      atomic_store_explicit(&gOpen, 1, memory_order_release);
      rc = 0;
    } else {
      setErr(errBuf, errCap, "macOS CoreAudio Process Tap requires macOS 14.2 or newer", 0);
    }
  done:;
  }
  pthread_mutex_unlock(&gMu);
  return rc;
}

// Reads 480 stereo frames (960 interleaved int16 samples = 10 ms @ 48 kHz).
// Skips ahead when the backlog exceeds the bound in sysaudio_ring.h.
// Returns 0 if a full 10 ms frame was read, 1 if zero-padded underrun, -1 if closed.
int ocxr_sysaudio_read_10ms(int16_t *dst960) {
  if (!dst960 || atomic_load_explicit(&gOpen, memory_order_acquire) == 0) return -1;
  return ocxr_ring_read_10ms(&gRing, dst960);
}

void ocxr_sysaudio_close(void) {
  pthread_mutex_lock(&gMu);
  teardownLocked();
  pthread_mutex_unlock(&gMu);
}

int ocxr_sysaudio_samplerate(void) {
  return atomic_load_explicit(&gOpen, memory_order_acquire) ? OCXR_SR : 0;
}
