#!/usr/bin/env bash
# clinic-gate.sh -- offline, Quest-free clinical smoke check + doc hygiene.
#
# Runs against the freshly built ./bin/opencloudxr provisioned by
# 'init-clinic' (ephemeral clinic CA/leaf + chmod 600 session/metrics tokens)
# on loopback ports. Nothing leaves the machine, no headset or GPU/encoder
# hardware is required, and no perf benchmarks are invoked. Portable across
# macOS (BSD userland) and Ubuntu Linux (GNU userland): only bash, curl,
# openssl, od/awk/sed/grep/tr/head/wc are used, with no GNU-only or BSD-only
# flags.
set -euo pipefail

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
BIN="$ROOT_DIR/bin/opencloudxr"

TMP_DIR=""
SERVER_PID=""
WAV_PATH=""

pass() { printf '  [PASS] %s\n' "$*"; }
fail() {
	printf '  [FAIL] %s\n' "$*" >&2
	if [ -n "${ERR_LOG:-}" ] && [ -f "$ERR_LOG" ]; then
		printf -- '--- server stderr ---\n' >&2
		cat "$ERR_LOG" >&2 || true
	fi
	if [ -n "${OUT_LOG:-}" ] && [ -f "$OUT_LOG" ]; then
		printf -- '--- server stdout ---\n' >&2
		cat "$OUT_LOG" >&2 || true
	fi
	exit 1
}
step() { printf '\n== %s ==\n' "$*"; }

cleanup() {
	if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
		kill -TERM "$SERVER_PID" 2>/dev/null || true
		sleep 0.5
		kill -KILL "$SERVER_PID" 2>/dev/null || true
	fi
	if [ -n "$SERVER_PID" ]; then
		wait "$SERVER_PID" 2>/dev/null || true
	fi
	if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
		rm -rf "$TMP_DIR"
	fi
}
trap cleanup EXIT

# request METHOD URL [curl args...] -> writes body/headers, prints the status.
request() {
	local method=$1 url=$2
	shift 2
	curl -sS -k -X "$method" -o "$BODY" -D "$HDR" -w '%{http_code}' "$@" "$url"
}

expect() { # expect WANT GOT LABEL
	if [ "$2" != "$1" ]; then
		printf '  body: %s\n' "$(head -c 400 "$BODY" 2>/dev/null || true)" >&2
		fail "$3: got HTTP $2, want $1"
	fi
	pass "$3 -> $2"
}

expect_empty_body() { # expect_empty_body LABEL (checks the last $BODY)
	local size
	size=$(wc -c <"$BODY" | tr -d ' ')
	[ "$size" = "0" ] || fail "$1: body is $size bytes, want 0-byte empty body"
	pass "$1: 0-byte empty body"
}

check_mode_600() { # check_mode_600 PATH LABEL
	local mode
	mode=$(ls -ld "$1" | cut -c1-10)
	[ "$mode" = "-rw-------" ] || fail "$2 is not chmod 600 (got $mode): $1"
}

check_cookie_attrs() { # LABEL
	local line attr
	line=$(tr -d '\r' <"$HDR" | grep -i '^set-cookie: ocx_session=' | head -n1 || true)
	[ -n "$line" ] || fail "$1: response has no Set-Cookie ocx_session"
	for attr in 'HttpOnly' 'SameSite=Strict' 'Secure' 'Path=/' 'Max-Age=28800'; do
		if ! printf '%s' "$line" | grep -qi -- "$attr"; then
			fail "$1: cookie missing $attr ($line)"
		fi
	done
	if printf '%s' "$line" | grep -qi ';[[:space:]]*Domain='; then
		fail "$1: cookie is not host-only ($line)"
	fi
	pass "$1: host-only HttpOnly SameSite=Strict Secure ocx_session, 8 h TTL"
}

le32() { # le32 8 hex chars -> unsigned 32-bit little-endian decimal
	printf '%d' "$((16#${1:6:2}${1:4:2}${1:2:2}${1:0:2}))"
}

