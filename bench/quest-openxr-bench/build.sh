#!/usr/bin/env bash
# Zero-Gradle CLI build script for the Meta Quest 3 native OpenXR + GLES3 APK.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
SDK="/opt/homebrew/share/android-commandlinetools"
NDK="/opt/homebrew/share/android-ndk"
BT="$SDK/build-tools/34.0.0"
PLATFORM="$SDK/platforms/android-34/android.jar"
OPENXR="/Users/patrick/.gemini/antigravity/scratch/opencloudxr-assets/openxr"
CLANG="$NDK/toolchains/llvm/prebuilt/darwin-x86_64/bin/aarch64-linux-android34-clang++"
CC="$NDK/toolchains/llvm/prebuilt/darwin-x86_64/bin/aarch64-linux-android34-clang"
GLUE="$NDK/sources/android/native_app_glue"

OUT="$ROOT/build"
rm -rf "$OUT"
mkdir -p "$OUT/apk/lib/arm64-v8a"

echo "[1/4] Compiling native_app_glue + OpenXR PBR benchmark (arm64-v8a)..."
"$CC" -O2 -fPIC -c "$GLUE/android_native_app_glue.c" -o "$OUT/glue.o"
"$CLANG" -O2 -std=c++17 -shared -fPIC \
  -I"$OPENXR/prefab/modules/headers/include" \
  -I"$GLUE" \
  "$ROOT/src/main.cpp" "$OUT/glue.o" \
  "$OPENXR/jni/arm64-v8a/libopenxr_loader.so" \
  -static-libstdc++ -u ANativeActivity_onCreate \
  -landroid -llog -lEGL -lGLESv3 -lm \
  -Wl,-rpath,'$ORIGIN' \
  -o "$OUT/apk/lib/arm64-v8a/libopenxr_bench.so"

cp "$OPENXR/jni/arm64-v8a/libopenxr_loader.so" "$OUT/apk/lib/arm64-v8a/"

echo "[2/4] Packaging APK with aapt2..."
"$BT/aapt2" link \
  -o "$OUT/unaligned.apk" \
  -I "$PLATFORM" \
  --manifest "$ROOT/AndroidManifest.xml" \
  --min-sdk-version 29 \
  --target-sdk-version 34 \
  --auto-add-overlay

(cd "$OUT/apk" && zip -q -0 -r "$OUT/unaligned.apk" lib)

echo "[3/4] Zipaligning..."
"$BT/zipalign" -f -p 4 "$OUT/unaligned.apk" "$OUT/aligned.apk"

KEYSTORE="$OUT/debug.keystore"
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v -keystore "$KEYSTORE" -storepass android -alias androiddebugkey \
    -keypass android -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=OpenCloudXR,O=Simnova,C=US" >/dev/null 2>&1
fi

echo "[4/4] Signing APK..."
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android \
  --out "$OUT/openxr-bench.apk" "$OUT/aligned.apk"

ls -lh "$OUT/openxr-bench.apk"
echo "READY: $OUT/openxr-bench.apk"
