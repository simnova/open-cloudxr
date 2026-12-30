#!/usr/bin/env bash
# Reads changed file paths on stdin, one per line. Prints "false" when no file
# can affect the macOS CI job, otherwise "true".
#
# Only paths that the Linux jobs fully cover are listed. Anything else, a path
# nobody thought of, or an empty list means "true".
set -euo pipefail

seen=false
while IFS= read -r path || [[ -n "$path" ]]; do
  seen=true
  case "$path" in
    examples/* | docs/* | tools/*) ;;
    internal/viewer/web/* | internal/viewer/test/* | internal/urlbridge/webxr_shim.js) ;;
    README.md | CHANGELOG.md | CONTRIBUTING.md | AGENTS.md) ;;
    *)
      echo true
      exit 0
      ;;
  esac
done
if $seen; then echo false; else echo true; fi
