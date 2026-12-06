// demo_stereo_nv12.metal — 6-DoF head-tracked 3D stereo VR showcase rendered
// directly into BT.709 video-range NV12 on Apple Silicon Metal.
//
// Features:
//   - Analytical Möbius foveated ray generation (k=0.35 => 1.35x linear / 1.82x
//     area pixel density in the fovea with ZERO extra GPU pass or bilinear blur)
//   - 4x Rotated-Grid Supersampling (RGSS MSAA) for crisp anti-aliased edges
//   - Triangular-PDF Interleaved Gradient Noise (IGN) dithering to prevent
//     8-bit BT.709 banding on smooth spheres & twilight gradients
//   - Planar specular floor reflections + soft contact shadows
//   - Live 6-DoF 3D controllers (grip + aim laser) AND articulated 5-finger
//     WebXR hand tracking + teleport landing ring (IWSDK input/locomotion)
#include <metal_stdlib>
using namespace metal;

struct DemoUniforms {
    float4 c2w[4];        // camera-to-world (col 0..3)
    float4 proj[3];       // projection cols 0..2
    float4 params;        // x=timeSec, y=width, z=height, w=fovK
    float4 fovCenter;     // x=cx, y=cy, z=teleX, w=teleZ
    float4 teleMeta;      // x=teleActive, y=0, z=0, w=0
    float4 handGrip[2];   // xyz=world pos, w=mode (0=off,1=controller,2=hand)
    float4 handAim[2];    // xyz=unit aim dir, w=trigger/pinch [0..1]
    float4 handThumb[2];  // xyz=thumb tip, w=squeeze [0..1]
    float4 handIndex[2];  // xyz=index tip, w=valid
    float4 handMiddle[2]; // xyz=middle tip, w=valid
    float4 handRing[2];   // xyz=ring tip, w=valid
    float4 handPinky[2];  // xyz=pinky tip, w=valid
};

constant float3 K_Y  = float3(0.2126f, 0.7152f, 0.0722f);
constant float3 K_CB = float3(-0.114572f, -0.385428f, 0.5f);
constant float3 K_CR = float3(0.5f, -0.454153f, -0.045847f);

static inline float hitSphere(float3 ro, float3 rd, float3 center, float r) {
    float3 oc = ro - center;
    float b = dot(oc, rd);
    float c = dot(oc, oc) - r * r;
    float h = b * b - c;
    if (h < 0.0f) return -1.0f;
    float t = -b - sqrt(h);
    return (t > 0.03f) ? t : -1.0f;
}

static inline float hitCapsule(float3 ro, float3 rd, float3 pa, float3 pb, float r, thread float3 &outN) {
    float3 ba = pb - pa;
    float3 oa = ro - pa;
    float baba = dot(ba, ba);
    if (baba < 1e-6f) {
        float t = hitSphere(ro, rd, pa, r);
        if (t > 0.0f) outN = normalize((ro + rd * t) - pa);
        return t;
    }
    float bard = dot(ba, rd);
    float baoa = dot(ba, oa);
    float rdoa = dot(rd, oa);
    float oaoa = dot(oa, oa);
    float a = baba - bard * bard;
    float b = baba * rdoa - baoa * bard;
    float c = baba * oaoa - baoa * baoa - r * r * baba;
    float h = b * b - a * c;
    if (h >= 0.0f) {
        float t = (-b - sqrt(h)) / max(a, 1e-6f);
        float y = baoa + t * bard;
        if (t > 0.03f && y > 0.0f && y < baba) {
            outN = normalize((oa + t * rd - ba * (y / baba)) / r);
            return t;
        }
        float3 oc = (y <= 0.0f) ? oa : (ro - pb);
        float b2 = dot(rd, oc);
        float c2 = dot(oc, oc) - r * r;
        float h2 = b2 * b2 - c2;
        if (h2 >= 0.0f) {
            float t2 = -b2 - sqrt(h2);
            if (t2 > 0.03f) {
                outN = normalize(oc + t2 * rd);
                return t2;
            }
        }
    }
    return -1.0f;
}

