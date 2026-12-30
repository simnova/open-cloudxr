#!/usr/bin/env bash
# release-package-test.sh -- acceptance checks for release-package.sh.
#
# Writes only to a fresh temporary directory (including GOCACHE): every
# generated licence file, notes file, and fake module lives there.
# Portable across macOS bash 3.2 and BSD/GNU tools.
set -u
set -o pipefail

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
SCRIPT="$ROOT_DIR/scripts/release-package.sh"
WORKFLOW="$ROOT_DIR/.github/workflows/release.yml"

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/opencloudxr-release-package-test.XXXXXX")
cleanup() {
	if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
		rm -rf "$TMP_DIR"
	fi
}
trap cleanup EXIT

export GOCACHE="$TMP_DIR/go-build-cache"
mkdir -p "$GOCACHE"

failures=0

pass() {
	printf '  [PASS] %s\n' "$*"
}

fail() {
	printf '  [FAIL] %s\n' "$*" >&2
	failures=$((failures + 1))
}

check_contains() {
	# check_contains <file> <fixed-string> <label>
	if [ -f "$1" ] && grep -F -q -- "$2" "$1"; then
		pass "$3"
	else
		fail "$3 (missing '$2' in $1)"
	fi
}

check_not_contains() {
	# check_not_contains <file> <fixed-string> <label>
	if [ -f "$1" ] && grep -F -q -- "$2" "$1"; then
		fail "$3 (unexpected '$2' in $1)"
	else
		pass "$3"
	fi
}

printf '\n== licences ==\n'
LICENSES="$TMP_DIR/THIRD_PARTY_LICENSES.txt"
if bash "$SCRIPT" licenses "$LICENSES"; then
	pass "licenses step exits 0"
else
	fail "licenses step exits 0"
fi

if [ -s "$LICENSES" ]; then
	pass "licence file is non-empty"
else
	fail "licence file is non-empty"
fi

for module in \
	'github.com/quic-go/quic-go' \
	'github.com/quic-go/webtransport-go' \
	'github.com/quic-go/qpack' \
	'github.com/dunglas/httpsfv' \
	'golang.org/x/crypto' \
	'golang.org/x/net' \
	'golang.org/x/sys' \
	'golang.org/x/text'
do
	check_contains "$LICENSES" "$module" "licence file names $module"
done

check_contains "$LICENSES" 'Go standard library' 'licence file names Go'
check_contains "$LICENSES" 'third_party/quic-go' 'quic-go entry honours the local replacement'

# Every named section (module or Go) must carry non-empty licence text.
if awk '
	BEGIN { state = 0; current = ""; count = 0; bad = 0 }
	{
		if (state == 0) { if ($0 ~ /^====/) state = 1; next }
		if (state == 1) { current = $0; count = 0; state = 2; next }
		if (state == 2) { if ($0 ~ /^====/) state = 3; next }
		if (state == 3) {
			if ($0 ~ /^====/) {
				if (count <= 0) bad++
				current = ""
				state = 1
				next
			}
			if (NF > 0) count++
			next
		}
	}
	END {
		if (state == 3 && count <= 0) bad++
		exit (bad > 0)
	}
' "$LICENSES"; then
	pass "every licence section has non-empty text"
else
	fail "every licence section has non-empty text"
fi

printf '\n== missing licence fails ==\n'
FAKE_DIR="$TMP_DIR/no-licence-module"
mkdir -p "$FAKE_DIR"
printf 'example.com/no-licence|v0.0.0|%s\n' "$FAKE_DIR" > "$TMP_DIR/modules-missing.txt"
if RELEASE_PACKAGE_MODULES_FILE="$TMP_DIR/modules-missing.txt" bash "$SCRIPT" licenses "$TMP_DIR/licenses-missing.txt"; then
	fail "module without a licence makes the step exit non-zero"
else
	pass "module without a licence makes the step exit non-zero"
fi
if [ -e "$TMP_DIR/licenses-missing.txt" ]; then
	fail "failed licences step leaves no output file"
else
	pass "failed licences step leaves no output file"
fi

