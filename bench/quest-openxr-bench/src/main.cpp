// main.cpp — Native Meta Quest 3 OpenXR 1.1 + OpenGL ES 3.2 PBR Benchmark APK.
// Loads the EXACT SAME .cxrscene binary (Khronos Sponza + ABeautifulGame,
// 1.76M-4.76M tris, 102 PBR textures) rendered on Apple M1 Max Metal so we can
// measure standalone Quest 3 (Snapdragon XR2 Gen 2) FPS, frame time, and
// fidelity apples-to-apples against OpenCloudXR wireless streaming.
#define XR_USE_PLATFORM_ANDROID
#define XR_USE_GRAPHICS_API_OPENGL_ES

#include <android/log.h>
#include <android_native_app_glue.h>
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl32.h>
#include <GLES2/gl2ext.h>
#include <jni.h>
#include <openxr/openxr.h>
#include <openxr/openxr_platform.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <string>
#include <vector>

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO,  "OpenXRBench", __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "OpenXRBench", __VA_ARGS__)

static double now_ms() {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec * 1e-6;
}

// ---------------- Shared .cxrscene binary structures ----------------
struct CxrHeader {
    char     magic[4];
    uint32_t version;
    uint32_t numVertices;
    uint32_t numIndices;
    uint32_t numDraws;
    uint32_t numMaterials;
    uint32_t numTextures;
    uint32_t reserved;
};

struct CxrDraw {
    uint32_t firstIndex;
    uint32_t indexCount;
    int32_t  materialIndex;
    uint32_t flags;
    float    aabbMin[3];
    float    aabbMax[3];
};

struct CxrMaterial {
    float   baseColor[4];
    float   metallic;
    float   roughness;
    float   alphaCutoff;
    float   emissive;
    int32_t baseColorTex;
    int32_t normalTex;
    int32_t mrTex;
    int32_t flags;
};

struct CxrTexHdr {
    uint32_t width;
    uint32_t height;
    uint32_t srgb;
    uint32_t dataBytes;
};

// ---------------- Minimal 4x4 column-major math ----------------
struct Mat4 { float m[16]; };

static Mat4 mat4_mul(const Mat4 &a, const Mat4 &b) {
    Mat4 r{};
    for (int c = 0; c < 4; c++) {
        for (int row = 0; row < 4; row++) {
            float s = 0.0f;
            for (int k = 0; k < 4; k++) s += a.m[k * 4 + row] * b.m[c * 4 + k];
            r.m[c * 4 + row] = s;
        }
    }
    return r;
}

static Mat4 mat4_proj_fov(const XrFovf &fov, float nearZ, float farZ) {
    float l = tanf(fov.angleLeft), r = tanf(fov.angleRight);
    float u = tanf(fov.angleUp),   d = tanf(fov.angleDown);
    float w = r - l, h = u - d;
    Mat4 p{};
    p.m[0]  = 2.0f / w;
    p.m[5]  = 2.0f / h;
    p.m[8]  = (r + l) / w;
    p.m[9]  = (u + d) / h;
    p.m[10] = -(farZ + nearZ) / (farZ - nearZ);
    p.m[11] = -1.0f;
    p.m[14] = -(2.0f * farZ * nearZ) / (farZ - nearZ);
    return p;
}

static Mat4 mat4_view_pose(const XrPosef &pose) {
    float x = pose.orientation.x, y = pose.orientation.y, z = pose.orientation.z, w = pose.orientation.w;
    float r00 = 1 - 2*(y*y + z*z), r01 = 2*(x*y - z*w),     r02 = 2*(x*z + y*w);
    float r10 = 2*(x*y + z*w),     r11 = 1 - 2*(x*x + z*z), r12 = 2*(y*z - x*w);
    float r20 = 2*(x*z - y*w),     r21 = 2*(y*z + x*w),     r22 = 1 - 2*(x*x + y*y);
    float tx = pose.position.x, ty = pose.position.y, tz = pose.position.z;
    Mat4 v{};
    v.m[0] = r00; v.m[4] = r10; v.m[8]  = r20; v.m[12] = -(r00*tx + r10*ty + r20*tz);
    v.m[1] = r01; v.m[5] = r11; v.m[9]  = r21; v.m[13] = -(r01*tx + r11*ty + r21*tz);
    v.m[2] = r02; v.m[6] = r12; v.m[10] = r22; v.m[14] = -(r02*tx + r12*ty + r22*tz);
    v.m[15] = 1.0f;
    return v;
}

static Mat4 mat4_light_vp(float sx, float sy, float sz) {
    float sl = sqrtf(sx*sx + sy*sy + sz*sz);
    sx /= sl; sy /= sl; sz /= sl;
    float tx = 0.0f, ty = 3.0f, tz = -2.5f;
    float ex = tx + sx * 20.0f, ey = ty + sy * 20.0f, ez = tz + sz * 20.0f;
    float zx = sx, zy = sy, zz = sz;
    float ux = 0.0f, uy = 1.0f, uz = 0.0f;
    float xx = uy*zz - uz*zy, xy = uz*zx - ux*zz, xz = ux*zy - uy*zx;
    float xl = sqrtf(xx*xx + xy*xy + xz*xz); xx /= xl; xy /= xl; xz /= xl;
    float yx = zy*xz - zz*xy, yy = zz*xx - zx*xz, yz = zx*xy - zy*xx;

    Mat4 V{};
    V.m[0]=xx; V.m[4]=xy; V.m[8]=xz;  V.m[12]=-(xx*ex+xy*ey+xz*ez);
    V.m[1]=yx; V.m[5]=yy; V.m[9]=yz;  V.m[13]=-(yx*ex+yy*ey+yz*ez);
    V.m[2]=zx; V.m[6]=zy; V.m[10]=zz; V.m[14]=-(zx*ex+zy*ey+zz*ez);
    V.m[15]=1.0f;

    float half = 15.0f, nearZ = 1.0f, farZ = 42.0f;
    Mat4 P{};
    P.m[0] = 1.0f / half;
    P.m[5] = 1.0f / half;
    P.m[10] = -2.0f / (farZ - nearZ);
    P.m[14] = -(farZ + nearZ) / (farZ - nearZ);
    P.m[15] = 1.0f;
    return mat4_mul(P, V);
}