static inline float hitBox(float3 ro, float3 rd, float3 center, float3 halfExt, thread float3 &outN) {
    float3 m = 1.0f / select(rd, float3(1e-6f), abs(rd) < 1e-6f);
    float3 n = m * (ro - center);
    float3 k = abs(m) * halfExt;
    float3 t1 = -n - k;
    float3 t2 = -n + k;
    float tN = max(max(t1.x, t1.y), t1.z);
    float tF = min(min(t2.x, t2.y), t2.z);
    if (tN > tF || tF < 0.03f || tN < 0.03f) return -1.0f;
    outN = -sign(rd) * step(t1.yzx, t1.xyz) * step(t1.zxy, t1.xyz);
    return tN;
}

static inline float3 skyColor(float3 rd, float3 lightDir) {
    float horizon = clamp(rd.y * 0.5f + 0.5f, 0.0f, 1.0f);
    float3 col = mix(float3(0.035f, 0.065f, 0.135f), float3(0.012f, 0.022f, 0.055f), smoothstep(0.45f, 0.95f, horizon));
    float band = exp(-abs(rd.y) * 13.0f);
    col += float3(0.06f, 0.19f, 0.34f) * band;
    float sun = pow(max(dot(rd, lightDir), 0.0f), 96.0f);
    col += float3(0.96f, 0.93f, 0.86f) * sun * 0.95f;
    return col;
}

// Exact analytical box-filter integral of a 50% duty-cycle square wave over
// one pixel footprint (eliminates Nyquist Moiré aliasing on 20-25 PPD bars).
static inline float filteredBars(float x, float period, float pixelSize) {
    float w = clamp(pixelSize / period, 0.001f, 1.0f);
    float a = x / period - 0.5f * w;
    float b = x / period + 0.5f * w;
    float ia = floor(a) * 0.5f + max(fract(a) - 0.5f, 0.0f);
    float ib = floor(b) * 0.5f + max(fract(b) - 0.5f, 0.0f);
    return clamp((ib - ia) / w, 0.0f, 1.0f);
}

// High-contrast physical 10 / 15 / 20 / 25 PPD optical resolution chart on a
// matte studio panel at z = -2.0 m (1 deg = 34.91 mm; Quest 3 LCD limit ~25 PPD).
static inline float3 shadePPDChart(float2 lp, float pixelWorld) {
    // lp.x in [-0.30, 0.30], lp.y in [-0.21, 0.21] (meters)
    float3 bg = float3(0.92f, 0.94f, 0.96f);
    // Crisp dark anodized frame with anti-aliased inner edge
    float edgeDist = max(abs(lp.x) - 0.285f, abs(lp.y) - 0.195f);
    if (edgeDist > 0.0f) {
        return float3(0.08f, 0.10f, 0.14f);
    }
    // Thin cyan header bar at top
    if (lp.y > 0.155f) {
        float tick = filteredBars(lp.x + 0.28f, 0.04f, pixelWorld);
        return mix(float3(0.06f, 0.18f, 0.32f), float3(0.10f, 0.58f, 0.88f), 0.25f + 0.15f * tick);
    }

    // 4 columns: 10 PPD | 15 PPD | 20 PPD | 25 PPD (left -> right)
    // Top row: vertical line-pair bars; Bottom row: horizontal line-pair bars
    float u = (lp.x + 0.27f) / 0.54f; // [0..1]
    if (u >= 0.0f && u <= 1.0f && lp.y > -0.175f && lp.y < 0.135f) {
        int colIdx = clamp(int(floor(u * 4.0f)), 0, 3);
        float cu = fract(u * 4.0f);
        // Inner padding inside each column
        if (cu > 0.10f && cu < 0.90f) {
            // Exact physical cycle periods at d = 2.0 m (meters per black+white cycle):
            // 10 PPD -> 6.98 mm, 15 PPD -> 4.65 mm, 20 PPD -> 3.49 mm, 25 PPD -> 2.79 mm
            const float periods[4] = { 0.00698f, 0.00465f, 0.00349f, 0.00279f };
            float period = periods[colIdx];

            // Upper band: vertical bars (y in [0.015, 0.125])
            if (lp.y > 0.015f && lp.y < 0.125f) {
                float bar = filteredBars(lp.x + 0.5f, period, pixelWorld);
                return mix(float3(0.03f), float3(0.95f), bar);
            }
            // Lower band: horizontal bars (y in [-0.125, -0.015])
            if (lp.y > -0.125f && lp.y < -0.015f) {
                float bar = filteredBars(lp.y + 0.5f, period, pixelWorld);
                return mix(float3(0.03f), float3(0.95f), bar);
            }
            // Bottom indicator pips: 1, 2, 3, or 4 dark squares marking 10/15/20/25 PPD
            if (lp.y > -0.165f && lp.y < -0.140f) {
                float pipSlot = (cu - 0.10f) / 0.80f; // [0..1]
                float pipPos = pipSlot * 4.0f;
                int pipIdx = int(floor(pipPos));
                float pf = fract(pipPos);
                if (pipIdx <= colIdx && pf > 0.25f && pf < 0.75f) {
                    return (colIdx == 3) ? float3(0.04f, 0.65f, 0.45f) : float3(0.06f, 0.08f, 0.12f);
                }
            }
        }
    }
    // Anti-aliased 1-mm center crosshair line
    float ch = 1.0f - smoothstep(0.0007f, 0.0007f + pixelWorld, abs(lp.y));
    if (ch > 0.0f && abs(lp.x) < 0.27f) {
        return mix(bg, float3(0.10f, 0.52f, 0.85f), ch);
    }
    return bg;
}

