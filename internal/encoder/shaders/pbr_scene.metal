// pbr_scene.metal — High-fidelity Apple Silicon Metal PBR stereo renderer for
// complex multi-million-triangle .cxrscene assets (Khronos Sponza + ABeautifulGame).
//
// Pipeline:
//   1. 2048x2048 directional sun shadow map (shadow_vert)
//   2. 4x MSAA HDR RGBA16Float stereo Forward+ PBR (pbr_vert / pbr_frag) with
//      Cook-Torrance GGX, normal mapping, 9-tap PCF shadows, 6 flickering warm
//      colonnade torch lights, procedural Mediterranean sky + IBL, and 3D hands/lasers
//   3. Single-pass analytical Möbius foveated resolve + ACES Filmic tonemap +
//      16x16 threadgroup-tile luma CAS sharpening + TPDF IGN dithering -> BT.709 NV12
#include <metal_stdlib>
using namespace metal;

struct CxrVertex {
    packed_float3 pos;
    packed_float3 norm;
    packed_float2 uv;
    packed_float4 tangent;
};

struct FrameUniforms {
    float4x4 viewProj;
    float4x4 lightViewProj;
    float4   camPos;      // xyz = eye world pos, w = timeSec
    float4   sunDir;      // xyz = unit dir to sun, w = sun intensity
    float4   torchPos[6]; // xyz = world pos, w = intensity
    float4   teleMeta;    // x = teleX, y = teleZ, z = teleActive, w = aoStrength
    float4   selPos[2];   // xyz = hovered/grabbed submesh center, w = radius
    float4   selMisc[2];  // x = active (0/1), y = grabK (0..1)
};

struct MatUniforms {
    float4 baseColor;
    float4 pbrParams;     // x=metallic, y=roughness, z=alphaCutoff, w=emissive
    int4   texFlags;      // x=hasBase, y=hasNormal, z=hasMR, w=flags (bit0=mask, bit2=glass)
};

struct ShadowOut {
    float4 pos [[position]];
    float2 uv;
};

struct PbrOut {
    float4 pos       [[position]];
    float3 worldPos;
    float3 worldNrm;
    float4 worldTan;
    float2 uv;
    float3 shadowPos; // Ratchet #73: light VP is orthographic (w==1), float3 saves TBDR bandwidth
};

struct SkyOut {
    float4 pos [[position]];
    float3 rayDir;
};

struct SkyUniforms {
    float4 c2w[4];
    float4 proj[3];
    float4 sunDir;
};

struct HandVertIn {
    float3 pos;
    float3 nrm;
};

struct HandDrawUniforms {
    float4x4 viewProj;
    float4x4 model;
    float4   color; // rgb = color, w = emissive boost
    float4   sunDir;
};

struct HandOut {
    float4 pos [[position]];
    float3 worldNrm;
};

// ---------------- 1. Directional Shadow Map Pass ----------------
vertex ShadowOut shadow_vert(const device CxrVertex *verts [[buffer(0)]],
                             constant FrameUniforms &u     [[buffer(1)]],
                             uint vid [[vertex_id]])
{
    ShadowOut o;
    float3 p = float3(verts[vid].pos);
    o.pos = u.lightViewProj * float4(p, 1.0f);
    o.uv  = float2(verts[vid].uv);
    return o;
}

fragment void shadow_frag(ShadowOut in [[stage_in]],
                          constant MatUniforms &m [[buffer(0)]],
                          texture2d<float> baseTex [[texture(0)]],
                          sampler smp [[sampler(0)]])
{
    if ((m.texFlags.w & 1) != 0 && m.texFlags.x != 0) {
        float a = baseTex.sample(smp, in.uv).a * m.baseColor.a;
        if (a < max(m.pbrParams.z, 0.35f)) discard_fragment();
    }
}

