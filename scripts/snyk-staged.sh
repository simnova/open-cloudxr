#!/bin/sh
# Run the Snyk checks from .github/workflows/snyk.yml that the staged files can
# affect: dependencies when a package file is staged, code when source is.
# Snyk Code uploads the source to Snyk, as the pull request check does.
# Blocks the commit only when Snyk reports a vulnerability. A missing CLI, a
# missing sign-in or a scan that could not run prints SKIPPED and lets the
# commit go on, because the pull request check still runs.
# Set up once per machine: npm install -g snyk && snyk auth

ORG=1bba1810-90d1-4e80-9b9b-d92f47a79060
STAGED=$(git diff --cached --name-only --no-renames)

scan() { # name, then the snyk arguments
  name=$1
  shift
  out=$(snyk "$@" --org="$ORG" </dev/null 2>&1)
  case $? in
    0) echo "$name: no vulnerabilities" ;;
    1) # the CLI's documented exit code for "vulnerabilities found"
      printf '%s\n' "$out" >&2
      exit 1
      ;;
    *) echo "SKIPPED: $name could not run (signed out? run: snyk auth)" >&2 ;;
  esac
}

touches() { printf '%s\n' "$STAGED" | grep -Eq "$1"; }

DEPENDENCIES='^go\.(mod|sum)$'
SOURCE='^(cmd|internal)/.*\.(go|js)$'
touches "$DEPENDENCIES|$SOURCE" || exit 0
if ! snyk --version >/dev/null 2>&1; then
  echo "SKIPPED: the Snyk CLI is not installed, so Snyk did not check this commit" >&2
  exit 0
fi

if touches "$DEPENDENCIES"; then
  scan 'Snyk dependencies' test --severity-threshold=medium
fi
if touches "$SOURCE"; then
  for dir in cmd internal; do
    if touches "^$dir/"; then
      scan "Snyk code ($dir)" code test --severity-threshold=medium "$dir"
    fi
  done
fi