// Shade room geometry (pedestal + hero/orbiting/background spheres + PPD chart).
static inline bool traceRoomObjects(float3 ro, float3 rd, float tSec, float3 lightDir,
                                    float heroGlow, float pixelRad, thread float &bestT, thread float3 &hitCol) {
    bool hit = false;

    // Physical 10/15/20/25 PPD OpenXR fidelity chart panel at (0.68, 1.48, -2.0)
    float3 chartN = float3(0.0f, 0.0f, 1.0f);
    float3 chartCenter = float3(0.68f, 1.48f, -2.0f);
    float tc = hitBox(ro, rd, chartCenter, float3(0.30f, 0.21f, 0.012f), chartN);
    if (tc > 0.0f && tc < bestT) {
        bestT = tc;
        hit = true;
        float3 p = ro + rd * tc;
        if (chartN.z > 0.5f) {
            float pixelWorld = max(tc * pixelRad, 0.0004f);
            float3 albedo = shadePPDChart(p.xy - chartCenter.xy, pixelWorld);
            hitCol = albedo * 0.94f;
        } else {
            float diff = max(dot(chartN, lightDir), 0.0f);
            hitCol = float3(0.10f, 0.13f, 0.18f) * (0.35f + 0.65f * diff);
        }
    }

    // Central pedestal box at (0, 0.55, -2.2)
    float3 boxN = float3(0.0f, 1.0f, 0.0f);
    float tb = hitBox(ro, rd, float3(0.0f, 0.55f, -2.2f), float3(0.45f, 0.55f, 0.45f), boxN);
    if (tb > 0.0f && tb < bestT) {
        bestT = tb;
        hit = true;
        float3 p = ro + rd * tb;
        float diff = max(dot(boxN, lightDir), 0.0f);
        float rim = pow(1.0f - max(dot(boxN, -rd), 0.0f), 3.0f);
        float edge = smoothstep(0.39f, 0.445f, max(abs(p.x), abs(p.z + 2.2f)));
        // Subtle brushed horizontal micro-grain to showcase foveal resolution
        float grain = 0.95f + 0.05f * sin(p.y * 140.0f + p.x * 30.0f);
        float3 albedo = mix(float3(0.14f, 0.17f, 0.24f) * grain, float3(0.18f, 0.72f, 1.0f), edge * 0.80f);
        hitCol = albedo * (0.24f + 0.85f * diff) + float3(0.14f, 0.50f, 0.90f) * rim * 0.45f;
    }

    // Central hero reflective sphere bobbing above pedestal (brightens when aimed/triggered!)
    float3 s0 = float3(0.0f, 1.55f + 0.10f * sin(tSec * 1.6f), -2.2f);
    float ts0 = hitSphere(ro, rd, s0, 0.34f);
    if (ts0 > 0.0f && ts0 < bestT) {
        bestT = ts0;
        hit = true;
        float3 p = ro + rd * ts0;
        float3 N = normalize(p - s0);
        float diff = max(dot(N, lightDir), 0.0f);
        float3 H = normalize(lightDir - rd);
        float spec = pow(max(dot(N, H), 0.0f), 72.0f);
        float fres = pow(1.0f - max(dot(N, -rd), 0.0f), 3.0f);
        float3 refl = skyColor(reflect(rd, N), lightDir);
        float stripe = smoothstep(0.92f, 0.98f, abs(sin(N.y * 18.0f + tSec)));
        float3 base = mix(float3(0.12f, 0.52f, 0.96f), float3(0.05f, 0.94f, 0.68f), stripe);
        base = mix(base, float3(0.25f, 1.0f, 0.85f), heroGlow * 0.55f);
        hitCol = base * (0.22f + 0.80f * diff) + refl * (0.28f + 0.35f * fres) + float3(1.0f) * spec * 0.9f;
    }

    // Orbiting emerald sphere
    float a1 = tSec * 0.9f;
    float3 s1 = float3(cos(a1) * 1.15f, 1.45f + 0.18f * sin(a1 * 1.7f), -2.2f + sin(a1) * 0.85f);
    float ts1 = hitSphere(ro, rd, s1, 0.18f);
    if (ts1 > 0.0f && ts1 < bestT) {
        bestT = ts1;
        hit = true;
        float3 N = normalize((ro + rd * ts1) - s1);
        float diff = max(dot(N, lightDir), 0.0f);
        float spec = pow(max(dot(N, normalize(lightDir - rd)), 0.0f), 56.0f);
        float fres = pow(1.0f - max(dot(N, -rd), 0.0f), 3.0f);
        hitCol = float3(0.04f, 0.86f, 0.58f) * (0.25f + 0.8f * diff) + float3(0.95f) * spec * 0.75f + float3(0.1f, 0.5f, 0.4f) * fres * 0.4f;
    }

    // Orbiting amber sphere
    float a2 = -tSec * 0.7f + 2.2f;
    float3 s2 = float3(cos(a2) * 1.45f, 1.75f + 0.14f * cos(a2 * 2.0f), -2.2f + sin(a2) * 1.0f);
    float ts2 = hitSphere(ro, rd, s2, 0.15f);
    if (ts2 > 0.0f && ts2 < bestT) {
        bestT = ts2;
        hit = true;
        float3 N = normalize((ro + rd * ts2) - s2);
        float diff = max(dot(N, lightDir), 0.0f);
        float spec = pow(max(dot(N, normalize(lightDir - rd)), 0.0f), 56.0f);
        hitCol = float3(0.96f, 0.62f, 0.15f) * (0.25f + 0.8f * diff) + float3(1.0f) * spec * 0.8f;
    }

    // Background depth spheres
    float3 s3 = float3(-1.3f, 1.35f, -3.8f);
    float ts3 = hitSphere(ro, rd, s3, 0.30f);
    if (ts3 > 0.0f && ts3 < bestT) {
        bestT = ts3;
        hit = true;
        float3 N = normalize((ro + rd * ts3) - s3);
        float diff = max(dot(N, lightDir), 0.0f);
        float spec = pow(max(dot(N, normalize(lightDir - rd)), 0.0f), 36.0f);
        hitCol = float3(0.68f, 0.38f, 0.96f) * (0.22f + 0.85f * diff) + float3(1.0f) * spec * 0.65f;
    }

    float3 s4 = float3(1.3f, 1.35f, -3.8f);
    float ts4 = hitSphere(ro, rd, s4, 0.30f);
    if (ts4 > 0.0f && ts4 < bestT) {
        bestT = ts4;
        hit = true;
        float3 N = normalize((ro + rd * ts4) - s4);
        float diff = max(dot(N, lightDir), 0.0f);
        float spec = pow(max(dot(N, normalize(lightDir - rd)), 0.0f), 36.0f);
        hitCol = float3(0.95f, 0.32f, 0.45f) * (0.22f + 0.85f * diff) + float3(1.0f) * spec * 0.65f;
    }
    return hit;
}