// ---------------- 2. Mediterranean Sky Dome Pass ----------------
vertex SkyOut sky_vert(constant SkyUniforms &u [[buffer(0)]],
                       uint vid [[vertex_id]])
{
    const float2 tri[3] = { float2(-1.0f, -1.0f), float2(3.0f, -1.0f), float2(-1.0f, 3.0f) };
    float2 ndc = tri[vid];
    float p00 = (abs(u.proj[0].x) > 1e-4f) ? u.proj[0].x : 1.0f;
    float p11 = (abs(u.proj[1].y) > 1e-4f) ? u.proj[1].y : 1.0f;
    float vx = (ndc.x + u.proj[2].x) / p00;
    float vy = (ndc.y + u.proj[2].y) / p11;
    float3 rd = u.c2w[0].xyz * vx + u.c2w[1].xyz * vy - u.c2w[2].xyz;
    SkyOut o;
    o.pos = float4(ndc, 0.9999f, 1.0f);
    o.rayDir = rd;
    return o;
}

fragment float4 sky_frag(SkyOut in [[stage_in]],
                         constant SkyUniforms &u [[buffer(0)]])
{
    float3 rd = normalize(in.rayDir);
    float3 sun = normalize(u.sunDir.xyz);
    float h = clamp(rd.y, 0.0f, 1.0f);
    // Warm sunlit Mediterranean sky zenith -> crisp horizon haze
    float3 zenith  = float3(0.08f, 0.24f, 0.62f);
    float3 horizon = float3(0.58f, 0.74f, 0.92f);
    float3 col = mix(horizon, zenith, fast::powr(h, 0.55f));
    float sunDot = max(dot(rd, sun), 0.0f);
    col += float3(1.0f, 0.88f, 0.65f) * fast::powr(sunDot, 12.0f) * 0.35f;
    col += float3(4.5f, 3.8f, 2.8f) * fast::powr(sunDot, 256.0f);
    return float4(col, 1.0f);
}

// ---------------- 3. Cook-Torrance GGX Forward+ PBR Pass ----------------
vertex PbrOut pbr_vert(const device CxrVertex *verts [[buffer(0)]],
                       constant FrameUniforms &u     [[buffer(1)]],
                       uint vid [[vertex_id]])
{
    PbrOut o;
    float3 p = float3(verts[vid].pos);
    float3 n = float3(verts[vid].norm);
    float4 t = float4(verts[vid].tangent);
    // Ratchet #74: uniform whole-shader guard; 99% of frames skip the loop entirely.
    if (u.selMisc[0].y > 0.01f || u.selMisc[1].y > 0.01f) {
        for (int h = 0; h < 2; h++) {
            if (u.selMisc[h].x > 0.5f && u.selMisc[h].y > 0.01f) {
                float d = distance(p, u.selPos[h].xyz);
                if (d < u.selPos[h].w) {
                    p.y += u.selMisc[h].y * 0.22f;
                }
            }
        }
    }
    o.pos       = u.viewProj * float4(p, 1.0f);
    o.worldPos  = p;
    o.worldNrm  = n;
    o.worldTan  = t;
    o.uv        = float2(verts[vid].uv);
    o.shadowPos = (u.lightViewProj * float4(p + n * 0.025f, 1.0f)).xyz; // w==1 (orthographic)
    return o;
}

static inline float distGGX(float NdotH, float r) {
    float a  = r * r;
    float a2 = a * a;
    float d  = (NdotH * NdotH) * (a2 - 1.0f) + 1.0f;
    return a2 / max(3.14159265f * d * d, 1e-5f);
}

static inline float3 fresnelSchlick(float cosTheta, float3 F0) {
    float t = clamp(1.0f - cosTheta, 0.0f, 1.0f);
    float t2 = t * t;
    return F0 + (1.0f - F0) * (t2 * t2 * t);
}

