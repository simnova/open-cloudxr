#!/bin/sh
# Run the real Apple Silicon Metal + VideoToolbox hevc.rtvc foveated optical benchmark
# (no VR headset required).
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$HERE/.." && pwd)
CLANG="${CLANG:-clang}"
SDK="${MACOSX_SDK:-$(xcrun --show-sdk-path 2>/dev/null || echo /Library/Developer/CommandLineTools/SDKs/MacOSX.sdk)}"

"$CLANG" -isysroot "$SDK" -mmacosx-version-min=14.0 -fobjc-arc -O2 -Wall -Wextra \
  "$HERE/fov_rtvc_bench.m" \
  -framework Foundation -framework Metal -framework CoreVideo -framework CoreMedia -framework VideoToolbox \
  -o "$HERE/fov_rtvc_bench"

"$HERE/fov_rtvc_bench" "$ROOT/internal/encoder/shaders/foveated_bgra_nv12.metal" "$HERE/FOV-RTVC-RESULT.json"