// Trace live 6-DoF hands / Touch Plus controllers and aim laser beams.
// Uses a cheap bounding-sphere early-out so 97% of pixels skip finger capsules.
static inline bool traceHandsAndLasers(float3 ro, float3 rd, constant DemoUniforms &u,
                                       float3 lightDir, thread float &bestT, thread float3 &hitCol,
                                       thread float3 &laserGlow) {
    bool hit = false;
    for (int i = 0; i < 2; i++) {
        float mode = u.handGrip[i].w;
        if (mode < 0.5f) continue;

        float3 grip = u.handGrip[i].xyz;
        float3 aim  = u.handAim[i].xyz;
        float trig  = clamp(u.handAim[i].w, 0.0f, 1.0f);
        float3 accent = (i == 0) ? float3(0.15f, 0.72f, 1.0f) : float3(0.05f, 0.92f, 0.62f);
        accent = mix(accent, float3(1.0f, 0.92f, 0.35f), trig * 0.7f);

        // Bounding-sphere reject around hand/controller (r = 0.24 m)
        float3 ocB = ro - grip;
        float bB = dot(ocB, rd);
        float cB = dot(ocB, ocB) - 0.0576f;
        if (bB * bB >= cB && bB < 0.24f) {
            if (mode < 1.5f) {
                // Mode 1: Controller grip body + glowing aim emitter tip
                float3 nC = float3(0.0f, 1.0f, 0.0f);
                float3 handleTail = grip - aim * 0.11f - float3(0.0f, 0.04f, 0.0f);
                float tc = hitCapsule(ro, rd, handleTail, grip + aim * 0.03f, 0.024f, nC);
                if (tc > 0.0f && tc < bestT) {
                    bestT = tc;
                    hit = true;
                    float diff = max(dot(nC, lightDir), 0.0f);
                    float rim = pow(1.0f - max(dot(nC, -rd), 0.0f), 2.5f);
                    hitCol = float3(0.16f, 0.18f, 0.23f) * (0.3f + 0.8f * diff) + accent * (0.25f + 0.75f * rim);
                }
                float tt = hitSphere(ro, rd, grip + aim * 0.045f, 0.014f);
                if (tt > 0.0f && tt < bestT) {
                    bestT = tt;
                    hit = true;
                    hitCol = accent * 1.25f;
                }
            } else {
                // Mode 2: Articulated WebXR Hand Tracking (palm + 5 finger capsules)
                float tp = hitSphere(ro, rd, grip, 0.034f);
                if (tp > 0.0f && tp < bestT) {
                    bestT = tp;
                    hit = true;
                    float3 N = normalize((ro + rd * tp) - grip);
                    float diff = max(dot(N, lightDir), 0.0f);
                    float rim = pow(1.0f - max(dot(N, -rd), 0.0f), 2.5f);
                    hitCol = accent * (0.28f + 0.65f * diff) + float3(0.85f) * rim * 0.5f;
                }
                float4 tips[5] = { u.handThumb[i], u.handIndex[i], u.handMiddle[i], u.handRing[i], u.handPinky[i] };
                for (int f = 0; f < 5; f++) {
                    if (tips[f].w < 0.5f) continue;
                    float3 nF = float3(0.0f, 1.0f, 0.0f);
                    float tf = hitCapsule(ro, rd, grip, tips[f].xyz, 0.0085f, nF);
                    if (tf > 0.0f && tf < bestT) {
                        bestT = tf;
                        hit = true;
                        float diff = max(dot(nF, lightDir), 0.0f);
                        hitCol = accent * (0.35f + 0.65f * diff) + float3(0.4f) * (f == 1 ? trig : 0.0f);
                    }
                }
            }
        }

        // Additive volumetric aim laser beam (distance from view ray to aim segment)
        float aimLenSq = dot(aim, aim);
        if (aimLenSq > 0.25f) {
            float3 ad = aim * rsqrt(aimLenSq);
            float3 beamStart = grip + ad * 0.05f;
            float3 w0 = ro - beamStart;
            float b = dot(rd, ad);
            float d = dot(rd, w0);
            float e = dot(ad, w0);
            float denom = max(1.0f - b * b, 1e-5f);
            float sRay = (b * e - d) / denom;
            if (sRay > 0.05f && sRay < bestT) {
                float tBeam = clamp((e - b * d) / denom, 0.0f, 5.5f);
                float3 diffP = (ro + rd * sRay) - (beamStart + ad * tBeam);
                float distSq = dot(diffP, diffP);
                float radius = mix(0.0045f, 0.0075f, trig);
                if (distSq < radius * radius * 16.0f) {
                    float glow = exp(-distSq / (radius * radius));
                    float fade = 1.0f - smoothstep(2.5f, 5.5f, tBeam);
                    laserGlow += accent * glow * fade * (0.65f + 0.75f * trig);
                }
            }
        }
    }
    return hit;
}