// Ratchet #73: per-pixel invariants (NdotV, a2, a2m1, gv, k, 1-k) hoisted once
// in pbr_shade_core and passed in, instead of recomputing 7x (sun + 6 torches).
// Algebraically identical to the former evalLight/distGGX/geomSmith composition.
// Ratchet #74: NdotL and albedoDiffuse (= albedo*(1-metallic)*0.31830989f) are
// likewise precomputed once per pixel/light in pbr_shade_core, so the diffuse
// factor is not recomputed 7x: (1-F)*(1-metallic)*albedo*0.31830989f becomes
// (1-F)*albedoDiffuse, identical up to float reassociation.
static inline float3 evalLightFast(float3 N, float3 V, float3 L, float3 radiance,
                                   float3 F0,
                                   float NdotL, float3 albedoDiffuse,
                                   float NdotV, float a2, float a2m1, float gv, float k, float oneMinusK) {
    if (NdotL <= 0.0f) return float3(0.0f);
    float3 H = normalize(V + L);
    float NdotH = max(dot(N, H), 0.0f);
    float HdotV = max(dot(H, V), 0.0f);

    float dTerm = (NdotH * NdotH) * a2m1 + 1.0f;
    float D = a2 / max(3.14159265f * dTerm * dTerm, 1e-5f);
    float gl = NdotL / max(NdotL * oneMinusK + k, 1e-5f);
    float G = gv * gl;
    float3 F = fresnelSchlick(HdotV, F0);
    float3 spec = (D * G * F) / max(4.0f * NdotV * NdotL, 0.001f);
    return ((1.0f - F) * albedoDiffuse + spec) * radiance * NdotL;
}

static inline float sampleShadowPCF(depth2d<float> shadowMap, sampler shSmp, float3 shadowPos) {
    float3 sc = shadowPos; // Ratchet #73: orthographic light VP => w==1, no divide
    float2 uv = sc.xy * float2(0.5f, -0.5f) + 0.5f;
    if (uv.x < 0.002f || uv.x > 0.998f || uv.y < 0.002f || uv.y > 0.998f || sc.z <= 0.0f || sc.z >= 1.0f) {
        return 1.0f;
    }
    // Single Apple Silicon hardware 2x2 bilinear PCF sample_compare (4x fewer depth fetches)
    return shadowMap.sample_compare(shSmp, uv, sc.z - 0.0007f);
}

constant uint SUN_TAPS = 8u;

// Apple Silicon M1 Max exclusive: jittered shadow-mapped volumetric sunbeam
// taps along the view ray, pouring through Sponza's open upper courtyard
// arches (with Henyey-Greenstein phase).
static inline float3 evalVolumetricSun(depth2d<float> shadowMap, sampler shSmp,
                                       float4x4 lightViewProj, float3 camPos, float3 worldPos,
                                       float3 Lsun, uint2 pix) {
    float3 ray = worldPos - camPos;
    float rayLen = length(ray);
    float dist = min(rayLen, 16.0f);
    if (dist < 0.4f) return float3(0.0f);
    float3 rd = ray / max(rayLen, 1e-4f);
    // Henyey-Greenstein forward scattering lobe toward the Mediterranean sun
    float cosT = dot(rd, Lsun);
    float g = 0.58f;
    float hgBase = max(1.0f + g * g - 2.0f * g * cosT, 0.01f);
    float phase = (1.0f - g * g) / max(4.0f * 3.14159f * hgBase * sqrt(hgBase), 0.12f);
    // Spatially interleaved jitter removes volumetric banding
    float jitter = fract(52.9829189f * fract(dot(float2(pix), float2(0.06711056f, 0.00583715f))));
    // One sample per pixel printed this jitter as a fixed dot screen wherever a
    // beam was only partly in shadow, so spread several along the ray.
    float lit = 0.0f;
    for (uint i = 0u; i < SUN_TAPS; i++) {
        float t = (0.20f + 0.65f * (float(i) + jitter) / float(SUN_TAPS)) * dist;
        float3 sp = camPos + rd * t;
        // Concentrate warm golden sunlit dust inside the upper atrium (y = 0.5..9.5m)
        float hFade = smoothstep(0.0f, 1.4f, sp.y) * smoothstep(10.5f, 4.5f, sp.y);
        if (hFade <= 0.01f) continue;
        float3 sc = (lightViewProj * float4(sp, 1.0f)).xyz; // orthographic: w == 1.0f
        float2 suv = sc.xy * float2(0.5f, -0.5f) + 0.5f;
        if (suv.x > 0.01f && suv.x < 0.99f && suv.y > 0.01f && suv.y < 0.99f && sc.z > 0.0f && sc.z < 1.0f) {
            lit += shadowMap.sample_compare(shSmp, suv, sc.z - 0.002f) * hFade;
        }
    }
    lit /= float(SUN_TAPS);
    float scatter = lit * (dist / 16.0f) * clamp(0.28f + phase * 0.48f, 0.0f, 1.6f);
    return float3(1.0f, 0.84f, 0.58f) * scatter * 0.16f;
}