static void extract_planes(const Mat4 &vp, float pl[6][4]) {
    auto row = [&](int r, int c) { return vp.m[c * 4 + r]; };
    for (int c = 0; c < 4; c++) {
        pl[0][c] = row(3, c) + row(0, c);
        pl[1][c] = row(3, c) - row(0, c);
        pl[2][c] = row(3, c) + row(1, c);
        pl[3][c] = row(3, c) - row(1, c);
        pl[4][c] = row(3, c) + row(2, c);
        pl[5][c] = row(3, c) - row(2, c);
    }
    for (int i = 0; i < 6; i++) {
        float l = sqrtf(pl[i][0]*pl[i][0] + pl[i][1]*pl[i][1] + pl[i][2]*pl[i][2]);
        if (l > 1e-6f) for (int c = 0; c < 4; c++) pl[i][c] /= l;
    }
}

static bool aabb_vis(const float mn[3], const float mx[3], const float pl[6][4]) {
    for (int i = 0; i < 6; i++) {
        float px = pl[i][0] >= 0 ? mx[0] : mn[0];
        float py = pl[i][1] >= 0 ? mx[1] : mn[1];
        float pz = pl[i][2] >= 0 ? mx[2] : mn[2];
        if (pl[i][0]*px + pl[i][1]*py + pl[i][2]*pz + pl[i][3] < 0.0f) return false;
    }
    return true;
}

// ---------------- GLSL ES 3.2 Shaders (Exact PBR parity with Metal) ----------------
static const char *SHADOW_VS = R"(#version 320 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=2) in vec2 aUV;
uniform mat4 uLightVP;
out vec2 vUV;
void main(){ vUV=aUV; gl_Position = uLightVP * vec4(aPos, 1.0); }
)";

static const char *SHADOW_FS = R"(#version 320 es
precision mediump float;
in vec2 vUV;
uniform sampler2D uBaseTex;
uniform vec4 uBaseColor;
uniform vec4 uPbrParams;
uniform ivec4 uTexFlags;
void main(){
    if ((uTexFlags.w & 1) != 0 && uTexFlags.x != 0) {
        float a = texture(uBaseTex, vUV).a * uBaseColor.a;
        if (a < max(uPbrParams.z, 0.35)) discard;
    }
}
)";

static const char *PBR_VS = R"(#version 320 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNrm;
layout(location=2) in vec2 aUV;
layout(location=3) in vec4 aTan;
uniform mat4 uVP;
uniform mat4 uLightVP;
out vec3 vWorldPos;
out vec3 vWorldNrm;
out vec4 vWorldTan;
out vec2 vUV;
out vec4 vShadowPos;
void main(){
    vWorldPos = aPos;
    vWorldNrm = aNrm;
    vWorldTan = aTan;
    vUV = aUV;
    vShadowPos = uLightVP * vec4(aPos + aNrm * 0.025, 1.0);
    gl_Position = uVP * vec4(aPos, 1.0);
}
)";

static const char *PBR_FS = R"(#version 320 es
precision highp float;
in vec3 vWorldPos;
in vec3 vWorldNrm;
in vec4 vWorldTan;
in vec2 vUV;
in vec4 vShadowPos;
out vec4 fragColor;

uniform vec4 uCamPos;
uniform vec4 uSunDir;
uniform vec4 uTorches[6];
uniform vec4 uBaseColor;
uniform vec4 uPbrParams;
uniform ivec4 uTexFlags;
uniform sampler2D uBaseTex;
uniform sampler2D uNormTex;
uniform sampler2D uMrTex;
uniform sampler2D uShadowMap;

float distGGX(float nh, float r){
    float a=r*r, a2=a*a, d=(nh*nh)*(a2-1.0)+1.0;
    return a2/max(3.14159265*d*d, 1e-5);
}
float geomSmith(float nv, float nl, float r){
    float k=(r+1.0); k=k*k*0.125;
    return (nv/max(nv*(1.0-k)+k,1e-5))*(nl/max(nl*(1.0-k)+k,1e-5));
}
vec3 fresnel(float ct, vec3 F0){
    return F0 + (1.0 - F0) * pow(clamp(1.0 - ct, 0.0, 1.0), 5.0);
}
vec3 evalLight(vec3 N, vec3 V, vec3 L, vec3 rad, vec3 alb, float met, float rgh, vec3 F0){
    float nl = max(dot(N, L), 0.0);
    if (nl <= 0.0) return vec3(0.0);
    vec3 H = normalize(V + L);
    float nv = max(dot(N, V), 0.001), nh = max(dot(N, H), 0.0), hv = max(dot(H, V), 0.0);
    vec3 F = fresnel(hv, F0);
    vec3 spec = (distGGX(nh, rgh) * geomSmith(nv, nl, rgh) * F) / max(4.0 * nv * nl, 0.001);
    vec3 kD = (1.0 - F) * (1.0 - met);
    return (kD * alb * 0.31830989 + spec) * rad * nl;
}
float sampleShadow(vec4 sp){
    vec3 sc = sp.xyz / max(sp.w, 1e-5) * 0.5 + 0.5;
    if (sc.x < 0.002 || sc.x > 0.998 || sc.y < 0.002 || sc.y > 0.998 || sc.z <= 0.0 || sc.z >= 1.0) return 1.0;
    float t = 1.0 / 2048.0, vis = 0.0;
    for (int dy = -1; dy <= 1; dy++)
        for (int dx = -1; dx <= 1; dx++) {
            float d = texture(uShadowMap, sc.xy + vec2(float(dx), float(dy)) * t).r;
            vis += (sc.z - 0.0012 <= d) ? 1.0 : 0.0;
        }
    return vis / 9.0;
}
vec3 aces(vec3 x){ return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14), 0.0, 1.0); }

