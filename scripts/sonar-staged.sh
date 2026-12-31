#!/bin/sh
# Scan the staged files with the SonarQube CLI before a commit. Exits non-zero
# only when SonarQube reports issues in them. A missing CLI, a missing sign-in
# or a SonarQube outage prints SKIPPED and lets the commit go on, because the
# SonarQube check on the pull request still runs.
# Set up once per machine: brew install sonarqube-cli && sonar auth login

skip() {
  echo "SKIPPED: $1, so SonarQube did not check this commit" >&2
  exit 0
}

[ -n "$(git diff --cached --name-only --diff-filter=ACMR)" ] || exit 0
command -v sonar >/dev/null 2>&1 || skip "the SonarQube CLI is not installed (brew install sonarqube-cli)"
sonar auth status </dev/null >/dev/null 2>&1 || skip "the SonarQube CLI is not signed in or cannot connect (sonar auth login)"

# 51 is the CLI's documented exit code for "issues found".
sonar analyze --staged --force </dev/null
case $? in
  0) exit 0 ;;
  51) echo "SonarQube found issues in the staged files; fix them and commit again" >&2; exit 1 ;;
  *) skip "the SonarQube scan could not finish" ;;
esac