EMPTY_DIR="$TMP_DIR/empty-licence-module"
mkdir -p "$EMPTY_DIR"
: > "$EMPTY_DIR/LICENSE"
printf 'example.com/empty-licence|v0.0.0|%s\n' "$EMPTY_DIR" > "$TMP_DIR/modules-empty.txt"
if RELEASE_PACKAGE_MODULES_FILE="$TMP_DIR/modules-empty.txt" bash "$SCRIPT" licenses "$TMP_DIR/licenses-empty.txt"; then
	fail "module with an empty licence makes the step exit non-zero"
else
	pass "module with an empty licence makes the step exit non-zero"
fi

printf '\n== notes for v0.2.0 ==\n'
NOTES_020="$TMP_DIR/notes-0.2.0.md"
if bash "$SCRIPT" notes v0.2.0 "$NOTES_020"; then
	pass "notes step for v0.2.0 exits 0"
else
	fail "notes step for v0.2.0 exits 0"
fi
check_contains "$NOTES_020" '[0.2.0]' 'v0.2.0 notes contain the [0.2.0] heading'
check_contains "$NOTES_020" '90 Hz Pareto-frontier streaming engine' 'v0.2.0 notes contain [0.2.0] text'
check_not_contains "$NOTES_020" 'First alpha release' 'v0.2.0 notes do not say First alpha release'
check_not_contains "$NOTES_020" '[Unreleased]' 'v0.2.0 notes contain no [Unreleased] section'
check_not_contains "$NOTES_020" 'Metal scene loader rejects' 'v0.2.0 notes contain no text from another version ([Unreleased])'
check_contains "$NOTES_020" 'Quickstart (Prebuilt Binary)' 'v0.2.0 notes keep the quickstart'
check_contains "$NOTES_020" 'Gatekeeper' 'v0.2.0 notes keep the Gatekeeper note'

printf '\n== unknown final / prerelease tags ==\n'
if bash "$SCRIPT" notes v9.9.9 "$TMP_DIR/notes-9.9.9.md"; then
	fail "notes step for v9.9.9 exits non-zero"
else
	pass "notes step for v9.9.9 exits non-zero"
fi
if [ -e "$TMP_DIR/notes-9.9.9.md" ]; then
	fail "failed notes step leaves no output file"
else
	pass "failed notes step leaves no output file"
fi

NOTES_RC="$TMP_DIR/notes-9.9.9-rc.1.md"
if bash "$SCRIPT" notes v9.9.9-rc.1 "$NOTES_RC"; then
	pass "notes step for v9.9.9-rc.1 exits 0"
else
	fail "notes step for v9.9.9-rc.1 exits 0"
fi
check_contains "$NOTES_RC" '[Unreleased]' 'v9.9.9-rc.1 notes use [Unreleased]'
check_contains "$NOTES_RC" 'Metal scene loader rejects' 'v9.9.9-rc.1 notes contain [Unreleased] text'
check_not_contains "$NOTES_RC" '90 Hz Pareto-frontier streaming engine' 'v9.9.9-rc.1 notes contain no text from another version ([0.2.0])'
check_not_contains "$NOTES_RC" 'First alpha release' 'v9.9.9-rc.1 notes do not say First alpha release'

printf '\n== empty changelog sections ==\n'
check_empty_section_fails() {
	# check_empty_section_fails <label> <tag> <changelog>
	local label="$1" tag="$2" changelog="$3"
	local out="$TMP_DIR/notes-empty-section.md"
	local err="$TMP_DIR/notes-empty-section.err"
	rm -f "$out" "$err"
	if bash "$SCRIPT" notes "$tag" "$out" "$changelog" 2>"$err"; then
		fail "$label exits non-zero"
	else
		pass "$label exits non-zero"
	fi
	check_contains "$err" "empty changelog section for $tag" "$label prints the empty changelog section message"
	if [ -e "$out" ]; then
		fail "$label leaves no output file"
	else
		pass "$label leaves no output file"
	fi
}

printf '## [1.2.3] - 2026-12-01\n' > "$TMP_DIR/changelog-empty-final.md"
check_empty_section_fails "empty final section" "v1.2.3" "$TMP_DIR/changelog-empty-final.md"

printf '## [1.2.3] - 2026-12-01\n\n   \n\t \n' > "$TMP_DIR/changelog-blank.md"
check_empty_section_fails "section with only blank lines or whitespace" "v1.2.3" "$TMP_DIR/changelog-blank.md"

