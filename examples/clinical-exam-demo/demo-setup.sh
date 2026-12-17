#!/bin/bash
# Invoked by make demo-setup from the repository root.
set -euo pipefail
cd "$(dirname "$0")"
if [[ $(uname -sm) != "Darwin arm64" ]]; then
  echo 'This preset requires an Apple Silicon Mac running a native arm64 shell.' >&2
  exit 1
fi
xcode-select -p >/dev/null || { echo 'Install Apple developer tools with xcode-select --install first.' >&2; exit 1; }
install_missing() {
  if [[ ${DEMO_NO_BREW:-0} == 1 ]] || ! command -v brew >/dev/null; then
    echo "Missing dependency. Install Homebrew or run the equivalent of brew install $*" >&2
    exit 1
  fi
  brew install "$@"
}
for pair in node:node npm:node uv:uv go:go llama-server:llama.cpp espeak-ng:espeak-ng ffmpeg:ffmpeg ffprobe:ffmpeg; do
  command -v "${pair%%:*}" >/dev/null || install_missing "${pair#*:}"
done
command -v adb >/dev/null || install_missing --cask android-platform-tools
[[ -x '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' ]] || install_missing --cask google-chrome
node -e 'if (+process.versions.node.split(".")[0]<22) {console.error("Select Node.js 22 or later.");process.exit(1)}'
make -C ../.. build
npm ci --no-audit --no-fund --ignore-scripts
npm run vendor
node demo-assets.mjs
for env in mlx tts-mlx; do
  dir=".venv-$env"
  if [[ ! -x "$dir/bin/python" ]]; then
    uv venv --python 3.13 "$dir"
  fi
  uv pip install --python "$dir/bin/python" -r "requirements-$env.lock"
done
.venv-mlx/bin/python -u demo-models.py
node demo-doctor.mjs --offline
echo 'Ready. Connect an awake Quest 3 and run make demo or make demo-record from the repository root.'
