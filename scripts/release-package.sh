#!/usr/bin/env bash
# release-package.sh -- offline release packaging helpers for OpenCloudXR.
#
# Two steps, both offline (module cache + local files only):
#
#   licenses <output> [package]
#       Write THIRD_PARTY_LICENSES.txt naming every module actually linked
#       into [package] (default ./cmd/opencloudxr, via `go list -deps`,
#       using each module's directory so the local quic-go replacement in
#       third_party/quic-go is honoured) together with that module's
#       licence text, plus the Go toolchain (standard library) licence.
#       Fails if any linked module has no non-empty licence file.
#
#   notes <tag> <output> [changelog]
#       Write release notes for <tag> from the CHANGELOG.md section headed
#       "## [<version>]", followed by the quickstart and Gatekeeper note.
#       A tag with no matching section fails for a final version; a
#       prerelease tag (contains "-") falls back to "## [Unreleased]".
#
# Environment:
#   GOPROXY  Defaults to "off" (offline) when unset.
#   RELEASE_PACKAGE_PKG
#            Package for the licenses step when not given as an argument.
#   RELEASE_PACKAGE_MODULES_FILE
#            Test hook: read "path|version|dir" lines from this file instead
#            of running `go list -deps`.
#   RELEASE_PACKAGE_GO_LICENSE
#            Test hook: use this file as the Go toolchain licence.
#
# Portable across macOS bash 3.2 (no associative arrays / mapfile) and
# BSD/GNU userlands (no GNU-only flags).
set -euo pipefail

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TMP_DIR=""
SEPARATOR='================================================================================'

cleanup() {
	if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
		rm -rf "$TMP_DIR"
	fi
}
trap cleanup EXIT

: "${GOPROXY:=off}"
export GOPROXY

usage() {
	cat >&2 <<'EOF'
Usage:
  scripts/release-package.sh licenses <output> [package]
  scripts/release-package.sh notes <tag> <output> [changelog]
EOF
}

die() {
	printf 'release-package.sh: %s\n' "$*" >&2
	exit 1
}

make_tmp() {
	TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/opencloudxr-release-package.XXXXXX")
}

find_license_file() {
	local dir="$1"
	local name candidate
	for name in LICENSE LICENCE LICENSE.md LICENCE.md LICENSE.txt LICENCE.txt COPYING COPYING.md NOTICE; do
		if [ -f "$dir/$name" ] && [ -s "$dir/$name" ]; then
			printf '%s\n' "$dir/$name"
			return 0
		fi
	done
	for candidate in "$dir"/LICENSE* "$dir"/LICENCE* "$dir"/COPYING* "$dir"/NOTICE*; do
		if [ -f "$candidate" ] && [ -s "$candidate" ]; then
			printf '%s\n' "$candidate"
			return 0
		fi
	done
	return 1
}