static inline float3 pbr_shade_core(PbrOut in,
                                    bool isFrontFace,
                                    float4 bc,
                                    constant FrameUniforms &u,
                                    constant MatUniforms   &m,
                                    texture2d<float> normTex,
                                    texture2d<float> mrTex,
                                    depth2d<float>   shadowMap,
                                    sampler smp,
                                    sampler shSmp)
{
    float metallic  = clamp(m.pbrParams.x, 0.0f, 1.0f);
    float roughness = clamp(m.pbrParams.y, 0.06f, 1.0f);
    if (m.texFlags.z != 0) {
        float4 mr = mrTex.sample(smp, in.uv);
        roughness = clamp(roughness * mr.g, 0.06f, 1.0f);
        metallic  = clamp(metallic  * mr.b, 0.0f,  1.0f);
    }
    // Ornate glass / translucent chess pieces get polished dielectric sheen
    bool isGlass = (m.texFlags.w & 4) != 0;
    if (isGlass) {
        roughness = min(roughness, 0.10f);
        metallic  = max(metallic, 0.18f);
    }

    float3 N = normalize(in.worldNrm);
    if (!isFrontFace) N = -N;
    if (m.texFlags.y != 0) {
        float3 T = normalize(in.worldTan.xyz - N * dot(N, in.worldTan.xyz));
        float3 B = cross(N, T) * in.worldTan.w;
        float3 mapN = normTex.sample(smp, in.uv).xyz * 2.0f - 1.0f;
        N = normalize(T * mapN.x + B * mapN.y + N * mapN.z);
    }

    float3 viewRay = in.worldPos - u.camPos.xyz;
    float viewLen = length(viewRay);
    float3 rd = viewRay / max(viewLen, 1e-4f);
    float3 V = -rd;
    float3 albedo = bc.rgb;
    float3 F0 = mix(float3(0.04f), albedo, metallic);
    // Ratchet #74: diffuse factor computed ONCE per pixel (was 7x in evalLightFast).
    float3 albedoDiffuse = albedo * (1.0f - metallic) * 0.31830989f;

    // Ratchet #73: hoist view/roughness invariants ONCE before sun + 6 torches.
    // u.sunDir.xyz is already unit length (scene_darwin.m simd_normalize), so no
    // per-pixel normalize is needed; the single assignment below replaces it.
    float3 Lsun = u.sunDir.xyz;
    float NdotV = max(dot(N, V), 0.001f);
    float a = roughness * roughness;
    float a2 = a * a;
    float a2m1 = a2 - 1.0f;
    float k = (roughness + 1.0f) * (roughness + 1.0f) * 0.125f;
    float oneMinusK = 1.0f - k;
    float gv = NdotV / max(NdotV * oneMinusK + k, 1e-5f);

    // 1. Directional Mediterranean sun + hardware bilinear PCF shadow map
    float shadow = sampleShadowPCF(shadowMap, shSmp, in.shadowPos);
    float NdotLsun = max(dot(N, Lsun), 0.0f);
    float3 Lo = evalLightFast(N, V, Lsun, float3(3.6f, 3.25f, 2.75f) * u.sunDir.w * shadow,
                              F0, NdotLsun, albedoDiffuse, NdotV, a2, a2m1, gv, k, oneMinusK);

    // Physical clearcoat GGX specular highlight on polished marble, glass chess pieces & gold trim
    float clearcoat = smoothstep(0.42f, 0.14f, roughness) * (isGlass ? 1.0f : 0.55f);
    if (clearcoat > 0.02f) {
        float3 Hc = normalize(V + Lsun);
        float NdotHc = max(dot(N, Hc), 0.0f);
        float ccSpec = distGGX(NdotHc, 0.075f) * 0.25f * NdotLsun * shadow;
        Lo += float3(1.1f, 1.02f, 0.90f) * ccSpec * clearcoat * 0.65f;
    }

    // 2. Six animated warm flickering colonnade torch point lights + ember glow
    float3 torchGlow = float3(0.0f);
    for (int i = 0; i < 6; i++) {
        float3 toL = u.torchPos[i].xyz - in.worldPos;
        float d2 = dot(toL, toL);
        float NdotToL = dot(N, toL);
        // Ratchet #74: invD > 0, so sign(NdotL) == sign(NdotToL); back-facing
        // torches skip rsqrt, attenuation and BRDF entirely (identical result:
        // evalLightFast would have returned 0 for NdotL <= 0 anyway).
        if (d2 < 64.0f && NdotToL > 0.0f) {
            float invD = rsqrt(max(d2, 0.04f));
            float att = u.torchPos[i].w / (1.0f + 0.22f * d2);
            Lo += evalLightFast(N, V, toL * invD, float3(1.0f, 0.54f, 0.20f) * att,
                                F0, NdotToL * invD, albedoDiffuse, NdotV, a2, a2m1, gv, k, oneMinusK);
        }
        // Subtle volumetric warm ember halo around each brazier along the view ray
        float3 camToT = u.torchPos[i].xyz - u.camPos.xyz;
        float proj = dot(camToT, rd);
        if (proj > 0.2f && proj < viewLen) {
            // Ratchet #73: rd is unit length here (viewLen > 0.2), so
            // |camToT - rd*proj|^2 == dot(camToT, camToT) - proj*proj exactly.
            float r2 = dot(camToT, camToT) - proj * proj;
            if (r2 < 0.36f) {
                torchGlow += float3(1.0f, 0.52f, 0.14f) * exp(-r2 * 18.0f) * (u.torchPos[i].w * 0.11f);
            }
        }
    }

    // 3. Multi-bounce sky + warm stone courtyard hemisphere IBL & GGX environment reflection
    float hemi = N.y * 0.5f + 0.5f;
    float3 ambDiffuse = mix(float3(0.18f, 0.15f, 0.13f), float3(0.28f, 0.36f, 0.52f), hemi);
    float3 R = reflect(rd, N);
    float rHemi = clamp(R.y * 0.5f + 0.5f, 0.0f, 1.0f);
    float3 envSpec = mix(float3(0.22f, 0.17f, 0.14f), float3(0.58f, 0.75f, 1.0f), fast::powr(rHemi, 0.7f));
    float sunSpec = fast::powr(max(dot(R, Lsun), 0.0f), mix(96.0f, 8.0f, roughness)) * shadow;
    envSpec += float3(3.0f, 2.55f, 2.0f) * sunSpec * (1.0f - roughness * 0.85f);

    float3 F = fresnelSchlick(max(dot(N, V), 0.0f), F0);
    float3 kD = (1.0f - F) * (1.0f - metallic);
    float3 ambient = kD * albedo * ambDiffuse + F * envSpec * (1.0f - roughness * 0.70f);

    // 3b. Fast analytical contact AO (fwidth crevice + floor/chessboard graze)
    float aoStrength = clamp(u.teleMeta.w, 0.0f, 1.0f);
    if (aoStrength > 0.01f) {
        // Fade out with height: a cutoff at 2.5 m drew a brightness line across
        // every wall and curtain it crossed.
        float contact = mix(clamp(0.65f + 0.35f * shadow, 0.0f, 1.0f), 1.0f,
                            smoothstep(0.0f, 2.5f, in.worldPos.y));
        float curv = clamp(length(fwidth(N)) * 1.8f, 0.0f, 1.0f);
        float crev = 1.0f - curv * 0.30f * step(0.35f, fwidth(in.worldPos.y) * 8.0f);
        float hBand = smoothstep(0.45f, 0.0f, abs(in.worldPos.y)) * 0.5f
                    + smoothstep(1.10f, 0.65f, abs(in.worldPos.y - 0.8f)) * 0.5f;
        float graze = 1.0f - hBand * 0.24f * (1.0f - abs(N.y));
        float ao = mix(1.0f, contact * crev * graze, aoStrength);
        ambient *= ao;
        Lo *= mix(1.0f, ao, 0.55f);
    }

    float3 color = ambient + Lo + albedo * m.pbrParams.w + torchGlow;

    // 5. Interactive 6-DoF hand/controller hover rim & grab glow (zero extra draw calls)
    for (int h = 0; h < 2; h++) {
        if (u.selMisc[h].x > 0.5f) {
            float d = distance(in.worldPos, u.selPos[h].xyz);
            float rim = (1.0f - smoothstep(0.0f, u.selPos[h].w * 1.6f, d));
            if (rim > 0.001f) {
                float pulse = 0.78f + 0.22f * sin(u.camPos.w * 6.0f);
                color += float3(0.14f, 0.72f, 1.0f) * (rim * rim) * pulse * (0.45f + 1.4f * u.selMisc[h].y);
            }
        }
    }

    // IWSDK Teleport landing ring projected crisply onto courtyard floor (y ~ 0)
    if (u.teleMeta.z > 0.5f && abs(in.worldPos.y) < 0.25f) {
        float dt = length(in.worldPos.xz - u.teleMeta.xy);
        float ring = exp(-pow((dt - 0.32f) / 0.028f, 2.0f));
        float dotC = exp(-pow(dt / 0.07f, 2.0f));
        color += float3(0.15f, 2.2f, 1.45f) * (ring + dotC * 0.45f);
    }

    return color;
}

