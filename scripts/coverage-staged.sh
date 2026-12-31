#!/bin/sh
# Check the test coverage of the lines this branch adds, before SonarQube does
# on the pull request. Runs the tests of the changed packages, as CI does.

FILES=$(node scripts/new-coverage.mjs files) || exit 1
[ -n "$FILES" ] || exit 0

OUT=$(mktemp -d "${TMPDIR:-/tmp}/opencloudxr-coverage.XXXXXX") || exit 1
trap 'rm -rf "$OUT"' EXIT

run() {
  "$@" >"$OUT/log" 2>&1 || {
    cat "$OUT/log"
    exit 1
  }
}

set --
PACKAGES=$(printf '%s\n' "$FILES" | sed -n 's|^\(.*\)/[^/]*\.go$|./\1|p' | sort -u)
if [ -n "$PACKAGES" ]; then
  # shellcheck disable=SC2086 # one argument per package
  run go test -coverprofile="$OUT/go.out" $PACKAGES
  set -- "$@" "$OUT/go.out"
fi
if printf '%s\n' "$FILES" | grep -Eq '\.m?js$'; then
  run node --test --experimental-test-coverage --test-reporter=lcov \
    --test-reporter-destination="$OUT/js.lcov" internal/viewer/test/*.test.mjs
  set -- "$@" "$OUT/js.lcov"
fi
node scripts/new-coverage.mjs check "$@"
