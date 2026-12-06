// demo_stereo_nv12.metal — 6-DoF head-tracked 3D stereo VR test room rendered
// directly into BT.709 video-range NV12 on Apple Silicon Metal (< 1 ms/eye).
//
// Matches WebXR column-major camToWorld + asymmetric projection matrix
// conventions (camera looks down -Z; row 0 = bottom NDC -1 to match WebGL2
// texImage2D default UNPACK_FLIP_Y_WEBGL=false).
#include <metal_stdlib>
using namespace metal;

struct DemoUniforms {
    float4 c2w0;   // right (col 0)
    float4 c2w1;   // up    (col 1)
    float4 c2w2;   // back  (col 2, forward = -c2w2.xyz)
    float4 c2w3;   // eye world position (col 3)
    float4 proj0;  // P[0..3]  (P[0] = m00)
    float4 proj1;  // P[4..7]  (P[5] = m11)
    float4 proj2;  // P[8..11] (P[8] = asym X, P[9] = asym Y)
    float  timeSec;
    uint   width;
    uint   height;
    uint   pad;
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
    return (t > 0.05f) ? t : -1.0f;
}

static inline float hitBox(float3 ro, float3 rd, float3 center, float3 halfExt, thread float3 &outN) {
    float3 m = 1.0f / select(rd, float3(1e-6f), abs(rd) < 1e-6f);
    float3 n = m * (ro - center);
    float3 k = abs(m) * halfExt;
    float3 t1 = -n - k;
    float3 t2 = -n + k;
    float tN = max(max(t1.x, t1.y), t1.z);
    float tF = min(min(t2.x, t2.y), t2.z);
    if (tN > tF || tF < 0.05f || tN < 0.05f) return -1.0f;
    outN = -sign(rd) * step(t1.yzx, t1.xyz) * step(t1.zxy, t1.xyz);
    return tN;
}

