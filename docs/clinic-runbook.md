# Clinic Runbook — `opencloudxr` Shift Operations

**Audience:** clinicians and onsite technicians running one Mac host + one Meta Quest 3.
**Scope:** a single shift, from preflight through handoff.
**Core invariant:** the long-lived session token never enters a URL, browser history, the
headset, stdout, or a log file. The Quest only ever sees a short-lived, single-use pairing code.

> All session and pairing state lives in memory. Restarting the server wipes every unlocked
> browser session and every unused pairing code; nobody has to revoke anything by hand.

---

## 1. Shift start: preflight, then serve

### 1.1 Recommended: 1-command clinic setup (`init-clinic`)

```sh
opencloudxr init-clinic --dir ./clinic-config --dns clinic-vr.local
```

This pure-Go command (no `openssl` needed) generates, in `./clinic-config`:

| File | Mode | Notes |
|---|---|---|
| `ca.crt` | `0644` | Clinic CA certificate — copy **only this file** to Quest 3 |
| `ca.key` | `0600` | Clinic CA private key — stays on this host; **never** copy to the headset |
| `server.crt` | `0644` | Server leaf signed by `ca.crt` (SANs: `localhost`, `clinic-vr.local`, LAN IPs) |
| `server.key` | `0600` | Server leaf private key |
| `session.token` | `0600` | Session auth token for `--token-file` / dashboard unlock |
| `metrics.token` | `0600` | Read-only token for `/api/metrics` only |

A second run without `--force` refuses to overwrite any of these files; use
`--force` only to rotate. No token or private key is ever printed.

### 1.2 Preflight

```sh
opencloudxr doctor --cert ./clinic-config/server.crt --key ./clinic-config/server.key --token-file ./clinic-config/session.token
```

`doctor` checks cert/key match, expiry (warns inside 7 days), SAN coverage of the LAN IP,
token-file permissions, and the missing-auth risk. Fix every `[FAIL]` before continuing; review
every `[WARN]`.

### 1.3 Start the server

```sh
OPENCLOUDXR_METRICS_TOKEN="$(cat ./clinic-config/metrics.token)" \
  opencloudxr serve --cert ./clinic-config/server.crt --key ./clinic-config/server.key \
  --token-file ./clinic-config/session.token --no-trace
```

Optional additions:

```sh
# Capture the Quest 3 microphone uplink to a RIFF/WAVE file:
OPENCLOUDXR_METRICS_TOKEN="$(cat ./clinic-config/metrics.token)" \
  opencloudxr serve --cert ./clinic-config/server.crt --key ./clinic-config/server.key \
  --token-file ./clinic-config/session.token --no-trace --mic-out ./quest-mic.wav

# Stream an external WebXR app (https only for remote hosts):
OPENCLOUDXR_METRICS_TOKEN="$(cat ./clinic-config/metrics.token)" \
  opencloudxr serve --cert ./clinic-config/server.crt --key ./clinic-config/server.key \
  --token-file ./clinic-config/session.token --no-trace --url https://your-clinic-app.example
```

For OpenClinXR STT / voice agents, consume the headset mic as an authenticated
PCM stream — **`GET /api/mic/stream?rate=16000`** (16 kHz mono PCM16LE;
48 kHz by default) — using the example client
**`examples/mic-stream-client.mjs`** with the session token in the
`OPENCLOUDXR_TOKEN` environment variable (never in a URL); its `--raw` mode
pipes s16le to stdout for Whisper/ffmpeg. Unauthenticated and metrics-token
requests are rejected with a bare `401` and a 0-byte body.

For the `init-clinic` HTTPS setup, Node must be told to trust the clinic CA,
otherwise the mic client fails with an untrusted-certificate error. Point
`NODE_EXTRA_CA_CERTS` at the generated `ca.crt` when running the client:

```sh
NODE_EXTRA_CA_CERTS=./clinic-config/ca.crt \
  OPENCLOUDXR_TOKEN="$(cat ./clinic-config/session.token)" \
  node examples/mic-stream-client.mjs --raw \
  --url=https://<host>:8080 | whisper --model tiny --language en -f - --output_format txt -
```

#### Manual alternative (bring your own cert + token file)

