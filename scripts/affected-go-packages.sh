#!/usr/bin/env bash
# Reads changed file paths on stdin, one per line. Prints the Go packages whose
# tests those changes can affect: the changed packages and every package that
# depends on them, directly or through its tests.
#
# Module, vendored and test-data changes print ./... (everything).
set -euo pipefail

module=$(go list -m)
changed=" "
while IFS= read -r path || [[ -n "$path" ]]; do
  case "$path" in
    go.mod | go.sum | third_party/* | */testdata/*)
      echo ./...
      exit 0
      ;;
    cmd/* | internal/*) ;;
    *) continue ;;
  esac
  # An embedded file belongs to the closest folder above it that has Go code.
  dir=$(dirname "$path")
  while [[ "$dir" != . ]] && ! compgen -G "$dir/*.go" >/dev/null; do
    dir=$(dirname "$dir")
  done
  if [[ "$dir" == . ]]; then
    # The whole package is gone, so anything may have used it.
    echo ./...
    exit 0
  fi
  changed+="$module/$dir "
done
[[ "$changed" == " " ]] && exit 0

# Each package's test binary ("<package>.test") lists all it depends on. An
# entry built for a test carries a " [<package>.test]" suffix, dropped here.
go list -test -f '{{if and (not .ForTest) .Deps}}{{.ImportPath}}{{range .Deps}} {{.}}{{end}}{{end}}' ./... |
  awk -v changed="$changed" '
    $1 ~ /\.test$/ {
      for (i = 2; i <= NF; i++) if (index(changed, " " $i " ")) {
        sub(/\.test$/, "", $1); print $1; next
      }
    }'