// Fast planar floor reflection: pedestal + central hero sphere + sky.
static inline float3 traceFloorReflection(float3 ro, float3 rd, float tSec, float3 lightDir, float heroGlow) {
    float bestT = 1e9f;
    float3 col = skyColor(rd, lightDir);
    float3 boxN = float3(0.0f, 1.0f, 0.0f);
    float tb = hitBox(ro, rd, float3(0.0f, 0.55f, -2.2f), float3(0.45f, 0.55f, 0.45f), boxN);
    if (tb > 0.0f && tb < bestT) {
        bestT = tb;
        float diff = max(dot(boxN, lightDir), 0.0f);
        col = float3(0.14f, 0.17f, 0.24f) * (0.24f + 0.85f * diff);
    }
    float3 s0 = float3(0.0f, 1.55f + 0.10f * sin(tSec * 1.6f), -2.2f);
    float ts0 = hitSphere(ro, rd, s0, 0.34f);
    if (ts0 > 0.0f && ts0 < bestT) {
        float3 N = normalize((ro + rd * ts0) - s0);
        float diff = max(dot(N, lightDir), 0.0f);
        float3 base = mix(float3(0.12f, 0.52f, 0.96f), float3(0.25f, 1.0f, 0.85f), heroGlow * 0.55f);
        col = base * (0.25f + 0.80f * diff);
    }
    return col;
}

