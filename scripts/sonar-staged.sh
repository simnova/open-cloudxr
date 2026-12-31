#!/bin/sh
# Scan the staged files for secrets with the SonarQube CLI before a commit.
# The scan runs on this machine. It blocks the commit only when it finds a
# secret: a missing CLI, a missing sign-in or a scan that could not run prints
# SKIPPED and lets the commit go on.
# Bugs and vulnerabilities are not checked here: that needs SonarQube's paid
# Vortex analysis. The SonarQube check on the pull request covers them.
# Set up once per machine: brew install sonarqube-cli && sonar auth login

skip() {
  echo "SKIPPED: $1, so this commit was not scanned for secrets" >&2
  exit 0
}

git diff --cached --quiet --diff-filter=ACMRT && exit 0
command -v sonar >/dev/null 2>&1 || skip "the SonarQube CLI is not installed (brew install sonarqube-cli)"

# Scan what will be committed, which can differ from the files on disk.
staged=$(mktemp -d "${TMPDIR:-/tmp}/sonar-staged.XXXXXX") || skip "no temporary folder could be made"
trap 'rm -rf "$staged"' EXIT
git diff --cached --name-only -z --diff-filter=ACMRT |
  git checkout-index -z --stdin --prefix="$staged/" || skip "the staged files could not be read"

(cd "$staged" && sonar analyze secrets . </dev/null)
case $? in
  0) exit 0 ;;
  51) # the CLI's documented exit code for "secrets found"
    echo "Remove the secret from the staged files, then commit again" >&2
    exit 1
    ;;
  *) skip "the SonarQube scan could not run (signed out? run: sonar auth login)" ;;
esac
