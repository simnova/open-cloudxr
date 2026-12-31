#!/bin/sh
# Check the coverage of the lines this branch adds, before SonarQube does on the
# pull request. Runs the tests of the changed packages, as CI does.

if git merge-base --is-ancestor MERGE_HEAD origin/main 2>/dev/null; then
  # Merging main into the branch: what differs from main is the branch's own.
  BASE=MERGE_HEAD
elif git rev-parse -q --verify MERGE_HEAD >/dev/null; then
  echo "SKIPPED: coverage is not checked when merging another branch"
  exit 0
else
  BASE=$(git merge-base origin/main HEAD 2>/dev/null)
fi
[ -n "$BASE" ] || {
  echo "SKIPPED: no origin/main here, so coverage of the new lines was not checked"
  exit 0
}

new_coverage() {
  git -c core.quotePath=false diff --cached -U0 --no-color --no-ext-diff --no-renames \
    --diff-filter=d --src-prefix=a/ --dst-prefix=b/ "$BASE" | node scripts/new-coverage.mjs "$@"
}

FILES=$(new_coverage files) || exit 1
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
new_coverage check "$@"