```sh
umask 077
openssl rand -hex 24 > ./opencloudxr.token
chmod 600 ./opencloudxr.token
```

`--token-file` must be **`chmod 0600`**. `opencloudxr` refuses group/world-accessible token
files instead of silently weakening auth. Then pass your own `--cert` / `--key` /
`--token-file` paths to `doctor` and `serve` in place of the `clinic-config` ones above.

Expected banner: the viewer URL is printed **without** any credential. With `--token-file` (and
`--no-trace`) the token is never printed, and the `--mic-out` path is shown as
`(redacted by --no-trace)`.
Existing nonempty `--mic-out` recordings are kept beside the requested file with a unique timestamped name on restart.

> **Stop the server at the end of the shift (Ctrl-C).** A restart is the fastest full reset:
> in-memory sessions and pairing codes are wiped.

---

### 1.4 Certificate renewal on a long-running server

- **With `--cert` / `--key`:** the server does not issue its own replacement. Replace both files
  before the certificate expires (`init-clinic` leaves last 90 days by default). The server
  checks them every minute and uses the new pair for new connections, with no restart. The log
  shows `server certificate reloaded from disk`.
- If the new pair is missing, mismatched, expired, or not valid yet, the server keeps the current
  certificate and logs `server certificate not updated`. Fix the files; the server retries.
- `init-clinic --force` replaces **every** file in the directory, including the clinic CA and both
  tokens. Install the new `ca.crt` on the headset before it reconnects. The running server keeps
  the old tokens until it restarts.
- **Without `--cert` / `--key`:** the server replaces its 7-day pinned certificate 24 hours before
  expiry. The hash in the startup banner is then out of date; use the dashboard QR code.
- A connected headset stays connected in both cases.

---

## 2. Desktop dashboard unlock

1. On the Mac (or a clinician workstation on the same network), open
   **`https://<host>/dashboard`**.
2. Paste the session token from `./clinic-config/session.token` (or your manual
   token file) into the **unlock** shell and submit.

This sends `POST /api/auth/unlock` and mints an **8-hour**, **host-only**, **HttpOnly**,
**`SameSite=Strict`**, **`Secure`** cookie named **`ocx_session`**. The cookie is never readable
by page JavaScript and never appears in the URL or browser history.

> If the certificate is not yet trusted by the workstation browser, accept the self-signed /
> internal-CA warning once for this host, then reload the dashboard.

---

## 3. Pair the headset

1. On `/dashboard`, click **Pair Headset**.

This sends `POST /api/pair/mint` and displays a **single-use, 8-character Crockford base32**
code (for example `AB12-CD34`; the alphabet omits `I`, `L`, `O`, and `U` to avoid misreads).

- **TTL:** 120 seconds.
- **Brute-force cap:** 5 failed entries per minute from one IP, then `429 Too Many Requests`.
- **The Quest never sees the long-lived token.**

If the code expires, click **Pair Headset** again for a fresh one.

---

## 4. Enter VR on Meta Quest 3

1. Put on the Quest 3 and open **Meta Quest Browser**.
2. Navigate to **`https://<host>/`**.
3. Enter the 8-character code (hyphen optional) and confirm.

This sends `POST /api/auth/pair`, which sets the **same HttpOnly `ocx_session` cookie** in the
headset browser, unlocks the **Enter VR** button, and authenticates **`/api/*`**. Browsers send
no cookie on WebTransport, so for each **`/q72b`** connection the page trades the cookie for a
**single-use, 30-second stream ticket** (`POST /api/auth/stream-ticket`). The long-lived token is
never in the headset or its URL.

4. Press **Enter VR**.

---

## 5. During the session: clinician controls

Keep `/dashboard` open on the desktop. It is the single control surface for the shift.

