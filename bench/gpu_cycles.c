// gpu_cycles.c - mean active GPU megacycles per second, system-wide, from
// IOReport P-state residency (private API, diagnostics only, no root needed).
// Unlike milliseconds, cycles stay comparable when macOS changes the GPU clock.
// The clock table is for M1 Max (ioreg pmgr voltage-states9).
//
// clang -O2 bench/gpu_cycles.c -framework CoreFoundation -lIOReport -o build/gpu_cycles
// ./build/gpu_cycles <seconds>
#include <CoreFoundation/CoreFoundation.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef struct IOReportSubscription *IOReportSubscriptionRef;
CFMutableDictionaryRef IOReportCopyChannelsInGroup(CFStringRef, CFStringRef, uint64_t, uint64_t, uint64_t);
IOReportSubscriptionRef IOReportCreateSubscription(void *, CFMutableDictionaryRef, CFMutableDictionaryRef *, uint64_t, CFTypeRef);
CFDictionaryRef IOReportCreateSamples(IOReportSubscriptionRef, CFMutableDictionaryRef, CFTypeRef);
CFDictionaryRef IOReportCreateSamplesDelta(CFDictionaryRef, CFDictionaryRef, CFTypeRef);
int IOReportStateGetCount(CFDictionaryRef);
CFStringRef IOReportStateGetNameForIndex(CFDictionaryRef, int);
int64_t IOReportStateGetResidency(CFDictionaryRef, int);
CFStringRef IOReportChannelGetChannelName(CFDictionaryRef);

int main(int argc, char **argv) {
    static const double mhz[7] = { 0, 388.8, 486.0, 648.0, 777.6, 972.0, 1296.0 }; // P1..P6
    double seconds = argc > 1 ? atof(argv[1]) : 3.0;
    char brand[64] = "";
    FILE *p = popen("/usr/sbin/sysctl -n machdep.cpu.brand_string", "r");
    if (p) {
        if (!fgets(brand, sizeof(brand), p)) brand[0] = 0;
        pclose(p);
    }
    if (strncmp(brand, "Apple M1 Max", 12) != 0 || !(seconds > 0)) {
        fprintf(stderr, "needs an Apple M1 Max and a positive duration\n");
        return 1;
    }
    CFMutableDictionaryRef chans = IOReportCopyChannelsInGroup(CFSTR("GPU Stats"), CFSTR("GPU Performance States"), 0, 0, 0);
    CFMutableDictionaryRef subbed = NULL;
    IOReportSubscriptionRef sub = chans ? IOReportCreateSubscription(NULL, chans, &subbed, 0, NULL) : NULL;
    if (!sub) return 1;
    CFDictionaryRef a = IOReportCreateSamples(sub, subbed, NULL);
    usleep((useconds_t)(seconds * 1e6));
    CFDictionaryRef b = IOReportCreateSamples(sub, subbed, NULL);
    CFArrayRef list = CFDictionaryGetValue(IOReportCreateSamplesDelta(a, b, NULL), CFSTR("IOReportChannels"));
    for (CFIndex i = 0; list && i < CFArrayGetCount(list); i++) {
        CFDictionaryRef ch = CFArrayGetValueAtIndex(list, i);
        if (CFStringCompare(IOReportChannelGetChannelName(ch), CFSTR("GPUPH"), 0) != kCFCompareEqualTo) continue;
        double total = 0, sum = 0;
        for (int s = 0; s < IOReportStateGetCount(ch); s++) {
            char name[16] = "";
            CFStringGetCString(IOReportStateGetNameForIndex(ch, s), name, sizeof(name), kCFStringEncodingUTF8);
            double r = (double)IOReportStateGetResidency(ch, s);
            int ps = name[0] == 'P' ? atoi(name + 1) : 0;
            total += r;
            if (ps >= 1 && ps <= 6) sum += r * mhz[ps];
        }
        if (total > 0) {
            printf("%.1f\n", sum / total);
            return 0;
        }
    }
    return 1;
}