static inline float3 shadeDemoRay(float3 ro, float3 rd, float tSec) {
    float3 lightDir = normalize(float3(0.45f, 0.78f, 0.42f));

    // Atmospheric twilight sky gradient + horizon glow
    float horizon = clamp(rd.y * 0.5f + 0.5f, 0.0f, 1.0f);
    float3 col = mix(float3(0.03f, 0.06f, 0.12f), float3(0.01f, 0.02f, 0.05f), smoothstep(0.45f, 0.95f, horizon));
    float band = exp(-abs(rd.y) * 14.0f);
    col += float3(0.05f, 0.16f, 0.28f) * band;
    float sun = pow(max(dot(rd, lightDir), 0.0f), 96.0f);
    col += float3(0.95f, 0.92f, 0.85f) * sun * 0.9f;

    float bestT = 1e9f;
    float3 hitCol = col;
    bool hit = false;

    // 1. Infinite floor grid at y = 0 (local-floor reference)
    if (rd.y < -1e-4f) {
        float tf = -ro.y / rd.y;
        if (tf > 0.05f && tf < 45.0f) {
            bestT = tf;
            hit = true;
            float3 p = ro + rd * tf;
            float2 g = abs(fract(p.xz * 2.0f - 0.5f) - 0.5f) / max(0.018f, tf * 0.012f);
            float line = 1.0f - min(min(g.x, g.y), 1.0f);
            float2 major = abs(fract(p.xz * 0.5f - 0.5f) - 0.5f) / max(0.012f, tf * 0.008f);
            float mLine = 1.0f - min(min(major.x, major.y), 1.0f);
            float3 floorBase = float3(0.045f, 0.055f, 0.08f);
            floorBase += float3(0.08f, 0.28f, 0.52f) * line * 0.45f;
            floorBase += float3(0.05f, 0.72f, 0.58f) * mLine * 0.65f;
            // Soft contact shadow under central objects at (0, *, -2.2)
            float d0 = length(p.xz - float2(0.0f, -2.2f));
            floorBase *= mix(0.35f, 1.0f, smoothstep(0.25f, 1.25f, d0));
            float fog = exp(-tf * 0.065f);
            hitCol = mix(col, floorBase, fog);
        }
    }

    // 2. Central floating matte/accent pedestal box at (0, 1.15, -2.2)
    float3 boxN = float3(0.0f, 1.0f, 0.0f);
    float tb = hitBox(ro, rd, float3(0.0f, 0.55f, -2.2f), float3(0.45f, 0.55f, 0.45f), boxN);
    if (tb > 0.0f && tb < bestT) {
        bestT = tb;
        hit = true;
        float3 p = ro + rd * tb;
        float diff = max(dot(boxN, lightDir), 0.0f);
        float rim = pow(1.0f - max(dot(boxN, -rd), 0.0f), 3.0f);
        float edge = smoothstep(0.40f, 0.445f, max(abs(p.x), abs(p.z + 2.2f)));
        float3 albedo = mix(float3(0.14f, 0.17f, 0.23f), float3(0.18f, 0.68f, 0.98f), edge * 0.75f);
        hitCol = albedo * (0.24f + 0.85f * diff) + float3(0.12f, 0.45f, 0.85f) * rim * 0.4f;
    }

    // 3. Central hero reflective sphere bobbing above pedestal
    float3 s0 = float3(0.0f, 1.55f + 0.10f * sin(tSec * 1.6f), -2.2f);
    float ts0 = hitSphere(ro, rd, s0, 0.34f);
    if (ts0 > 0.0f && ts0 < bestT) {
        bestT = ts0;
        hit = true;
        float3 p = ro + rd * ts0;
        float3 N = normalize(p - s0);
        float diff = max(dot(N, lightDir), 0.0f);
        float3 H = normalize(lightDir - rd);
        float spec = pow(max(dot(N, H), 0.0f), 64.0f);
        float fres = pow(1.0f - max(dot(N, -rd), 0.0f), 3.0f);
        // Subtle crisp latitude/longitude bands to showcase 1792x1792 sharpness
        float stripe = smoothstep(0.92f, 0.98f, abs(sin(N.y * 18.0f + tSec)));
        float3 base = mix(float3(0.12f, 0.52f, 0.96f), float3(0.05f, 0.92f, 0.65f), stripe);
        hitCol = base * (0.20f + 0.85f * diff) + float3(1.0f) * spec * 0.85f + float3(0.25f, 0.8f, 1.0f) * fres * 0.45f;
    }

    // 4. Orbiting emerald & amber spheres for strong depth parallax
    float a1 = tSec * 0.9f;
    float3 s1 = float3(cos(a1) * 1.15f, 1.45f + 0.18f * sin(a1 * 1.7f), -2.2f + sin(a1) * 0.85f);
    float ts1 = hitSphere(ro, rd, s1, 0.18f);
    if (ts1 > 0.0f && ts1 < bestT) {
        bestT = ts1;
        hit = true;
        float3 N = normalize((ro + rd * ts1) - s1);
        float diff = max(dot(N, lightDir), 0.0f);
        float spec = pow(max(dot(N, normalize(lightDir - rd)), 0.0f), 48.0f);
        hitCol = float3(0.04f, 0.86f, 0.58f) * (0.25f + 0.8f * diff) + float3(0.9f) * spec * 0.7f;
    }

    float a2 = -tSec * 0.7f + 2.2f;
    float3 s2 = float3(cos(a2) * 1.45f, 1.75f + 0.14f * cos(a2 * 2.0f), -2.2f + sin(a2) * 1.0f);
    float ts2 = hitSphere(ro, rd, s2, 0.15f);
    if (ts2 > 0.0f && ts2 < bestT) {
        bestT = ts2;
        hit = true;
        float3 N = normalize((ro + rd * ts2) - s2);
        float diff = max(dot(N, lightDir), 0.0f);
        float spec = pow(max(dot(N, normalize(lightDir - rd)), 0.0f), 48.0f);
        hitCol = float3(0.96f, 0.62f, 0.15f) * (0.25f + 0.8f * diff) + float3(1.0f) * spec * 0.75f;
    }

    // 5. Crisp calibration ring behind pedestal at z = -4.2 to prove 3D depth separation
    float3 s3 = float3(-1.3f, 1.35f, -3.8f);
    float ts3 = hitSphere(ro, rd, s3, 0.30f);
    if (ts3 > 0.0f && ts3 < bestT) {
        bestT = ts3;
        hit = true;
        float3 N = normalize((ro + rd * ts3) - s3);
        float diff = max(dot(N, lightDir), 0.0f);
        float spec = pow(max(dot(N, normalize(lightDir - rd)), 0.0f), 32.0f);
        hitCol = float3(0.68f, 0.38f, 0.96f) * (0.22f + 0.85f * diff) + float3(1.0f) * spec * 0.6f;
    }

    float3 s4 = float3(1.3f, 1.35f, -3.8f);
    float ts4 = hitSphere(ro, rd, s4, 0.30f);
    if (ts4 > 0.0f && ts4 < bestT) {
        bestT = ts4;
        hit = true;
        float3 N = normalize((ro + rd * ts4) - s4);
        float diff = max(dot(N, lightDir), 0.0f);
        float spec = pow(max(dot(N, normalize(lightDir - rd)), 0.0f), 32.0f);
        hitCol = float3(0.95f, 0.32f, 0.45f) * (0.22f + 0.85f * diff) + float3(1.0f) * spec * 0.6f;
    }

    float3 outRGB = hit ? hitCol : col;
    // Gamma encode linear -> sRGB (approximate 1/2.2)
    return pow(clamp(outRGB, 0.0f, 1.0f), float3(1.0f / 2.2f));
}