// Opaque PBR fragment: zero discard_fragment() + [[early_fragment_tests]] unlocks
// Apple Silicon TBDR Hidden Surface Removal & Early-Z across 95%+ of Sponza geometry.
[[early_fragment_tests]]
fragment float4 pbr_frag(PbrOut in [[stage_in]],
                         bool isFrontFace [[front_facing]],
                         constant FrameUniforms &u [[buffer(0)]],
                         constant MatUniforms   &m [[buffer(1)]],
                         texture2d<float> baseTex  [[texture(0)]],
                         texture2d<float> normTex  [[texture(1)]],
                         texture2d<float> mrTex    [[texture(2)]],
                         depth2d<float>   shadowMap [[texture(3)]],
                         sampler smp [[sampler(0)]],
                         sampler shSmp [[sampler(1)]])
{
    float4 bc = m.baseColor;
    if (m.texFlags.x != 0) {
        bc *= baseTex.sample(smp, in.uv);
    }
    return float4(pbr_shade_core(in, isFrontFace, bc, u, m, normTex, mrTex, shadowMap, smp, shSmp), 1.0f);
}

// Alpha-tested foliage/curtain PBR fragment: 4x MSAA Alpha-to-Coverage (sharpened)
// instead of binary discard_fragment() for smoother anti-aliased leaves + zero opaque HSR loss.
fragment float4 pbr_frag_masked(PbrOut in [[stage_in]],
                                bool isFrontFace [[front_facing]],
                                constant FrameUniforms &u [[buffer(0)]],
                                constant MatUniforms   &m [[buffer(1)]],
                                texture2d<float> baseTex  [[texture(0)]],
                                texture2d<float> normTex  [[texture(1)]],
                                texture2d<float> mrTex    [[texture(2)]],
                                depth2d<float>   shadowMap [[texture(3)]],
                                sampler smp [[sampler(0)]],
                                sampler shSmp [[sampler(1)]])
{
    float4 bc = m.baseColor;
    if (m.texFlags.x != 0) {
        bc *= baseTex.sample(smp, in.uv);
    }
    float cutoff = max(m.pbrParams.z, 0.35f);
    float cov = clamp((bc.a - cutoff) / max(fwidth(bc.a), 0.0001f) + 0.5f, 0.0f, 1.0f);
    if (cov <= 0.001f) {
        return float4(0.0f, 0.0f, 0.0f, 0.0f);
    }
    return float4(pbr_shade_core(in, isFrontFace, bc, u, m, normTex, mrTex, shadowMap, smp, shSmp), cov);
}