main() {
	step "Clinical HTTPS smoke check (offline, no Quest hardware)"

	local tool
	for tool in curl openssl od awk sed grep tr head wc; do
		command -v "$tool" >/dev/null 2>&1 || fail "required tool missing: $tool"
	done
	[ -x "$BIN" ] || fail "missing $BIN (run 'make build' first)"

	TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/ocx-clinic-gate.XXXXXX")
	OUT_LOG="$TMP_DIR/server.stdout"
	ERR_LOG="$TMP_DIR/server.stderr"
	HDR="$TMP_DIR/headers.txt"
	BODY="$TMP_DIR/body.txt"
	CLINIC_DIR="$TMP_DIR/clinic"
	TOKEN_FILE="$CLINIC_DIR/session.token"
	JAR_BROWSER="$TMP_DIR/browser.cookies"
	JAR_HEADSET="$TMP_DIR/headset.cookies"
	WAV_PATH="$TMP_DIR/quest-mic.wav"

	# Track 1: provision the ephemeral clinic TLS material and tokens with
	# the real 'init-clinic' command, then run every smoke check below
	# against that generated material (no hand-rolled openssl cert/token).
	umask 077
	step "init-clinic provisioning (offline, no openssl/GPU/Quest needed)"
	if ! "$BIN" init-clinic --dir "$CLINIC_DIR" --dns clinic.local \
		>"$TMP_DIR/init-clinic.stdout" 2>"$TMP_DIR/init-clinic.stderr"; then
		cat "$TMP_DIR/init-clinic.stderr" >&2 || true
		fail "init-clinic --dir clinic --dns clinic.local failed"
	fi

	local clinic_file
	for clinic_file in ca.crt ca.key server.crt server.key session.token metrics.token; do
		[ -s "$CLINIC_DIR/$clinic_file" ] ||
			fail "init-clinic did not generate a non-empty $clinic_file"
	done
	pass "init-clinic generated ca.crt/ca.key/server.crt/server.key/session.token/metrics.token"

	for clinic_file in ca.key server.key session.token metrics.token; do
		check_mode_600 "$CLINIC_DIR/$clinic_file" "init-clinic $clinic_file"
	done
	pass "init-clinic keys/tokens are chmod 600"

	openssl x509 -noout -in "$CLINIC_DIR/ca.crt" >/dev/null 2>&1 ||
		fail "init-clinic ca.crt is not a valid X.509 certificate"
	openssl x509 -noout -in "$CLINIC_DIR/server.crt" >/dev/null 2>&1 ||
		fail "init-clinic server.crt is not a valid X.509 certificate"
	openssl verify -CAfile "$CLINIC_DIR/ca.crt" "$CLINIC_DIR/server.crt" >/dev/null 2>&1 ||
		fail "init-clinic server.crt does not verify against ca.crt"
	openssl x509 -noout -text -in "$CLINIC_DIR/server.crt" >"$TMP_DIR/server-cert.txt" 2>/dev/null ||
		fail "init-clinic server.crt is not a parseable X.509 certificate"
	grep -q 'clinic\.local' "$TMP_DIR/server-cert.txt" ||
		fail "init-clinic server.crt SANs do not include clinic.local"
	pass "init-clinic leaf verifies against ca.crt and carries the clinic.local SAN"

	local token metrics_token
	grep -Eq '^[0-9a-f]{64}$' "$TOKEN_FILE" ||
		fail "init-clinic session.token is not 64 lowercase hex chars"
	grep -Eq '^[0-9a-f]{64}$' "$CLINIC_DIR/metrics.token" ||
		fail "init-clinic metrics.token is not 64 lowercase hex chars"
	token=$(cat "$TOKEN_FILE")
	metrics_token=$(cat "$CLINIC_DIR/metrics.token")
	[ "$token" != "$metrics_token" ] ||
		fail "init-clinic session and metrics tokens must differ"
	local leaked_init
	for leaked_init in "$token" "$metrics_token"; do
		if grep -Fq -- "$leaked_init" "$TMP_DIR/init-clinic.stdout" "$TMP_DIR/init-clinic.stderr"; then
			fail "init-clinic output leaked a raw token"
		fi
	done
	pass "init-clinic tokens are distinct 64-hex values and never printed"

	# A second run without --force must refuse to overwrite anything.
	local token_before="$token"
	if "$BIN" init-clinic --dir "$CLINIC_DIR" --dns clinic.local \
		>"$TMP_DIR/init-clinic-second.stdout" 2>"$TMP_DIR/init-clinic-second.stderr"; then
		fail "second init-clinic run without --force unexpectedly succeeded"
	fi
	[ "$(cat "$TOKEN_FILE")" = "$token_before" ] ||
		fail "second init-clinic run overwrote session.token"
	pass "second init-clinic run without --force exits non-zero and leaves files unchanged"

	: >"$OUT_LOG"
	: >"$ERR_LOG"
	OPENCLOUDXR_METRICS_TOKEN="$metrics_token" "$BIN" serve \
		--http 127.0.0.1:0 --wt 127.0.0.1:0 \
		--cert "$CLINIC_DIR/server.crt" --key "$CLINIC_DIR/server.key" \
		--token-file "$TOKEN_FILE" --no-trace \
		--mic-out "$WAV_PATH" --audio=false \
		>"$OUT_LOG" 2>"$ERR_LOG" &
	SERVER_PID=$!

	local i=0
	while [ "$i" -lt 100 ]; do
		grep -q 'Viewer HTTP:' "$OUT_LOG" && break
		if ! kill -0 "$SERVER_PID" 2>/dev/null; then
			fail "server exited before it started listening"
		fi
		sleep 0.1
		i=$((i + 1))
	done
	grep -q 'Viewer HTTP:' "$OUT_LOG" || fail "server did not print a viewer URL"

	local base_url
	base_url=$(sed -n 's/^  Viewer HTTP: *//p' "$OUT_LOG" | head -n1)
	base_url=${base_url%/}
	case "$base_url" in
	https://127.0.0.1:*) ;;
	*) fail "unexpected viewer URL: $base_url" ;;
	esac
	pass "server listening on $base_url (HTTPS, loopback, ephemeral ports)"

	local code

	# 1. Unauthenticated API request is rejected.
	code=$(request GET "$base_url/api/status")
	expect 401 "$code" "unauthenticated GET /api/status"

	# 2. Metrics token: 200 on /api/metrics, never accepted on /api/mic.
	code=$(request GET "$base_url/api/metrics" -H "X-OpenCloudXR-Token: $metrics_token")
	expect 200 "$code" "metrics-token GET /api/metrics"
	grep -q 'opencloudxr_connected' "$BODY" || fail "/api/metrics body is not Prometheus text"
	pass "/api/metrics returns Prometheus exposition"
	code=$(request POST "$base_url/api/mic" -H "X-OpenCloudXR-Token: $metrics_token" \
		-H 'Content-Type: application/json' --data-binary '{"muted":true}')
	expect 401 "$code" "metrics-token POST /api/mic (must be rejected)"

	# 3. Track 2 mic stream: unauthenticated and metrics-token GETs are bare
	# 401s with a 0-byte body, so no byte can ever be mistaken for audio.
	# (An authenticated GET would stream forever, so it is not curled here.)
	code=$(request GET "$base_url/api/mic/stream")
	expect 401 "$code" "unauthenticated GET /api/mic/stream"
	expect_empty_body "unauthenticated GET /api/mic/stream"
	code=$(request GET "$base_url/api/mic/stream" -H "X-OpenCloudXR-Token: $metrics_token")
	expect 401 "$code" "metrics-token GET /api/mic/stream"
	expect_empty_body "metrics-token GET /api/mic/stream"

	# 4. Five security headers on every response.
	code=$(request GET "$base_url/")
	expect 200 "$code" "GET /"
	local header
	for header in \
		'cache-control: no-store' \
		'x-content-type-options: nosniff' \
		"content-security-policy: frame-ancestors 'none'" \
		'strict-transport-security: max-age=31536000' \
		'referrer-policy: no-referrer'; do
		grep -iq "^$header" "$HDR" || fail "missing security header: $header"
	done
	pass "all 5 security headers present"

	# 5. Desktop unlock -> browser cookie.
	code=$(request POST "$base_url/api/auth/unlock" -c "$JAR_BROWSER" \
		-H 'Content-Type: application/json' --data-binary "{\"token\":\"$token\"}")
	expect 200 "$code" "POST /api/auth/unlock"
	check_cookie_attrs "unlock"

	# 6. Mint a single-use headset pairing code from the unlocked session.
	code=$(request POST "$base_url/api/pair/mint" -b "$JAR_BROWSER")
	expect 200 "$code" "POST /api/pair/mint"
	grep -q '"ttlSec":120' "$BODY" || fail "pairing code TTL is not 120 s: $(cat "$BODY")"
	local pair_code
	pair_code=$(sed -n 's/.*"code":"\([^"]*\)".*/\1/p' "$BODY" | head -n1)
	case "$pair_code" in
	[0-9A-HJKMNP-TV-Z][0-9A-HJKMNP-TV-Z][0-9A-HJKMNP-TV-Z][0-9A-HJKMNP-TV-Z]-[0-9A-HJKMNP-TV-Z][0-9A-HJKMNP-TV-Z][0-9A-HJKMNP-TV-Z][0-9A-HJKMNP-TV-Z]) ;;
	*) fail "pairing code is not 8-char Crockford base32: '$pair_code'" ;;
	esac
	pass "pairing code minted (8-char Crockford base32, 120 s TTL)"

	# 7. Headset pairs with the code and gets the same HttpOnly cookie.
	code=$(request POST "$base_url/api/auth/pair" -c "$JAR_HEADSET" \
		-H 'Content-Type: application/json' --data-binary "{\"code\":\"$pair_code\"}")
	expect 200 "$code" "POST /api/auth/pair"
	check_cookie_attrs "pair"

	# 8. The code is single use: a replay is rejected.
	code=$(request POST "$base_url/api/auth/pair" \
		-H 'Content-Type: application/json' --data-binary "{\"code\":\"$pair_code\"}")
	expect 401 "$code" "replayed pairing code"

	# 9. The paired cookie authorizes /api/status.
	code=$(request GET "$base_url/api/status" -b "$JAR_HEADSET")
	expect 200 "$code" "cookie GET /api/status"

	local saved_cookie
	saved_cookie=$(awk '$6 == "ocx_session" {v = $7} END {print v}' "$JAR_HEADSET")
	[ -n "$saved_cookie" ] || fail "no ocx_session value in the headset cookie jar"

	# 10. Logout invalidates the cookie server-side.
	code=$(request POST "$base_url/api/auth/logout" -b "$JAR_HEADSET")
	expect 200 "$code" "POST /api/auth/logout"
	tr -d '\r' <"$HDR" | grep -qi '^set-cookie: ocx_session=.*Max-Age=0' ||
		fail "logout did not clear ocx_session with Max-Age=0"
	pass "logout clears the ocx_session cookie"
	code=$(request GET "$base_url/api/status" -H "Cookie: ocx_session=$saved_cookie")
	expect 401 "$code" "pre-logout cookie after logout"

	# 11. Idle kick is 409, and --no-trace refuses trace snapshots with 503.
	code=$(request POST "$base_url/api/session/kick" -H "X-OpenCloudXR-Token: $token")
	expect 409 "$code" "POST /api/session/kick with no headset"
	code=$(request POST "$base_url/api/trace/save" -H "X-OpenCloudXR-Token: $token" \
		-H 'Content-Type: application/json' --data-binary '{}')
	expect 503 "$code" "POST /api/trace/save under --no-trace"

	# 12. Secret hygiene: raw tokens, the mic-out path, and tokenized URLs
	# never reach stdout or stderr under --no-trace.
	local leaked
	for leaked in "$token" "$metrics_token" "$WAV_PATH"; do
		if grep -Fq -- "$leaked" "$OUT_LOG" "$ERR_LOG"; then
			fail "secret/path leaked to server output: $leaked"
		fi
	done
	if grep -Fq '?token=' "$OUT_LOG" "$ERR_LOG"; then
		fail "a tokenized URL leaked to server output"
	fi
	pass "no raw token, metrics token, mic-out path, or tokenized URL in server output"

	# 13. SIGINT shuts down cleanly ...
	kill -INT "$SERVER_PID"
	(
		sleep 10
		kill -KILL "$SERVER_PID" 2>/dev/null || true
	) &
	local watchdog=$!
	if ! wait "$SERVER_PID"; then
		fail "server did not exit cleanly on SIGINT"
	fi
	kill "$watchdog" 2>/dev/null || true
	wait "$watchdog" 2>/dev/null || true
	SERVER_PID=""
	pass "clean exit on SIGINT"

	# 14. ... and the RIFF/WAVE header is finalized (sizes patched).
	[ -s "$WAV_PATH" ] || fail "mic-out WAV file is empty"
	local hex riff_size data_size file_size
	hex=$(od -An -v -tx1 -N44 "$WAV_PATH" | tr -d ' \n')
	[ "${hex:0:8}" = "52494646" ] || fail "mic-out is not RIFF"
	[ "${hex:16:8}" = "57415645" ] || fail "mic-out is not WAVE"
	[ "${hex:24:8}" = "666d7420" ] || fail "mic-out has no fmt chunk"
	[ "${hex:72:8}" = "64617461" ] || fail "mic-out has no data chunk"
	riff_size=$(le32 "${hex:8:8}")
	data_size=$(le32 "${hex:80:8}")
	file_size=$(wc -c <"$WAV_PATH" | tr -d ' ')
	[ "$riff_size" -eq $((36 + data_size)) ] ||
		fail "RIFF chunk size $riff_size != 36 + data $data_size"
	[ "$file_size" -eq $((44 + data_size)) ] ||
		fail "file size $file_size != 44 + data $data_size"
	pass "RIFF/WAVE flushed on SIGINT (data=$data_size B, RIFF=$riff_size B)"
}

doc_hygiene() {
	step "Documentation hygiene (no token-in-URL guidance)"
	local hits
	hits=$(find "$ROOT_DIR/docs" -type f \( -name '*.md' -o -name '*.html' \) \
		-exec grep -n -F '?token=' {} + 2>/dev/null || true)
	hits="$hits$(grep -n -F '?token=' "$ROOT_DIR/README.md" "$ROOT_DIR/CHANGELOG.md" 2>/dev/null || true)"
	if [ -n "$hits" ]; then
		printf '%s\n' "$hits" >&2
		fail "a document still shows a token in a URL"
	fi
	pass "README.md, CHANGELOG.md, and docs/ contain no token-in-URL examples"
}

main
doc_hygiene
printf '\nCLINIC GATE PASSED\n'