| Control | What to watch / do | Backing endpoint |
|---|---|---|
| **Session uptime** | Live timer since the headset connected. Use it to pace the visit. | `/api/status` |
| **Auth / TLS badge** | Confirms the session is authenticated and the HTTPS posture is active. | `/api/status` |
| **Wi-Fi badge** | **Healthy** = at least 8 Mbps/eye, or at your bitrate ceiling if you set it lower. **Congested** = AIMD backs off to a **4 Mbps/eye floor** so the link converges instead of failing. | `/api/status` |
| **Quest Mic RMS** | Live input-level bar from the headset microphone. | `/api/status` |
| **Mute (1 click)** | Silences the Quest mic. Muted samples are dropped before the host mic sink. | `POST /api/mic` |
| **Mic stream (STT)** | Live Quest mic PCM for OpenClinXR STT / voice agents (see `examples/mic-stream-client.mjs`); muted = silence, socket stays open. Session auth only — metrics token gets `401`. | `GET /api/mic/stream?rate=16000` |
| **Disconnect Headset (1 click)** | Kicks the headset with a **2-second, non-blocking undo countdown**. After it fires the headset gets a fatal close code `1` and shows **Resume VR** instead of auto-reconnecting. | `POST /api/session/kick` |

`POST /api/session/kick` returns **`409 Conflict`** when no headset is connected, so a second
click (or a double-kick) is harmless.

---

## 6. End of shift / handoff

Choose one:

- **Logout (preferred for handoff):** click **Logout** on `/dashboard`.
  This sends `POST /api/auth/logout`, invalidates the `ocx_session` cookie server-side, and
  clears it from the browser.
- **Stop the server:** press **Ctrl-C** in the terminal. All in-memory sessions and pairing
  codes are wiped on restart, so a fresh shift starts from a clean slate.

Then:

1. Confirm the headset shows the disconnected / **Resume VR** state.
2. Stop the server if you have not already.
3. If `--mic-out` was used, the `.wav` file is finalized (RIFF/WAVE sizes patched) on clean
   shutdown. Store or delete it per clinic policy.
4. Hand over the token file only through your clinic's approved secret channel.

---

## Troubleshooting & Verification

| Symptom | Cause | Action / verification |
|---|---|---|
| **`429 Too Many Requests`** on unlock or pairing | Per-IP auth limiter tripped. Pairing allows 5 failures per 60 s; unlock follows the general auth budget. | Wait for the `Retry-After` window (about 60 s), then retry. Mint a fresh pairing code. |
| **`409 Conflict`** on **Disconnect Headset** | No active headset session (already kicked, disconnected, or asleep). Double-kick is intentionally idempotent-safe. | Verify the headset is connected before kicking; otherwise treat 409 as "already disconnected". |
| **`503`** on `POST /api/trace/save` | Expected under `--no-trace`: the flight recorder is disabled in clinical privacy mode. | Nothing to fix. Do not run with `--record-trace` in a privacy session. |
| **`401`** when entering a pairing code | Code expired (120 s) or was already used (single use). | Click **Pair Headset** again and enter the new code. |
| **`401`** after **Logout** | Expected: the session cookie was invalidated. | Unlock again with the session token if you need the dashboard. |
| `--url http://<remote-host>` rejected | Fail-closed scheme validation: remote plaintext is refused. | Use `https://`. Plain `http://localhost` / `http://127.0.0.1` is allowed for development only. |
| Dashboard shows the unlock shell after a server restart | In-memory sessions were wiped by design. | Paste the session token again (step 2), then re-pair the headset. |
| Headset leaves VR and asks for a new pairing code | Its session ended: server restart, or the 8-hour limit. | Click **Pair Headset** on `/dashboard` and enter the new code. |
| Headset shows **Resume VR** | The clinician kicked it (fatal close code `1`), or Quest slept. | Tap **Resume VR** on the headset to re-enter, or re-pair if the code expired. |

### Quick verification (no token in any URL)

```sh
# TLS + auth posture before the shift:
opencloudxr doctor --cert ./clinic-config/server.crt --key ./clinic-config/server.key --token-file ./clinic-config/session.token

# Confirm the server is up and the dashboard is reachable:
curl -sk https://<host>/healthz
```

For repository-level verification, `make clinic-gate` runs the full offline clinical smoke
check (`init-clinic` provisioning → HTTPS unlock → pair → replay rejection → logout →
trace/metrics/mic-stream/kick checks → clean RIFF/WAVE flush, including Linux/Windows
cross-builds) plus documentation hygiene, with no Quest or GPU hardware required.

---

*`opencloudxr` is MIT-licensed by Simnova. Source: <https://github.com/simnova/open-cloudxr>.*