void main(){
    vec4 bc = uBaseColor;
    if (uTexFlags.x != 0) bc *= texture(uBaseTex, vUV);
    if ((uTexFlags.w & 1) != 0 && bc.a < max(uPbrParams.z, 0.35)) discard;
    float met = clamp(uPbrParams.x, 0.0, 1.0);
    float rgh = clamp(uPbrParams.y, 0.06, 1.0);
    if (uTexFlags.z != 0) {
        vec4 mr = texture(uMrTex, vUV);
        rgh = clamp(rgh * mr.g, 0.06, 1.0);
        met = clamp(met * mr.b, 0.0, 1.0);
    }
    if ((uTexFlags.w & 4) != 0) { rgh = min(rgh, 0.12); met = max(met, 0.15); }
    vec3 N = normalize(vWorldNrm);
    if (!gl_FrontFacing) N = -N;
    if (uTexFlags.y != 0) {
        vec3 T = normalize(vWorldTan.xyz - N * dot(N, vWorldTan.xyz));
        vec3 B = cross(N, T) * vWorldTan.w;
        vec3 mn = texture(uNormTex, vUV).xyz * 2.0 - 1.0;
        N = normalize(T * mn.x + B * mn.y + N * mn.z);
    }
    vec3 V = normalize(uCamPos.xyz - vWorldPos);
    vec3 alb = bc.rgb;
    vec3 F0 = mix(vec3(0.04), alb, met);
    vec3 Lsun = normalize(uSunDir.xyz);
    float sh = sampleShadow(vShadowPos);
    vec3 Lo = evalLight(N, V, Lsun, vec3(3.4, 3.1, 2.65) * uSunDir.w * sh, alb, met, rgh, F0);
    for (int i = 0; i < 6; i++) {
        vec3 toL = uTorches[i].xyz - vWorldPos;
        float d2 = dot(toL, toL);
        if (d2 < 64.0) {
            float att = uTorches[i].w / (1.0 + 0.22 * d2);
            Lo += evalLight(N, V, toL * inversesqrt(max(d2, 0.04)), vec3(1.0, 0.56, 0.22) * att, alb, met, rgh, F0);
        }
    }
    float hemi = N.y * 0.5 + 0.5;
    vec3 ambD = mix(vec3(0.18, 0.15, 0.13), vec3(0.28, 0.36, 0.52), hemi);
    vec3 R = reflect(-V, N);
    vec3 envS = mix(vec3(0.22, 0.17, 0.14), vec3(0.55, 0.72, 0.98), pow(clamp(R.y*0.5+0.5, 0.0, 1.0), 0.7));
    envS += vec3(2.8, 2.4, 1.9) * pow(max(dot(R, Lsun), 0.0), mix(96.0, 8.0, rgh)) * sh * (1.0 - rgh*0.85);
    vec3 F = fresnel(max(dot(N, V), 0.0), F0);
    vec3 col = (1.0 - F) * (1.0 - met) * alb * ambD + F * envS * (1.0 - rgh*0.72) + Lo + alb * uPbrParams.w;
    fragColor = vec4(aces(col * 1.12), 1.0); // SRGB8_ALPHA8 swapchain hardware-encodes linear -> sRGB
}
)";

static GLuint compile_prog(const char *vs, const char *fs) {
    auto comp = [](GLenum type, const char *src) -> GLuint {
        GLuint s = glCreateShader(type);
        glShaderSource(s, 1, &src, nullptr);
        glCompileShader(s);
        GLint ok = 0; glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
        if (!ok) {
            char buf[512]; glGetShaderInfoLog(s, sizeof(buf), nullptr, buf);
            LOGE("Shader compile failed: %s", buf);
        }
        return s;
    };
    GLuint p = glCreateProgram();
    GLuint v = comp(GL_VERTEX_SHADER, vs), f = comp(GL_FRAGMENT_SHADER, fs);
    glAttachShader(p, v); glAttachShader(p, f); glLinkProgram(p);
    glDeleteShader(v); glDeleteShader(f);
    return p;
}

struct SceneGL {
    GLuint vao = 0, vbo = 0, ibo = 0;
    GLuint shadowFBO = 0, shadowTex = 0;
    GLuint shadowProg = 0, pbrProg = 0;
    GLuint dummyWhite = 0, dummyNorm = 0;
    std::vector<CxrDraw> draws;
    std::vector<CxrMaterial> mats;
    std::vector<GLuint> textures;
    uint32_t totalTris = 0;
    bool loaded = false;

    static GLuint make_solid(uint8_t r, uint8_t g, uint8_t b, uint8_t a, bool srgb) {
        GLuint t = 0; glGenTextures(1, &t); glBindTexture(GL_TEXTURE_2D, t);
        uint8_t px[4] = {r, g, b, a};
        glTexImage2D(GL_TEXTURE_2D, 0, srgb ? GL_SRGB8_ALPHA8 : GL_RGBA8, 1, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, px);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        return t;
    }