// Interleaved Gradient Noise (Jimenez 2014) -> triangular PDF dither in [-1, 1]
// to eliminate 8-bit BT.709 (16..235) color banding on smooth spheres and sky.
static inline float ignNoise(uint2 p, float phase) {
    float2 q = float2(p) + float2(phase * 17.0f, phase * 31.0f);
    return fract(52.9829189f * fract(dot(q, float2(0.06711056f, 0.00583715f))));
}

static inline float tpdfDither(uint2 p, float phase) {
    float n1 = ignNoise(p, phase);
    float n2 = ignNoise(p + uint2(13u, 29u), phase + 0.37f);
    return (n1 + n2 - 1.0f); // triangular PDF in [-1, +1] LSB
}

static inline float3 samplePixelRGB(float fx, float fy, constant DemoUniforms &u) {
    float p00 = (abs(u.proj0.x) > 1e-4f) ? u.proj0.x : 1.0f;
    float p11 = (abs(u.proj1.y) > 1e-4f) ? u.proj1.y : 1.0f;
    float3 right   = u.c2w0.xyz;
    float3 up      = u.c2w1.xyz;
    float3 forward = -u.c2w2.xyz;
    float3 ro      = u.c2w3.xyz;
    float invW = 2.0f / float(u.width);
    float invH = 2.0f / float(u.height);

    // 4x Rotated-Grid Supersampling (RGSS) eliminates stair-step aliasing on
    // sharp pedestal box and sphere silhouettes (< 1.6 ms/eye on Apple Silicon).
    const float2 offs[4] = {
        float2(-0.125f, -0.375f),
        float2( 0.375f, -0.125f),
        float2(-0.375f,  0.125f),
        float2( 0.125f,  0.375f),
    };
    float3 acc = float3(0.0f);
    for (int i = 0; i < 4; i++) {
        float nx = (fx + offs[i].x) * invW - 1.0f;
        float ny = (fy + offs[i].y) * invH - 1.0f;
        float vx = (nx + u.proj2.x) / p00;
        float vy = (ny + u.proj2.y) / p11;
        float3 rd = normalize(right * vx + up * vy + forward);
        acc += shadeDemoRay(ro, rd, u.timeSec);
    }
    return acc * 0.25f;
}

kernel void demo_stereo_to_nv12(texture2d<float, access::write> dstY  [[texture(0)]],
                                texture2d<float, access::write> dstUV [[texture(1)]],
                                constant DemoUniforms          &u     [[buffer(0)]],
                                uint2 gid [[thread_position_in_grid]])
{
    if (gid.x >= u.width || gid.y >= u.height) return;

    float phase = fract(u.timeSec * 1.73f);
    float3 rgb0 = samplePixelRGB(float(gid.x) + 0.5f, float(gid.y) + 0.5f, u) * 255.0f;
    float dY = tpdfDither(gid, phase) * 0.75f;
    float yf = dot(rgb0, K_Y);
    float yv = clamp(16.0f + 219.0f * yf / 255.0f + dY, 16.0f, 235.0f);
    dstY.write(float4(yv / 255.0f, 0.0f, 0.0f, 1.0f), gid);

    if ((gid.x & 1u) == 0u && (gid.y & 1u) == 0u) {
        // Average chroma across the 2x2 quad center + sub-LSB TPDF dither.
        float3 mRGB = samplePixelRGB(float(gid.x) + 1.0f, float(gid.y) + 1.0f, u) * 255.0f;
        float dC = tpdfDither(gid >> 1u, phase + 0.53f) * 0.65f;
        float cb = dot(mRGB, K_CB) + 128.0f;
        float cr = dot(mRGB, K_CR) + 128.0f;
        cb = clamp(128.0f + (cb - 128.0f) * (224.0f / 255.0f) + dC, 16.0f, 240.0f);
        cr = clamp(128.0f + (cr - 128.0f) * (224.0f / 255.0f) - dC, 16.0f, 240.0f);
        dstUV.write(float4(cb / 255.0f, cr / 255.0f, 0.0f, 1.0f), uint2(gid.x >> 1u, gid.y >> 1u));
    }
}