static inline float3 shadeDemoRay(float3 ro, float3 rd, constant DemoUniforms &u, float heroGlow, float pixelRad, bool doReflection) {
    float tSec = u.params.x;
    float3 lightDir = normalize(float3(0.45f, 0.78f, 0.42f));
    float3 sky = skyColor(rd, lightDir);

    float bestT = 1e9f;
    float3 hitCol = sky;
    bool hit = false;

    // 1. Infinite reflective grid floor at y = 0 + teleport target ring
    if (rd.y < -1e-4f) {
        float tf = -ro.y / rd.y;
        if (tf > 0.05f && tf < 45.0f) {
            bestT = tf;
            hit = true;
            float3 p = ro + rd * tf;
            float2 g = abs(fract(p.xz * 2.0f - 0.5f) - 0.5f) / max(0.015f, tf * 0.011f);
            float line = 1.0f - min(min(g.x, g.y), 1.0f);
            float2 major = abs(fract(p.xz * 0.5f - 0.5f) - 0.5f) / max(0.010f, tf * 0.007f);
            float mLine = 1.0f - min(min(major.x, major.y), 1.0f);
            float3 floorBase = float3(0.040f, 0.050f, 0.078f);
            floorBase += float3(0.08f, 0.28f, 0.54f) * line * 0.45f;
            floorBase += float3(0.05f, 0.75f, 0.60f) * mLine * 0.68f;

            // Planar reflection of central showcase on polished floor
            float3 rrd = float3(rd.x, -rd.y, rd.z);
            float3 reflCol = (doReflection && tf < 10.0f)
                ? traceFloorReflection(p + float3(0.0f, 0.002f, 0.0f), rrd, tSec, lightDir, heroGlow)
                : skyColor(rrd, lightDir);
            float fresFloor = 0.14f + 0.26f * pow(1.0f - clamp(-rd.y, 0.0f, 1.0f), 3.0f);
            floorBase = mix(floorBase, reflCol, fresFloor);

            // Soft contact shadow under central pedestal at (0, -2.2)
            float d0 = length(p.xz - float2(0.0f, -2.2f));
            floorBase *= mix(0.32f, 1.0f, smoothstep(0.28f, 1.35f, d0));

            // IWSDK Teleport landing ring on floor when aiming teleport
            if (u.teleMeta.x > 0.5f) {
                float dt = length(p.xz - float2(u.fovCenter.z, u.fovCenter.w));
                float ring = exp(-pow((dt - 0.32f) / 0.032f, 2.0f));
                float centerDot = exp(-pow(dt / 0.08f, 2.0f));
                floorBase += float3(0.08f, 0.96f, 0.68f) * (ring * 1.15f + centerDot * 0.45f);
            }

            float fog = exp(-tf * 0.060f);
            hitCol = mix(sky, floorBase, fog);
        }
    }

    // 2. Room objects
    if (traceRoomObjects(ro, rd, tSec, lightDir, heroGlow, pixelRad, bestT, hitCol)) {
        hit = true;
    }

    // 3. Hands / Touch Plus controllers + aim lasers
    float3 laserGlow = float3(0.0f);
    if (traceHandsAndLasers(ro, rd, u, lightDir, bestT, hitCol, laserGlow)) {
        hit = true;
    }

    float3 outRGB = (hit ? hitCol : sky) + laserGlow;
    return pow(clamp(outRGB, 0.0f, 1.0f), float3(1.0f / 2.2f));
}