    bool load(const char *path) {
        FILE *fp = fopen(path, "rb");
        if (!fp) { LOGE("Cannot open scene: %s", path); return false; }
        CxrHeader hdr{};
        if (fread(&hdr, sizeof(hdr), 1, fp) != 1 || memcmp(hdr.magic, "CXRS", 4) != 0) {
            fclose(fp); LOGE("Bad CXRS header"); return false;
        }
        size_t vBytes = (size_t)hdr.numVertices * 48;
        size_t iBytes = (size_t)hdr.numIndices * 4;
        std::vector<uint8_t> vBuf(vBytes), iBuf(iBytes);
        draws.resize(hdr.numDraws);
        mats.resize(hdr.numMaterials);
        fread(vBuf.data(), 1, vBytes, fp);
        fread(iBuf.data(), 1, iBytes, fp);
        fread(draws.data(), sizeof(CxrDraw), hdr.numDraws, fp);
        fread(mats.data(), sizeof(CxrMaterial), hdr.numMaterials, fp);

        glGenVertexArrays(1, &vao); glBindVertexArray(vao);
        glGenBuffers(1, &vbo); glBindBuffer(GL_ARRAY_BUFFER, vbo);
        glBufferData(GL_ARRAY_BUFFER, (GLsizeiptr)vBytes, vBuf.data(), GL_STATIC_DRAW);
        glGenBuffers(1, &ibo); glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, ibo);
        glBufferData(GL_ELEMENT_ARRAY_BUFFER, (GLsizeiptr)iBytes, iBuf.data(), GL_STATIC_DRAW);
        glEnableVertexAttribArray(0); glVertexAttribPointer(0, 3, GL_FLOAT, GL_FALSE, 48, (void*)0);
        glEnableVertexAttribArray(1); glVertexAttribPointer(1, 3, GL_FLOAT, GL_FALSE, 48, (void*)12);
        glEnableVertexAttribArray(2); glVertexAttribPointer(2, 2, GL_FLOAT, GL_FALSE, 48, (void*)24);
        glEnableVertexAttribArray(3); glVertexAttribPointer(3, 4, GL_FLOAT, GL_FALSE, 48, (void*)32);
        glBindVertexArray(0);

        textures.resize(hdr.numTextures, 0);
        glGenTextures((GLsizei)hdr.numTextures, textures.data());
        for (uint32_t t = 0; t < hdr.numTextures; t++) {
            CxrTexHdr th{};
            fread(&th, sizeof(th), 1, fp);
            std::vector<uint8_t> pix(th.dataBytes);
            fread(pix.data(), 1, th.dataBytes, fp);
            glBindTexture(GL_TEXTURE_2D, textures[t]);
            glTexImage2D(GL_TEXTURE_2D, 0, th.srgb ? GL_SRGB8_ALPHA8 : GL_RGBA8,
                         (GLsizei)th.width, (GLsizei)th.height, 0, GL_RGBA, GL_UNSIGNED_BYTE, pix.data());
            glGenerateMipmap(GL_TEXTURE_2D);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR_MIPMAP_LINEAR);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_REPEAT);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_REPEAT);
        }
        fclose(fp);

        dummyWhite = make_solid(255, 255, 255, 255, true);
        dummyNorm  = make_solid(128, 128, 255, 255, false);

        // 2048x2048 Shadow Map FBO
        glGenTextures(1, &shadowTex); glBindTexture(GL_TEXTURE_2D, shadowTex);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_DEPTH_COMPONENT24, 2048, 2048, 0, GL_DEPTH_COMPONENT, GL_UNSIGNED_INT, nullptr);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        glGenFramebuffers(1, &shadowFBO);
        glBindFramebuffer(GL_FRAMEBUFFER, shadowFBO);
        glFramebufferTexture2D(GL_FRAMEBUFFER, GL_DEPTH_ATTACHMENT, GL_TEXTURE_2D, shadowTex, 0);
        glDrawBuffers(0, nullptr);
        glBindFramebuffer(GL_FRAMEBUFFER, 0);

        shadowProg = compile_prog(SHADOW_VS, SHADOW_FS);
        pbrProg    = compile_prog(PBR_VS, PBR_FS);
        totalTris  = hdr.numIndices / 3;
        loaded     = true;
        LOGI("LOADED %s: verts=%u tris=%u draws=%u mats=%u tex=%u",
             path, hdr.numVertices, totalTris, hdr.numDraws, hdr.numMaterials, hdr.numTextures);
        return true;
    }
};

struct AppState {
    bool resumed = false;
    bool destroyRequested = false;
};

static void onAppCmd(struct android_app *app, int32_t cmd) {
    auto *st = (AppState *)app->userData;
    if (cmd == APP_CMD_RESUME)  st->resumed = true;
    if (cmd == APP_CMD_PAUSE)   st->resumed = false;
    if (cmd == APP_CMD_DESTROY) st->destroyRequested = true;
}