printf '## [1.2.3] - 2026-12-01\n\n### Added\n\n### Fixed\n' > "$TMP_DIR/changelog-subheadings.md"
check_empty_section_fails "section with only sub-headings" "v1.2.3" "$TMP_DIR/changelog-subheadings.md"

printf '## [1.2.3] - 2026-12-01\n\n## [1.2.2] - 2026-11-01\n\n- Old change\n' > "$TMP_DIR/changelog-empty-before-next.md"
check_empty_section_fails "empty section followed by another version" "v1.2.3" "$TMP_DIR/changelog-empty-before-next.md"

printf '## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\n- Old change\n' > "$TMP_DIR/changelog-empty-unreleased.md"
check_empty_section_fails "prerelease falling back to empty [Unreleased]" "v1.2.3-rc.1" "$TMP_DIR/changelog-empty-unreleased.md"

printf '## [Unreleased]\n\n- Unreleased change\n\n## [1.2.3-rc.1] - 2026-12-01\n\n' > "$TMP_DIR/changelog-empty-prerelease.md"
check_empty_section_fails "prerelease with empty own section" "v1.2.3-rc.1" "$TMP_DIR/changelog-empty-prerelease.md"

printf '## [1.2.3] - 2026-12-01\n\n- One change\n' > "$TMP_DIR/changelog-one-bullet.md"
NOTES_ONE_BULLET="$TMP_DIR/notes-one-bullet.md"
if bash "$SCRIPT" notes v1.2.3 "$NOTES_ONE_BULLET" "$TMP_DIR/changelog-one-bullet.md"; then
	pass "section with one bullet exits 0"
else
	fail "section with one bullet exits 0"
fi
check_contains "$NOTES_ONE_BULLET" 'One change' 'section with one bullet is in the notes'

printf '## [1.2.3] - 2026-12-01\n\nJust one prose line.\n' > "$TMP_DIR/changelog-one-prose.md"
NOTES_ONE_PROSE="$TMP_DIR/notes-one-prose.md"
if bash "$SCRIPT" notes v1.2.3 "$NOTES_ONE_PROSE" "$TMP_DIR/changelog-one-prose.md"; then
	pass "section with one prose line exits 0"
else
	fail "section with one prose line exits 0"
fi
check_contains "$NOTES_ONE_PROSE" 'Just one prose line.' 'section with one prose line is in the notes'

printf '## [1.2.3] - 2026-12-01\n\n### Added\n\n- One change\n' > "$TMP_DIR/changelog-subheading-bullet.md"
NOTES_SUBHEADING_BULLET="$TMP_DIR/notes-subheading-bullet.md"
if bash "$SCRIPT" notes v1.2.3 "$NOTES_SUBHEADING_BULLET" "$TMP_DIR/changelog-subheading-bullet.md"; then
	pass "section with a sub-heading and a bullet exits 0"
else
	fail "section with a sub-heading and a bullet exits 0"
fi
check_contains "$NOTES_SUBHEADING_BULLET" 'One change' 'sub-heading with a bullet is in the notes'

printf '\n== workflow ==\n'
if grep -E 'tar .*THIRD_PARTY_LICENSES\.txt' "$WORKFLOW" >/dev/null 2>&1; then
	pass "workflow tar command includes THIRD_PARTY_LICENSES.txt"
else
	fail "workflow tar command includes THIRD_PARTY_LICENSES.txt"
fi
check_contains "$WORKFLOW" 'release-package.sh licenses' 'workflow calls the licenses step'
check_contains "$WORKFLOW" 'release-package.sh notes' 'workflow calls the notes step'
check_not_contains "$WORKFLOW" 'First alpha release' 'workflow has no hard-coded First alpha release'
check_contains "$WORKFLOW" 'SHA256SUMS.txt' 'workflow keeps the checksum file'
check_contains "$WORKFLOW" '--prerelease' 'workflow keeps the prerelease flag'
check_contains "$WORKFLOW" 'README.md' 'workflow tarball keeps README.md'
check_contains "$WORKFLOW" 'LICENSE' 'workflow tarball keeps LICENSE'

printf '\n'
if [ "$failures" -gt 0 ]; then
	printf '[FAIL] %s check(s) failed\n' "$failures" >&2
	exit 1
fi
printf '[PASS] all release-package checks passed\n'
