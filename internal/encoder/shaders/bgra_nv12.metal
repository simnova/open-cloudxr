// metal_bgra_nv12_72b.metal — Lane 72B BGRA->NV12 VIDEO-RANGE BT.709 compute.
// Size-agnostic (no hardcoded raster). One thread per luma pixel; the
// even/even thread of each 2x2 quad writes one interleaved UV texel.
// Both target rasters (1680x1760, 1792x1792) have even W and H, so quads
// never straddle a row edge.
//
// Video-range BT.709 (limited range, SDR):
//   Y  = 16  + 219 * (Kr*R + Kg*G + Kb*B) / 255,        clamped [16,235]
//   Cb = 128 + 224 * (B - Yfull) / (2*(1-Kb)) / 255,    clamped [16,240]
//   Cr = 128 + 224 * (R - Yfull) / (2*(1-Kr)) / 255,    clamped [16,240]
// where Yfull is the full-range luma in [0,255]. Stored as unorm (/255).
// UV quad value = convert(mean(RGB over the 2x2 quad)).
// Matches the host contract: CVPixelBuffer 420v + ITU_R_709_2 attachments,
// tags verified exact on the session and the pool (see q72e_dualvt.m).
#include <metal_stdlib>
using namespace metal;

constant float KR = 0.2126f;
constant float KG = 0.7152f;
constant float KB = 0.0722f;
constant float3 K_Y  = float3(0.2126f, 0.7152f, 0.0722f);
constant float3 K_CB = float3(-0.114572f, -0.385428f, 0.5f);
constant float3 K_CR = float3(0.5f, -0.454153f, -0.045847f);

kernel void bgra_to_nv12_72b(texture2d<float, access::read>  src   [[texture(0)]],
                             texture2d<float, access::write> dstY  [[texture(1)]],
                             texture2d<float, access::write> dstUV [[texture(2)]],
                             uint2 gid [[thread_position_in_grid]])
{
    uint W = src.get_width();
    uint H = src.get_height();
    if (gid.x >= W || gid.y >= H) return;

    float4 px = src.read(gid); // (R,G,B,A) in [0,1] despite BGRA memory order
    float R = px.r * 255.0f;
    float G = px.g * 255.0f;
    float B = px.b * 255.0f;

    float yf = dot(float3(R, G, B), K_Y);
    float yv = clamp(16.0f + 219.0f * yf / 255.0f, 16.0f, 235.0f);
    dstY.write(float4(yv / 255.0f, 0.0f, 0.0f, 1.0f), gid);

    if ((gid.x & 1u) == 0u && (gid.y & 1u) == 0u) {
        float4 p01 = src.read(uint2(gid.x + 1u, gid.y));
        float4 p10 = src.read(uint2(gid.x, gid.y + 1u));
        float4 p11 = src.read(uint2(gid.x + 1u, gid.y + 1u));
        float mR = (R + p01.r * 255.0f + p10.r * 255.0f + p11.r * 255.0f) * 0.25f;
        float mG = (G + p01.g * 255.0f + p10.g * 255.0f + p11.g * 255.0f) * 0.25f;
        float mB = (B + p01.b * 255.0f + p10.b * 255.0f + p11.b * 255.0f) * 0.25f;
        float myf = dot(float3(mR, mG, mB), K_Y);
        float cb = dot(float3(mR, mG, mB), K_CB) + 128.0f;
        float cr = dot(float3(mR, mG, mB), K_CR) + 128.0f;
        // Full->video chroma rescale around achromatic (128): 224/255 span.
        // K_CB/K_CR above are full-range gains; rescale deviation from 128.
        cb = clamp(128.0f + (cb - 128.0f) * (224.0f / 255.0f), 16.0f, 240.0f);
        cr = clamp(128.0f + (cr - 128.0f) * (224.0f / 255.0f), 16.0f, 240.0f);
        (void)myf;
        dstUV.write(float4(cb / 255.0f, cr / 255.0f, 0.0f, 1.0f),
                    uint2(gid.x >> 1u, gid.y >> 1u));
    }
}