void android_main(struct android_app *app) {
    AppState st{};
    app->userData = &st;
    app->onAppCmd = onAppCmd;

    // 1. Initialize OpenXR Android loader (mandatory on Meta Quest!)
    PFN_xrInitializeLoaderKHR xrInitLoader = nullptr;
    xrGetInstanceProcAddr(XR_NULL_HANDLE, "xrInitializeLoaderKHR", (PFN_xrVoidFunction *)&xrInitLoader);
    if (!xrInitLoader) { LOGE("xrInitializeLoaderKHR missing"); return; }
    XrLoaderInitInfoAndroidKHR initInfo{XR_TYPE_LOADER_INIT_INFO_ANDROID_KHR};
    initInfo.applicationVM = app->activity->vm;
    initInfo.applicationContext = app->activity->clazz;
    XrResult res = xrInitLoader((const XrLoaderInitInfoBaseHeaderKHR *)&initInfo);
    if (XR_FAILED(res)) { LOGE("xrInitializeLoaderKHR failed: %d", res); return; }

    // 2. Create OpenXR instance (GLES + optional 90Hz refresh rate)
    const char *exts[] = {
        XR_KHR_ANDROID_CREATE_INSTANCE_EXTENSION_NAME,
        XR_KHR_OPENGL_ES_ENABLE_EXTENSION_NAME,
        XR_FB_DISPLAY_REFRESH_RATE_EXTENSION_NAME,
    };
    XrInstanceCreateInfoAndroidKHR androidCI{XR_TYPE_INSTANCE_CREATE_INFO_ANDROID_KHR};
    androidCI.applicationVM = app->activity->vm;
    androidCI.applicationActivity = app->activity->clazz;
    XrInstanceCreateInfo instCI{XR_TYPE_INSTANCE_CREATE_INFO};
    instCI.next = &androidCI;
    strcpy(instCI.applicationInfo.applicationName, "OpenCloudXR-Bench");
    instCI.applicationInfo.applicationVersion = 1;
    strcpy(instCI.applicationInfo.engineName, "OpenCloudXR");
    instCI.applicationInfo.engineVersion = 1;
    instCI.applicationInfo.apiVersion = XR_API_VERSION_1_0;
    instCI.enabledExtensionCount = 3;
    instCI.enabledExtensionNames = exts;

    XrInstance instance = XR_NULL_HANDLE;
    res = xrCreateInstance(&instCI, &instance);
    if (XR_FAILED(res)) {
        instCI.enabledExtensionCount = 2; // fallback without refresh rate ext
        res = xrCreateInstance(&instCI, &instance);
    }
    if (XR_FAILED(res)) { LOGE("xrCreateInstance failed: %d", res); return; }

    XrSystemGetInfo sysGI{XR_TYPE_SYSTEM_GET_INFO};
    sysGI.formFactor = XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY;
    XrSystemId sysId = XR_NULL_SYSTEM_ID;
    res = xrGetSystem(instance, &sysGI, &sysId);
    if (XR_FAILED(res)) { LOGE("xrGetSystem failed: %d", res); return; }

    // Query GLES graphics requirements (required before session create!)
    PFN_xrGetOpenGLESGraphicsRequirementsKHR getReqs = nullptr;
    xrGetInstanceProcAddr(instance, "xrGetOpenGLESGraphicsRequirementsKHR", (PFN_xrVoidFunction *)&getReqs);
    XrGraphicsRequirementsOpenGLESKHR glReqs{XR_TYPE_GRAPHICS_REQUIREMENTS_OPENGL_ES_KHR};
    getReqs(instance, sysId, &glReqs);

    // 3. Create EGL + GLES 3.2 context
    EGLDisplay eglDpy = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    eglInitialize(eglDpy, nullptr, nullptr);
    const EGLint cfgAttribs[] = {
        EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
        EGL_DEPTH_SIZE, 24, EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_NONE
    };
    EGLConfig eglCfg = nullptr; EGLint nCfg = 0;
    eglChooseConfig(eglDpy, cfgAttribs, &eglCfg, 1, &nCfg);
    const EGLint ctxAttribs[] = { EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE };
    EGLContext eglCtx = eglCreateContext(eglDpy, eglCfg, EGL_NO_CONTEXT, ctxAttribs);
    const EGLint pbAttribs[] = { EGL_WIDTH, 16, EGL_HEIGHT, 16, EGL_NONE };
    EGLSurface eglSurf = eglCreatePbufferSurface(eglDpy, eglCfg, pbAttribs);
    eglMakeCurrent(eglDpy, eglSurf, eglSurf, eglCtx);
    LOGI("GLES Renderer: %s | Version: %s", glGetString(GL_RENDERER), glGetString(GL_VERSION));

    // 4. Create OpenXR session + request 90 Hz
    XrGraphicsBindingOpenGLESAndroidKHR gBind{XR_TYPE_GRAPHICS_BINDING_OPENGL_ES_ANDROID_KHR};
    gBind.display = eglDpy; gBind.config = eglCfg; gBind.context = eglCtx;
    XrSessionCreateInfo sessCI{XR_TYPE_SESSION_CREATE_INFO};
    sessCI.next = &gBind; sessCI.systemId = sysId;
    XrSession session = XR_NULL_HANDLE;
    res = xrCreateSession(instance, &sessCI, &session);
    if (XR_FAILED(res)) { LOGE("xrCreateSession failed: %d", res); return; }

    PFN_xrRequestDisplayRefreshRateFB reqRate = nullptr;
    if (XR_SUCCEEDED(xrGetInstanceProcAddr(instance, "xrRequestDisplayRefreshRateFB", (PFN_xrVoidFunction *)&reqRate)) && reqRate) {
        reqRate(session, 90.0f);
    }

    XrReferenceSpaceCreateInfo spaceCI{XR_TYPE_REFERENCE_SPACE_CREATE_INFO};
    spaceCI.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_LOCAL_FLOOR;
    spaceCI.poseInReferenceSpace.orientation.w = 1.0f;
    XrSpace appSpace = XR_NULL_HANDLE;
    if (XR_FAILED(xrCreateReferenceSpace(session, &spaceCI, &appSpace))) {
        spaceCI.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_LOCAL;
        xrCreateReferenceSpace(session, &spaceCI, &appSpace);
    }

    // 5. Create stereo swapchains at Quest 3 native recommended resolution (or 2048x2048 parity!)
    uint32_t viewCount = 0;
    xrEnumerateViewConfigurationViews(instance, sysId, XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO, 0, &viewCount, nullptr);
    std::vector<XrViewConfigurationView> vcfg(viewCount, {XR_TYPE_VIEW_CONFIGURATION_VIEW});
    xrEnumerateViewConfigurationViews(instance, sysId, XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO, viewCount, &viewCount, vcfg.data());

    const int eyeW = (int)vcfg[0].recommendedImageRectWidth;
    const int eyeH = (int)vcfg[0].recommendedImageRectHeight;
    LOGI("OpenXR Recommended Eye Swapchain: %dx%d (max %dx%d), sampleCount=%u",
         eyeW, eyeH, vcfg[0].maxImageRectWidth, vcfg[0].maxImageRectHeight, vcfg[0].recommendedSwapchainSampleCount);

    struct EyeSC {
        XrSwapchain sc = XR_NULL_HANDLE;
        std::vector<XrSwapchainImageOpenGLESKHR> imgs;
        GLuint msaaFBO = 0, msaaColorRB = 0, msaaDepthRB = 0, resolveFBO = 0;
    } eyes[2];

    for (int e = 0; e < 2; e++) {
        XrSwapchainCreateInfo sci{XR_TYPE_SWAPCHAIN_CREATE_INFO};
        sci.usageFlags = XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT | XR_SWAPCHAIN_USAGE_SAMPLED_BIT;
        sci.format = GL_SRGB8_ALPHA8;
        sci.sampleCount = 1;
        sci.width = (uint32_t)eyeW;
        sci.height = (uint32_t)eyeH;
        sci.faceCount = 1; sci.arraySize = 1; sci.mipCount = 1;
        xrCreateSwapchain(session, &sci, &eyes[e].sc);
        uint32_t cnt = 0;
        xrEnumerateSwapchainImages(eyes[e].sc, 0, &cnt, nullptr);
        eyes[e].imgs.resize(cnt, {XR_TYPE_SWAPCHAIN_IMAGE_OPENGL_ES_KHR});
        xrEnumerateSwapchainImages(eyes[e].sc, cnt, &cnt, (XrSwapchainImageBaseHeader *)eyes[e].imgs.data());

        // 4x MSAA FBO (matches M1 Max Metal 4x MSAA!) resolving into SRGB8_ALPHA8 OpenXR swapchain
        glGenFramebuffers(1, &eyes[e].msaaFBO);
        glBindFramebuffer(GL_FRAMEBUFFER, eyes[e].msaaFBO);
        glGenRenderbuffers(1, &eyes[e].msaaColorRB);
        glBindRenderbuffer(GL_RENDERBUFFER, eyes[e].msaaColorRB);
        glRenderbufferStorageMultisample(GL_RENDERBUFFER, 4, GL_SRGB8_ALPHA8, eyeW, eyeH);
        glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_RENDERBUFFER, eyes[e].msaaColorRB);
        glGenRenderbuffers(1, &eyes[e].msaaDepthRB);
        glBindRenderbuffer(GL_RENDERBUFFER, eyes[e].msaaDepthRB);
        glRenderbufferStorageMultisample(GL_RENDERBUFFER, 4, GL_DEPTH_COMPONENT24, eyeW, eyeH);
        glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_ATTACHMENT, GL_RENDERBUFFER, eyes[e].msaaDepthRB);
        glGenFramebuffers(1, &eyes[e].resolveFBO);
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
    }

    // 6. Load the EXACT SAME .cxrscene binary as Apple M1 Max Metal!
    SceneGL scene;
    const char *candidates[] = {
        "/sdcard/Android/data/com.simnova.opencloudxr.bench/files/sponza_chess.cxrscene",
        "/sdcard/Android/data/com.simnova.opencloudxr.bench/files/sponza_chess_1x.cxrscene",
    };
    for (const char *p : candidates) {
        if (scene.load(p)) break;
    }

    bool running = false;
    bool captureMode = false;
    bool capturedOnce = false;
    if (FILE *cf = fopen("/sdcard/Android/data/com.simnova.opencloudxr.bench/files/capture_eye0.flag", "rb")) {
        fclose(cf);
        captureMode = true;
        LOGI("Capture mode enabled: deterministic standing courtyard pose + Eye-0 PPM readback");
    }
    uint64_t frameCount = 0;
    double tStart = now_ms(), lastLog = tStart;
    std::vector<double> frameMsHist;
    frameMsHist.reserve(256);

    while (!st.destroyRequested) {
        int ev = 0; android_poll_source *src = nullptr;
        while (ALooper_pollOnce(running ? 0 : 10, nullptr, &ev, (void **)&src) >= 0) {
            if (src) src->process(app, src);
            if (app->destroyRequested) st.destroyRequested = true;
        }
        XrEventDataBuffer evBuf{XR_TYPE_EVENT_DATA_BUFFER};
        while (xrPollEvent(instance, &evBuf) == XR_SUCCESS) {
            if (evBuf.type == XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED) {
                auto *sc = (XrEventDataSessionStateChanged *)&evBuf;
                if (sc->state == XR_SESSION_STATE_READY) {
                    XrSessionBeginInfo bi{XR_TYPE_SESSION_BEGIN_INFO};
                    bi.primaryViewConfigurationType = XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
                    if (XR_SUCCEEDED(xrBeginSession(session, &bi))) { running = true; LOGI("OpenXR session READY -> RUNNING"); }
                } else if (sc->state == XR_SESSION_STATE_STOPPING) {
                    xrEndSession(session); running = false;
                } else if (sc->state == XR_SESSION_STATE_EXITING || sc->state == XR_SESSION_STATE_LOSS_PENDING) {
                    st.destroyRequested = true;
                }
            }
            evBuf = {XR_TYPE_EVENT_DATA_BUFFER};
        }
        if (!running) continue;

        double fT0 = now_ms();
        XrFrameWaitInfo wi{XR_TYPE_FRAME_WAIT_INFO};
        XrFrameState fs{XR_TYPE_FRAME_STATE};
        xrWaitFrame(session, &wi, &fs);
        XrFrameBeginInfo bi{XR_TYPE_FRAME_BEGIN_INFO};
        xrBeginFrame(session, &bi);

        std::vector<XrCompositionLayerBaseHeader *> layers;
        XrCompositionLayerProjection projLayer{XR_TYPE_COMPOSITION_LAYER_PROJECTION};
        XrCompositionLayerProjectionView projViews[2]{};

        if (fs.shouldRender && scene.loaded) {
            XrViewLocateInfo li{XR_TYPE_VIEW_LOCATE_INFO};
            li.viewConfigurationType = XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
            li.displayTime = fs.predictedDisplayTime;
            li.space = appSpace;
            XrViewState vs{XR_TYPE_VIEW_STATE};
            XrView views[2] = {{XR_TYPE_VIEW}, {XR_TYPE_VIEW}};
            uint32_t vc = 2;
            xrLocateViews(session, &li, &vs, 2, &vc, views);

            float tSec = captureMode ? 2.0f : (float)((fT0 - tStart) * 0.001);
            float sx = 0.32f + 0.08f * sinf(tSec * 0.15f), sy = 0.88f, sz = 0.25f;
            Mat4 lightVP = mat4_light_vp(sx, sy, sz);

            // Pass 1: 2048x2048 shadow map every 4th frame (exact parity with Metal!)
            if (frameCount == 0 || (frameCount & 3u) == 0u) {
                glBindFramebuffer(GL_FRAMEBUFFER, scene.shadowFBO);
                glViewport(0, 0, 2048, 2048);
                glEnable(GL_DEPTH_TEST); glDepthMask(GL_TRUE);
                glClear(GL_DEPTH_BUFFER_BIT);
                glUseProgram(scene.shadowProg);
                glUniformMatrix4fv(glGetUniformLocation(scene.shadowProg, "uLightVP"), 1, GL_FALSE, lightVP.m);
                glUniform1i(glGetUniformLocation(scene.shadowProg, "uBaseTex"), 0);
                glBindVertexArray(scene.vao);
                int lastMat = -1;
                for (const auto &dr : scene.draws) {
                    if (dr.materialIndex != lastMat) {
                        lastMat = dr.materialIndex;
                        const auto &m = scene.mats[lastMat];
                        glUniform4fv(glGetUniformLocation(scene.shadowProg, "uBaseColor"), 1, m.baseColor);
                        glUniform4f(glGetUniformLocation(scene.shadowProg, "uPbrParams"), m.metallic, m.roughness, m.alphaCutoff, m.emissive);
                        glUniform4i(glGetUniformLocation(scene.shadowProg, "uTexFlags"), m.baseColorTex >= 0 ? 1 : 0, 0, 0, m.flags);
                        glActiveTexture(GL_TEXTURE0);
                        glBindTexture(GL_TEXTURE_2D, m.baseColorTex >= 0 ? scene.textures[m.baseColorTex] : scene.dummyWhite);
                    }
                    glDrawElements(GL_TRIANGLES, (GLsizei)dr.indexCount, GL_UNSIGNED_INT, (void *)((uintptr_t)dr.firstIndex * 4));
                }
            }

            float torches[6 * 4] = {
                -3.4f, 2.2f, -1.5f, 3.8f + 0.55f * sinf(tSec * 7.3f),
                 3.4f, 2.2f, -1.5f, 3.8f + 0.55f * sinf(tSec * 6.9f + 1.1f),
                -3.4f, 2.2f, -6.5f, 4.2f + 0.60f * sinf(tSec * 8.1f + 2.3f),
                 3.4f, 2.2f, -6.5f, 4.2f + 0.60f * sinf(tSec * 7.7f + 3.4f),
                -3.4f, 2.2f,  3.5f, 3.5f + 0.50f * sinf(tSec * 6.5f + 4.2f),
                 3.4f, 2.2f,  3.5f, 3.5f + 0.50f * sinf(tSec * 7.1f + 5.1f),
            };

            uint64_t drawnTris = 0;
            uint32_t drawnCalls = 0;
            glUseProgram(scene.pbrProg);
            GLint locVP = glGetUniformLocation(scene.pbrProg, "uVP");
            GLint locLVP = glGetUniformLocation(scene.pbrProg, "uLightVP");
            GLint locCam = glGetUniformLocation(scene.pbrProg, "uCamPos");
            GLint locSun = glGetUniformLocation(scene.pbrProg, "uSunDir");
            GLint locTor = glGetUniformLocation(scene.pbrProg, "uTorches");
            GLint locBC  = glGetUniformLocation(scene.pbrProg, "uBaseColor");
            GLint locPP  = glGetUniformLocation(scene.pbrProg, "uPbrParams");
            GLint locTF  = glGetUniformLocation(scene.pbrProg, "uTexFlags");
            glUniformMatrix4fv(locLVP, 1, GL_FALSE, lightVP.m);
            glUniform4f(locSun, sx, sy, sz, 1.15f);
            glUniform4fv(locTor, 6, torches);
            glUniform1i(glGetUniformLocation(scene.pbrProg, "uBaseTex"), 0);
            glUniform1i(glGetUniformLocation(scene.pbrProg, "uNormTex"), 1);
            glUniform1i(glGetUniformLocation(scene.pbrProg, "uMrTex"), 2);
            glUniform1i(glGetUniformLocation(scene.pbrProg, "uShadowMap"), 3);
            glActiveTexture(GL_TEXTURE3); glBindTexture(GL_TEXTURE_2D, scene.shadowTex);
            glBindVertexArray(scene.vao);

            for (int e = 0; e < 2; e++) {
                uint32_t imgIdx = 0;
                XrSwapchainImageAcquireInfo ai{XR_TYPE_SWAPCHAIN_IMAGE_ACQUIRE_INFO};
                xrAcquireSwapchainImage(eyes[e].sc, &ai, &imgIdx);
                XrSwapchainImageWaitInfo swi{XR_TYPE_SWAPCHAIN_IMAGE_WAIT_INFO};
                swi.timeout = XR_INFINITE_DURATION;
                xrWaitSwapchainImage(eyes[e].sc, &swi);

                glBindFramebuffer(GL_FRAMEBUFFER, eyes[e].msaaFBO);
                glViewport(0, 0, eyeW, eyeH);
                glEnable(GL_DEPTH_TEST); glDepthMask(GL_TRUE);
                glClearColor(0.28f, 0.48f, 0.78f, 1.0f);
                glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);

                // Keep camera anchored around standing courtyard center (0, 1.6, 0) + real HMD pose
                XrPosef pose = views[e].pose;
                XrFovf fov = views[e].fov;
                if (captureMode) {
                    pose.orientation = {0.0f, 0.0f, 0.0f, 1.0f};
                    pose.position = {e == 0 ? -0.032f : 0.032f, 1.60f, 0.0f};
                    float aspect = (float)eyeW / (float)eyeH;
                    fov.angleLeft  = -atanf(aspect);
                    fov.angleRight =  atanf(aspect);
                    fov.angleDown  = -atanf(1.0f);
                    fov.angleUp    =  atanf(1.0f);
                }
                Mat4 V = mat4_view_pose(pose);
                Mat4 P = mat4_proj_fov(fov, 0.05f, 100.0f);
                Mat4 VP = mat4_mul(P, V);
                float planes[6][4];
                extract_planes(VP, planes);

                glUniformMatrix4fv(locVP, 1, GL_FALSE, VP.m);
                glUniform4f(locCam, pose.position.x, pose.position.y, pose.position.z, tSec);

                int lastMat = -1;
                for (const auto &dr : scene.draws) {
                    if (!aabb_vis(dr.aabbMin, dr.aabbMax, planes)) continue;
                    if (dr.materialIndex != lastMat) {
                        lastMat = dr.materialIndex;
                        const auto &m = scene.mats[lastMat];
                        if (m.flags & 2) glDisable(GL_CULL_FACE); else glEnable(GL_CULL_FACE);
                        glUniform4fv(locBC, 1, m.baseColor);
                        glUniform4f(locPP, m.metallic, m.roughness, m.alphaCutoff, m.emissive);
                        glUniform4i(locTF, m.baseColorTex >= 0 ? 1 : 0, m.normalTex >= 0 ? 1 : 0, m.mrTex >= 0 ? 1 : 0, m.flags);
                        glActiveTexture(GL_TEXTURE0); glBindTexture(GL_TEXTURE_2D, m.baseColorTex >= 0 ? scene.textures[m.baseColorTex] : scene.dummyWhite);
                        glActiveTexture(GL_TEXTURE1); glBindTexture(GL_TEXTURE_2D, m.normalTex >= 0    ? scene.textures[m.normalTex]    : scene.dummyNorm);
                        glActiveTexture(GL_TEXTURE2); glBindTexture(GL_TEXTURE_2D, m.mrTex >= 0        ? scene.textures[m.mrTex]        : scene.dummyWhite);
                    }
                    glDrawElements(GL_TRIANGLES, (GLsizei)dr.indexCount, GL_UNSIGNED_INT, (void *)((uintptr_t)dr.firstIndex * 4));
                    drawnTris += dr.indexCount / 3;
                    drawnCalls++;
                }

                // Resolve 4x MSAA renderbuffer -> OpenXR SRGB8_ALPHA8 swapchain texture
                glBindFramebuffer(GL_READ_FRAMEBUFFER, eyes[e].msaaFBO);
                glBindFramebuffer(GL_DRAW_FRAMEBUFFER, eyes[e].resolveFBO);
                glFramebufferTexture2D(GL_DRAW_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, eyes[e].imgs[imgIdx].image, 0);
                glBlitFramebuffer(0, 0, eyeW, eyeH, 0, 0, eyeW, eyeH, GL_COLOR_BUFFER_BIT, GL_NEAREST);

                if (captureMode && !capturedOnce && e == 0 && frameCount >= 8) {
                    glBindFramebuffer(GL_READ_FRAMEBUFFER, eyes[e].resolveFBO);
                    std::vector<uint8_t> rgba((size_t)eyeW * (size_t)eyeH * 4);
                    glReadPixels(0, 0, eyeW, eyeH, GL_RGBA, GL_UNSIGNED_BYTE, rgba.data());
                    FILE *out = fopen("/sdcard/Android/data/com.simnova.opencloudxr.bench/files/quest3_native_eye0.ppm", "wb");
                    if (out) {
                        fprintf(out, "P6\n%d %d\n255\n", eyeW, eyeH);
                        std::vector<uint8_t> row((size_t)eyeW * 3);
                        for (int y = eyeH - 1; y >= 0; y--) {
                            const uint8_t *src = &rgba[(size_t)y * (size_t)eyeW * 4];
                            for (int x = 0; x < eyeW; x++) {
                                row[x * 3 + 0] = src[x * 4 + 0];
                                row[x * 3 + 1] = src[x * 4 + 1];
                                row[x * 3 + 2] = src[x * 4 + 2];
                            }
                            fwrite(row.data(), 1, row.size(), out);
                        }
                        fclose(out);
                        capturedOnce = true;
                        LOGI("CAPTURED_NATIVE_EYE0 %dx%d -> quest3_native_eye0.ppm", eyeW, eyeH);
                    }
                }
                glBindFramebuffer(GL_FRAMEBUFFER, 0);

                XrSwapchainImageReleaseInfo ri{XR_TYPE_SWAPCHAIN_IMAGE_RELEASE_INFO};
                xrReleaseSwapchainImage(eyes[e].sc, &ri);

                projViews[e].type = XR_TYPE_COMPOSITION_LAYER_PROJECTION_VIEW;
                projViews[e].pose = views[e].pose;
                projViews[e].fov  = views[e].fov;
                projViews[e].subImage.swapchain = eyes[e].sc;
                projViews[e].subImage.imageRect = {{0, 0}, {eyeW, eyeH}};
            }

            projLayer.space = appSpace;
            projLayer.viewCount = 2;
            projLayer.views = projViews;
            layers.push_back((XrCompositionLayerBaseHeader *)&projLayer);

            double fMs = now_ms() - fT0;
            frameMsHist.push_back(fMs);
            frameCount++;
            double now = now_ms();
            if (now - lastLog >= 1000.0 && !frameMsHist.empty()) {
                std::sort(frameMsHist.begin(), frameMsHist.end());
                double p50 = frameMsHist[frameMsHist.size() / 2];
                double p95 = frameMsHist[(size_t)(frameMsHist.size() * 0.95)];
                double fps = (double)frameMsHist.size() * 1000.0 / (now - lastLog);
                LOGI("QUEST3_NATIVE_OPENXR fps=%.1f frameMs_p50=%.2f frameMs_p95=%.2f eye=%dx%d msaa=4x stereoTris=%llu draws=%u sceneTris=%u",
                     fps, p50, p95, eyeW, eyeH, (unsigned long long)drawnTris, drawnCalls, scene.totalTris);
                frameMsHist.clear();
                lastLog = now;
            }
        }

        XrFrameEndInfo ei{XR_TYPE_FRAME_END_INFO};
        ei.displayTime = fs.predictedDisplayTime;
        ei.environmentBlendMode = XR_ENVIRONMENT_BLEND_MODE_OPAQUE;
        ei.layerCount = (uint32_t)layers.size();
        ei.layers = layers.data();
        xrEndFrame(session, &ei);
    }
}