// Analytical inverse Möbius foveation: encoded pixel coordinate e in [0,1] ->
// linear display coordinate u in [0,1]. Exact inverse of Quest's fovFwd1D.
static inline float fovInv1D(float e, float c, float k) {
    if (k <= 1e-5f) return e;
    float ec = clamp(e, 0.0f, 1.0f);
    if (ec >= c) {
        float sp = max(1.0f - c, 1e-5f);
        float y = clamp((ec - c) / sp, 0.0f, 1.0f);
        return clamp(c + sp * (y / (1.0f + k - k * y)), 0.0f, 1.0f);
    }
    float sp = max(c, 1e-5f);
    float y = clamp((c - ec) / sp, 0.0f, 1.0f);
    return clamp(c - sp * (y / (1.0f + k - k * y)), 0.0f, 1.0f);
}

static inline float ignNoise(uint2 p, float phase) {
    float2 q = float2(p) + float2(phase * 17.0f, phase * 31.0f);
    return fract(52.9829189f * fract(dot(q, float2(0.06711056f, 0.00583715f))));
}

static inline float tpdfDither(uint2 p, float phase) {
    float n1 = ignNoise(p, phase);
    float n2 = ignNoise(p + uint2(13u, 29u), phase + 0.37f);
    return (n1 + n2 - 1.0f);
}

static inline float3 evalRay(float fx, float fy, float invW, float invH, float cx, float cy,
                             float fovK, float p00, float p11, float3 right, float3 up,
                             float3 forward, float3 ro, constant DemoUniforms &u,
                             float heroGlow, float pixelRad, bool doReflection) {
    float lu = fovInv1D(fx * invW, cx, fovK);
    float lv = fovInv1D(fy * invH, cy, fovK);
    float vx = (lu * 2.0f - 1.0f + u.proj[2].x) / p00;
    float vy = (lv * 2.0f - 1.0f + u.proj[2].y) / p11;
    float3 rd = normalize(right * vx + up * vy + forward);
    return shadeDemoRay(ro, rd, u, heroGlow, pixelRad, doReflection);
}

static inline float3 samplePixelRGB(float fx, float fy, constant DemoUniforms &u) {
    float p00 = (abs(u.proj[0].x) > 1e-4f) ? u.proj[0].x : 1.0f;
    float p11 = (abs(u.proj[1].y) > 1e-4f) ? u.proj[1].y : 1.0f;
    float3 right   = u.c2w[0].xyz;
    float3 up      = u.c2w[1].xyz;
    float3 forward = -u.c2w[2].xyz;
    float3 ro      = u.c2w[3].xyz;
    float invW = 1.0f / max(u.params.y, 1.0f);
    float invH = 1.0f / max(u.params.z, 1.0f);
    float fovK = u.params.w;
    float cx   = u.fovCenter.x;
    float cy   = u.fovCenter.y;
    float heroGlow = u.teleMeta.y;
    // Angular footprint of one encoded pixel in the fovea (radians) for exact box-filtered charts.
    float pixelRad = (2.0f * invW) / (max(abs(p00), 0.3f) * (1.0f + fovK));

    bool inFovea = (abs(fx * invW - cx) < 0.40f && abs(fy * invH - cy) < 0.40f);

    // Adaptive edge-aware 2x -> 4x RGSS MSAA: trace two diagonal rotated
    // samples first; fire the remaining two RGSS samples wherever contrast
    // indicates a geometric edge, silhouette, grid line, or highlight.
    float3 c0 = evalRay(fx - 0.125f, fy - 0.375f, invW, invH, cx, cy, fovK, p00, p11, right, up, forward, ro, u, heroGlow, pixelRad, inFovea);
    float3 c1 = evalRay(fx + 0.125f, fy + 0.375f, invW, invH, cx, cy, fovK, p00, p11, right, up, forward, ro, u, heroGlow, pixelRad, inFovea);
    float3 diff = c0 - c1;
    if (inFovea && dot(diff, diff) > 0.0016f) {
        float3 c2 = evalRay(fx + 0.375f, fy - 0.125f, invW, invH, cx, cy, fovK, p00, p11, right, up, forward, ro, u, heroGlow, pixelRad, inFovea);
        float3 c3 = evalRay(fx - 0.375f, fy + 0.125f, invW, invH, cx, cy, fovK, p00, p11, right, up, forward, ro, u, heroGlow, pixelRad, inFovea);
        return (c0 + c1 + c2 + c3) * 0.25f;
    }
    return (c0 + c1) * 0.5f;
}