write_licenses() {
	local output="$1"
	local pkg="${2:-${RELEASE_PACKAGE_PKG:-./cmd/opencloudxr}}"
	local main_module modules_raw modules_file assembled
	local mod_path mod_version mod_dir lic_file count
	local goroot go_license candidate go_version out_dir

	make_tmp
	modules_raw="$TMP_DIR/modules-raw.txt"
	modules_file="$TMP_DIR/modules.txt"
	assembled="$TMP_DIR/THIRD_PARTY_LICENSES.txt"

	main_module=$(CDPATH= cd -- "$ROOT_DIR" && go list -m 2>/dev/null || true)

	if [ -n "${RELEASE_PACKAGE_MODULES_FILE:-}" ]; then
		[ -f "$RELEASE_PACKAGE_MODULES_FILE" ] || die "module list file not found: $RELEASE_PACKAGE_MODULES_FILE"
		LC_ALL=C sort -u "$RELEASE_PACKAGE_MODULES_FILE" | grep -v '^$' > "$modules_file" || true
	else
		if ! (CDPATH= cd -- "$ROOT_DIR" && go list -deps -f '{{if .Module}}{{.Module.Path}}|{{.Module.Version}}|{{.Module.Dir}}{{end}}' "$pkg") > "$modules_raw"; then
			die "go list -deps $pkg failed"
		fi
		LC_ALL=C sort -u "$modules_raw" | grep -v '^$' > "$modules_file" || true
	fi
	[ -s "$modules_file" ] || die "no modules reported for $pkg"

	{
		printf '%s\n' \
			'OpenCloudXR third-party licences' \
			'' \
			'This file lists the third-party Go modules linked into the' \
			'opencloudxr binary, each with its licence text, followed by the' \
			'Go toolchain (standard library) licence. It is generated at' \
			'release time from `go list -deps` so it names the modules' \
			'actually linked, honouring local module replacements.' \
			''
	} > "$assembled"

	count=0
	while IFS='|' read -r mod_path mod_version mod_dir || [ -n "${mod_path:-}" ]; do
		case "${mod_path:-}" in
			''|'#'*) continue ;;
		esac
		if [ -n "$main_module" ] && [ "$mod_path" = "$main_module" ]; then
			continue
		fi
		[ -n "${mod_dir:-}" ] || die "module $mod_path has no directory (module not downloaded?)"
		[ -d "$mod_dir" ] || die "module $mod_path directory not found: $mod_dir"
		if ! lic_file=$(find_license_file "$mod_dir"); then
			die "module $mod_path ($mod_version) has no licence file in $mod_dir"
		fi
		{
			printf '%s\n' "$SEPARATOR"
			if [ -n "${mod_version:-}" ]; then
				printf '%s %s\n' "$mod_path" "$mod_version"
			else
				printf '%s\n' "$mod_path"
			fi
			printf '%s\n' "$SEPARATOR"
			case "$mod_dir" in
				"$ROOT_DIR"/*) printf '%s\n' "(local replacement: ${mod_dir#$ROOT_DIR/})" ;;
			esac
			cat "$lic_file"
			printf '\n'
		} >> "$assembled"
		count=$((count + 1))
	done < "$modules_file"
	[ "$count" -gt 0 ] || die "no third-party modules found for $pkg"

	goroot=$(go env GOROOT) || die "go env GOROOT failed"
	go_license=""
	for candidate in "${RELEASE_PACKAGE_GO_LICENSE:-}" "$goroot/LICENSE" "$(dirname "$goroot")/LICENSE"; do
		if [ -n "$candidate" ] && [ -f "$candidate" ] && [ -s "$candidate" ]; then
			go_license="$candidate"
			break
		fi
	done
	[ -n "$go_license" ] || die "Go toolchain licence not found under GOROOT ($goroot)"

	go_version=$(go version 2>/dev/null || true)
	{
		printf '%s\n' "$SEPARATOR"
		printf '%s\n' 'Go standard library (golang.org)'
		printf '%s\n' "$SEPARATOR"
		if [ -n "$go_version" ]; then
			printf '%s\n\n' "$go_version"
		fi
		cat "$go_license"
		printf '\n'
	} >> "$assembled"

	out_dir=$(dirname "$output")
	mkdir -p "$out_dir"
	cp "$assembled" "$output"
	[ -s "$output" ] || die "failed to write $output"
}

extract_section() {
	local heading="$1"
	local changelog="$2"
	local out="$3"
	awk -v want="$heading" '
		BEGIN { found = 0; active = 0 }
		index($0, want) == 1 { found = 1; active = 1; print; next }
		/^## \[/ { if (active) exit; next }
		active { print }
		END { if (!found) exit 1 }
	' "$changelog" > "$out"
}

section_has_content() {
	local file="$1"
	awk '
		/^[[:space:]]*$/ { next }
		/^## \[/ { next }
		/^[[:space:]]*#+[[:space:]]/ { next }
		/^[[:space:]]*###/ { next }
		/^[[:space:]]*#+$/ { next }
		{ found = 1 }
		END { exit(found ? 0 : 1) }
	' "$file"
}

write_notes() {
	local tag="$1"
	local output="$2"
	local changelog="${3:-$ROOT_DIR/CHANGELOG.md}"
	local version heading section assembled out_dir

	case "$tag" in
		v*) version=${tag#v} ;;
		*) version=$tag ;;
	esac
	[ -n "$version" ] || die "empty version in tag: $tag"
	[ -f "$changelog" ] || die "changelog not found: $changelog"

	make_tmp
	section="$TMP_DIR/section.md"
	assembled="$TMP_DIR/RELEASE_NOTES.md"

	heading="## [$version]"
	if ! extract_section "$heading" "$changelog" "$section"; then
		case "$tag" in
			*-*)
				heading='## [Unreleased]'
				if ! extract_section "$heading" "$changelog" "$section"; then
					die "no [$version] section in $changelog and no [Unreleased] fallback"
				fi
				;;
			*)
				die "no [$version] section in $changelog for final release $tag"
				;;
		esac
	fi
	section_has_content "$section" || die "empty changelog section for $tag"

	{
		printf '## OpenCloudXR %s\n\n' "$tag"
		cat "$section"
		printf '\n'
		printf '%s\n' '### Quickstart (Prebuilt Binary)' ''
		printf '%s\n' '```sh'
		printf 'tar -xzf opencloudxr_%s_darwin_arm64.tar.gz\n' "$version"
		printf '%s\n' \
			'./opencloudxr probe' \
			'./opencloudxr encode-check' \
			'./opencloudxr serve --test-pattern' \
			'```' \
			''
		printf '%s\n' '> **macOS Gatekeeper note (unsigned alpha binary):** If macOS blocks execution on first run, run `xattr -d com.apple.quarantine ./opencloudxr`.' ''
		printf '%s\n' \
			'### Documentation' \
			'' \
			'- Interactive docs & architecture diagrams: https://developers.simnova.com/open-cloudxr/' \
			'- Source & Quickstart: https://github.com/simnova/open-cloudxr'
	} > "$assembled"

	out_dir=$(dirname "$output")
	mkdir -p "$out_dir"
	cp "$assembled" "$output"
	[ -s "$output" ] || die "failed to write $output"
}

if [ $# -lt 1 ]; then
	usage
	exit 2
fi
command_name=$1
shift
case "$command_name" in
	licenses|licence|license|licences|third-party-licenses)
		if [ $# -lt 1 ] || [ $# -gt 2 ]; then
			usage
			exit 2
		fi
		write_licenses "$@"
		;;
	notes|release-notes|changelog)
		if [ $# -lt 2 ] || [ $# -gt 3 ]; then
			usage
			exit 2
		fi
		write_notes "$@"
		;;
	-h|--help|help)
		usage
		;;
	*)
		printf 'release-package.sh: unknown step: %s\n' "$command_name" >&2
		usage
		exit 2
		;;
esac