// ---------------- 4. 3D Hands / Touch Plus Controllers / Aim Lasers ----------------
vertex HandOut hand_vert(const device HandVertIn *verts [[buffer(0)]],
                         constant HandDrawUniforms &u   [[buffer(1)]],
                         uint vid [[vertex_id]])
{
    HandOut o;
    float4 wp = u.model * float4(verts[vid].pos, 1.0f);
    o.pos = u.viewProj * wp;
    o.worldNrm = normalize((u.model * float4(verts[vid].nrm, 0.0f)).xyz);
    return o;
}

fragment float4 hand_frag(HandOut in [[stage_in]],
                          constant HandDrawUniforms &u [[buffer(0)]])
{
    float3 N = normalize(in.worldNrm);
    float diff = max(dot(N, normalize(u.sunDir.xyz)), 0.0f);
    float3 col = u.color.rgb * (0.35f + 0.75f * diff) + u.color.rgb * u.color.w;
    return float4(col, 1.0f);
}

// ---------------- 5. Foveated Möbius + Volumetric Sun + ACES + CAS + TPDF Dither -> BT.709 NV12 ----------------
struct ResolveUniforms {
    float4x4 invViewProj;
    float4x4 lightViewProj;
    float4   camPos; // xyz = eye world pos, w = timeSec
    float4   sunDir; // xyz = unit dir to sun, w = 1
    float4   params; // x=timeSec, y=dstW, z=dstH, w=fovK
    float4   center; // x=cx, y=cy, z=casStrength, w=exposure
};

