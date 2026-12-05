// foveated_bgra_nv12.metal — OPENCLOUDXR-FOV-v1 single-pass fused foveated warp +
// BGRA->NV12 (video-range BT.709 420v) Metal compute kernel.
//
// Exact analytical rational Möbius warp per axis around gaze center c in [0.15, 0.85]
// with strength k >= 0 (k == 0 is exact identity):
//   Forward (linear source u -> encoded stream e, used by Quest unwarp shader):
//     s = (u >= c) ? (u - c)/(1 - c) : (c - u)/c
//     g(s) = ((1 + k) * s) / (1 + k * s)
//     e = (u >= c) ? c + (1 - c)*g(s) : c - c*g(s)
//   Inverse (encoded pixel e -> linear source u, used here on Mac before VideoToolbox):
//     y = (e >= c) ? (e - c)/(1 - c) : (c - e)/c
//     g_inv(y) = y / (1 + k - k * y)
//     u = (e >= c) ? c + (1 - c)*g_inv(y) : c - c*g_inv(y)
//
// Supports BOTH 1:1 (1792->1792 bit-allocation gain) and supersampled (e.g. 2304->1792
// true optical foveal resolution boost) in a single pass with zero extra buffers.
#include <metal_stdlib>
using namespace metal;

struct FovParams {
    float2 center;   // gaze center (cx, cy) in [0.15, 0.85]
    float2 strength; // per-axis strength (kx, ky) >= 0; 0 = exact uniform identity
    uint2  dstSize;  // encoded NV12 luma dimensions (e.g. 1792x1792)
};

constant float3 K_Y  = float3(0.2126f, 0.7152f, 0.0722f);
constant float3 K_CB = float3(-0.114572f, -0.385428f, 0.5f);
constant float3 K_CR = float3(0.5f, -0.454153f, -0.045847f);

static inline float fov_inv_1d(float e, float c, float k) {
    if (k <= 1e-6f) return e;
    float ec = clamp(e, 0.0f, 1.0f);
    if (ec >= c) {
        float span = max(1.0f - c, 1e-5f);
        float y = clamp((ec - c) / span, 0.0f, 1.0f);
        float u = y / (1.0f + k - k * y);
        return clamp(c + span * u, 0.0f, 1.0f);
    } else {
        float span = max(c, 1e-5f);
        float y = clamp((c - ec) / span, 0.0f, 1.0f);
        float u = y / (1.0f + k - k * y);
        return clamp(c - span * u, 0.0f, 1.0f);
    }
}

static inline float fov_fwd_1d(float u, float c, float k) {
    if (k <= 1e-6f) return u;
    float uc = clamp(u, 0.0f, 1.0f);
    if (uc >= c) {
        float span = max(1.0f - c, 1e-5f);
        float s = clamp((uc - c) / span, 0.0f, 1.0f);
        float e = ((1.0f + k) * s) / (1.0f + k * s);
        return clamp(c + span * e, 0.0f, 1.0f);
    } else {
        float span = max(c, 1e-5f);
        float s = clamp((c - uc) / span, 0.0f, 1.0f);
        float e = ((1.0f + k) * s) / (1.0f + k * s);
        return clamp(c - span * e, 0.0f, 1.0f);
    }
}

static inline float2 fov_inv_uv(float2 e, constant FovParams &p) {
    return float2(fov_inv_1d(e.x, p.center.x, p.strength.x),
                  fov_inv_1d(e.y, p.center.y, p.strength.y));
}

static inline float2 fov_fwd_uv(float2 u, constant FovParams &p) {
    return float2(fov_fwd_1d(u.x, p.center.x, p.strength.x),
                  fov_fwd_1d(u.y, p.center.y, p.strength.y));
}

static inline float4 sample_src_rgb255(texture2d<float, access::sample> src,
                                       sampler smp,
                                       float2 encPx,
                                       constant FovParams &p) {
    float2 e = (encPx + 0.5f) / float2(p.dstSize);
    float2 u = fov_inv_uv(e, p);
    float4 px = src.sample(smp, u);
    return float4(px.r * 255.0f, px.g * 255.0f, px.b * 255.0f, 1.0f);
}

// Fused BGRA -> Foveated Video-Range BT.709 NV12 (1 thread per output luma pixel).
kernel void foveated_bgra_to_nv12(texture2d<float, access::sample> src   [[texture(0)]],
                                  texture2d<float, access::write>  dstY  [[texture(1)]],
                                  texture2d<float, access::write>  dstUV [[texture(2)]],
                                  constant FovParams              &p     [[buffer(0)]],
                                  uint2 gid [[thread_position_in_grid]])
{
    if (gid.x >= p.dstSize.x || gid.y >= p.dstSize.y) return;

    constexpr sampler linSmp(coord::normalized, filter::linear, address::clamp_to_edge);
    float4 c00 = sample_src_rgb255(src, linSmp, float2(gid), p);
    float yf = dot(c00.rgb, K_Y);
    float yv = clamp(16.0f + 219.0f * yf / 255.0f, 16.0f, 235.0f);
    dstY.write(float4(yv / 255.0f, 0.0f, 0.0f, 1.0f), gid);

    if ((gid.x & 1u) == 0u && (gid.y & 1u) == 0u) {
        float4 c01 = sample_src_rgb255(src, linSmp, float2(gid.x + 1u, gid.y), p);
        float4 c10 = sample_src_rgb255(src, linSmp, float2(gid.x, gid.y + 1u), p);
        float4 c11 = sample_src_rgb255(src, linSmp, float2(gid.x + 1u, gid.y + 1u), p);
        float3 m = (c00.rgb + c01.rgb + c10.rgb + c11.rgb) * 0.25f;
        float cb = dot(m, K_CB) + 128.0f;
        float cr = dot(m, K_CR) + 128.0f;
        cb = clamp(128.0f + (cb - 128.0f) * (224.0f / 255.0f), 16.0f, 240.0f);
        cr = clamp(128.0f + (cr - 128.0f) * (224.0f / 255.0f), 16.0f, 240.0f);
        dstUV.write(float4(cb / 255.0f, cr / 255.0f, 0.0f, 1.0f),
                    uint2(gid.x >> 1u, gid.y >> 1u));
    }
}

// Exact GPU unwarp mirror of Quest WebGL2 fragment shader (used for M1 Max optical
// round-trip PSNR/SSIM verification of decoded VideoToolbox frames).
kernel void foveated_unwarp_bgra(texture2d<float, access::sample> encodedSrc [[texture(0)]],
                                 texture2d<float, access::write>  unwarpedDst [[texture(1)]],
                                 constant FovParams              &p [[buffer(0)]],
                                 uint2 gid [[thread_position_in_grid]])
{
    uint outW = unwarpedDst.get_width();
    uint outH = unwarpedDst.get_height();
    if (gid.x >= outW || gid.y >= outH) return;

    constexpr sampler linSmp(coord::normalized, filter::linear, address::clamp_to_edge);
    float2 u = (float2(gid) + 0.5f) / float2(outW, outH);
    float2 e = fov_fwd_uv(u, p);
    float4 col = encodedSrc.sample(linSmp, e);
    unwarpedDst.write(col, gid);
}