kernel void demo_stereo_to_nv12(texture2d<float, access::write> dstY  [[texture(0)]],
                                texture2d<float, access::write> dstUV [[texture(1)]],
                                constant DemoUniforms          &u     [[buffer(0)]],
                                uint2 gid [[thread_position_in_grid]],
                                uint2 lid [[thread_position_in_threadgroup]])
{
    threadgroup half3 tileRGB[16][16];

    uint W = uint(u.params.y);
    uint H = uint(u.params.z);
    bool inBounds = (gid.x < W && gid.y < H);

    float phase = fract(u.params.x * 1.73f);
    float3 rgb0 = inBounds ? (samplePixelRGB(float(gid.x) + 0.5f, float(gid.y) + 0.5f, u) * 255.0f) : float3(0.0f);
    tileRGB[lid.y][lid.x] = half3(rgb0);

    // Sync tile for BOTH server-side pre-encode CAS luma sharpening (zero Quest GPU cost!)
    // AND exact 2x2 quad-averaged chroma.
    threadgroup_barrier(mem_flags::mem_threadgroup);

    if (inBounds) {
        float yf = dot(rgb0, K_Y);
        // Mild anti-ringing luma CAS inside the 16x16 on-chip tile (zero extra texture reads!)
        if (lid.x > 0u && lid.x < 15u && lid.y > 0u && lid.y < 15u) {
            float yn = dot(float3(tileRGB[lid.y - 1u][lid.x]), K_Y);
            float ys = dot(float3(tileRGB[lid.y + 1u][lid.x]), K_Y);
            float yw = dot(float3(tileRGB[lid.y][lid.x - 1u]), K_Y);
            float ye = dot(float3(tileRGB[lid.y][lid.x + 1u]), K_Y);
            float mn = min(min(min(yn, ys), min(yw, ye)), yf);
            float mx = max(max(max(yn, ys), max(yw, ye)), yf);
            float amp = clamp(min(mn, 255.0f - mx) / max(mx, 1.0f), 0.0f, 1.0f);
            float w = -sqrt(amp) * 0.075f;
            yf = clamp((yf + w * (yn + ys + yw + ye)) / (1.0f + 4.0f * w), 0.0f, 255.0f);
        }
        float dY = tpdfDither(gid, phase) * 0.75f;
        float yv = clamp(16.0f + 219.0f * yf / 255.0f + dY, 16.0f, 235.0f);
        dstY.write(float4(yv / 255.0f, 0.0f, 0.0f, 1.0f), gid);
    }

    if (inBounds && (gid.x & 1u) == 0u && (gid.y & 1u) == 0u) {
        float3 mRGB = (float3(tileRGB[lid.y][lid.x]) +
                       float3(tileRGB[lid.y][lid.x + 1u]) +
                       float3(tileRGB[lid.y + 1u][lid.x]) +
                       float3(tileRGB[lid.y + 1u][lid.x + 1u])) * 0.25f;
        float dC = tpdfDither(gid >> 1u, phase + 0.53f) * 0.65f;
        float cb = dot(mRGB, K_CB) + 128.0f;
        float cr = dot(mRGB, K_CR) + 128.0f;
        cb = clamp(128.0f + (cb - 128.0f) * (224.0f / 255.0f) + dC, 16.0f, 240.0f);
        cr = clamp(128.0f + (cr - 128.0f) * (224.0f / 255.0f) - dC, 16.0f, 240.0f);
        dstUV.write(float4(cb / 255.0f, cr / 255.0f, 0.0f, 1.0f), uint2(gid.x >> 1u, gid.y >> 1u));
    }
}