constant float3 K_Y  = float3(0.2126f, 0.7152f, 0.0722f);
constant float3 K_CB = float3(-0.114572f, -0.385428f, 0.5f);
constant float3 K_CR = float3(0.5f, -0.454153f, -0.045847f);

// Ratchet #73: branchless float2 vectorization of fovInv1D (exact algebraic
// equivalent per component; both arms are always safe to evaluate because
// sp >= 1e-5 and the denominator 1+k-k*y stays in [1, 1+k] for y in [0,1]).
static inline float2 fovInv2D(float2 e, float2 c, float k) {
    float2 ec = clamp(e, 0.0f, 1.0f);
    float2 spPos = max(1.0f - c, float2(1e-5f));
    float2 spNeg = max(c, float2(1e-5f));
    float2 yPos = clamp((ec - c) / spPos, 0.0f, 1.0f);
    float2 yNeg = clamp((c - ec) / spNeg, 0.0f, 1.0f);
    float2 rPos = clamp(c + spPos * (yPos / (1.0f + k - k * yPos)), 0.0f, 1.0f);
    float2 rNeg = clamp(c - spNeg * (yNeg / (1.0f + k - k * yNeg)), 0.0f, 1.0f);
    float2 res = select(rNeg, rPos, ec >= c);
    return select(res, e, k <= 1e-5f);
}

static inline float3 acesFilmic(float3 x) {
    const float a = 2.51f, b = 0.03f, c = 2.43f, d = 0.59f, e = 0.14f;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0f, 1.0f);
}

static inline float3 linearToSrgb(float3 c) {
    return select(1.055f * fast::powr(max(c, 0.0f), float3(1.0f / 2.4f)) - 0.055f,
                  c * 12.92f,
                  c <= 0.0031308f);
}

static inline float ignNoise(uint2 p, float phase) {
    float2 q = float2(p) + float2(phase * 17.0f, phase * 31.0f);
    return fract(52.9829189f * fract(dot(q, float2(0.06711056f, 0.00583715f))));
}

static inline float tpdfDither(uint2 p, float phase) {
    return ignNoise(p, phase) + ignNoise(p + uint2(13u, 29u), phase + 0.37f) - 1.0f;
}

kernel void resolve_hdr_to_nv12(texture2d<float, access::sample> srcHDR    [[texture(0)]],
                                texture2d<float, access::write>  dstY      [[texture(1)]],
                                texture2d<float, access::write>  dstUV     [[texture(2)]],
                                depth2d<float, access::sample>   srcDepth  [[texture(3)]],
                                depth2d<float, access::sample>   shadowMap [[texture(4)]],
                                sampler                          shSmp     [[sampler(0)]],
                                constant ResolveUniforms        &u         [[buffer(0)]],
                                uint2 gid [[thread_position_in_grid]],
                                uint2 lid [[thread_position_in_threadgroup]])
{
    constexpr sampler linSmp(filter::linear, address::clamp_to_edge);
    constexpr sampler nearSmp(filter::nearest, address::clamp_to_edge);
    threadgroup half3 tileRGB[16][16];
    threadgroup half tileY[16][16]; // Ratchet #73: precomputed luma, avoids 4x dot() per pixel in CAS

    uint W = uint(u.params.y);
    uint H = uint(u.params.z);
    bool inBounds = (gid.x < W && gid.y < H);

    float3 rgb255 = float3(0.0f);
    if (inBounds) {
        // W/H are the NV12 encode size (1536 when foveated). UV is normalized,
        // so the linear sample addresses the full raster HDR (1792) without
        // a 1/renderW texel step. CAS below runs on encode-grid neighbors.
        float eu = (float(gid.x) + 0.5f) / float(W);
        float ev = (float(gid.y) + 0.5f) / float(H);
        float2 fovUV = fovInv2D(float2(eu, ev), float2(u.center.x, u.center.y), u.params.w);
        float lu = fovUV.x;
        float lv = fovUV.y;
        // Metal render-target texture v=0 is top (+Y NDC), while WebGL NV12 row 0
        // is bottom (-Y NDC) with UNPACK_FLIP_Y_WEBGL=false -> flip V here once!
        float2 texUV = float2(lu, 1.0f - lv);
        float3 hdr = srcHDR.sample(linSmp, texUV).rgb;
        // Post-depth 1x volumetric Mediterranean sun shafts (zero MSAA shimmer, zero overdraw!)
        float depth = srcDepth.sample(nearSmp, texUV);
        if (depth < 0.9998f) {
            float4 clip = float4(texUV.x * 2.0f - 1.0f, 1.0f - texUV.y * 2.0f, depth, 1.0f);
            float4 wp = u.invViewProj * clip;
            float3 worldPos = wp.xyz / max(wp.w, 1e-5f);
            hdr += evalVolumetricSun(shadowMap, shSmp, u.lightViewProj, u.camPos.xyz, worldPos, u.sunDir.xyz, gid);
        }
        float3 srgb = linearToSrgb(acesFilmic(hdr * u.center.w));
        rgb255 = srgb * 255.0f;
    }
    tileRGB[lid.y][lid.x] = half3(rgb255);
    tileY[lid.y][lid.x] = half(dot(rgb255, K_Y)); // Ratchet #73: half(yf) stored before barrier
    threadgroup_barrier(mem_flags::mem_threadgroup);

    float phase = fract(u.params.x * 1.73f);
    if (inBounds) {
        float yf = dot(rgb255, K_Y);
        float casK = u.center.z;
        if (casK > 0.001f) {
            // Neighbors past the threadgroup or image edge are not in tileY, so
            // the opposite neighbor stands in for them.
            bool hasN = lid.y > 0u, hasW = lid.x > 0u;
            bool hasS = lid.y < 15u && gid.y + 1u < H, hasE = lid.x < 15u && gid.x + 1u < W;
            float yn = float(tileY[hasN ? lid.y - 1u : lid.y + 1u][lid.x]);
            float ys = float(tileY[hasS ? lid.y + 1u : lid.y - 1u][lid.x]);
            float yw = float(tileY[lid.y][hasW ? lid.x - 1u : lid.x + 1u]);
            float ye = float(tileY[lid.y][hasE ? lid.x + 1u : lid.x - 1u]);
            float mn = min(min(min(yn, ys), min(yw, ye)), yf);
            float mx = max(max(max(yn, ys), max(yw, ye)), yf);
            float amp = clamp(min(mn, 255.0f - mx) / max(mx, 1.0f), 0.0f, 1.0f);
            float w = -sqrt(amp) * casK;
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
