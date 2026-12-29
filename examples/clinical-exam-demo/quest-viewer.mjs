#!/usr/bin/env node
// quest-viewer.mjs — prepare and open the native Quest Browser viewer for a
// clinical-exam OpenCloudXR session (`opencloudxr serve --url <exam page>`).
//
// What it does (read-only first, side effects last):
//   1. GETs live /api/status (default http://127.0.0.1:8080/api/status).
//   2. Builds the viewer URL from the LIVE cert hash + a fresh LAN
//      WebTransport host (--host overrides), forcing the clinical-exam safe
//      query: mode=xr&mic=1&audio=1&micCodec=mulaw&aec=1 plus
//      ?layerScale= from CLINIC_RASTER (--raster override): 1680/1792 => 1.1
//      (default, omitted), 2048 => 1.22, 2176 => 1.30.
//      (Opus is skipped by the PCM mic stream, so mulaw is mandatory.)
//   3. Ensures `adb reverse tcp:<port> tcp:<port>` exists (creates it only
//      when the spec is free or already matches).
//   4. Opens Quest Browser via:
//        adb -s <serial> shell am start -a android.intent.action.VIEW
//          -d '<viewerURL>' com.oculus.browser
//      The URL is single-quoted for the on-device shell so raw `&`
//      separators can never background the command.
//
// Safety: dependency-free (node builtins only; clinic-profile.mjs is local
// and builtin-only). Never reads/prints
// credentials, never appends ?token= to any URL, never logs tokens, never
// touches OS settings or permissions. --dry-run prints the plan and runs
// no adb commands.
//
// Usage:
//   node quest-viewer.mjs --url <clinical-exam-URL> [--host <lan-ip>]
//     [--port 8080] [--wt-port 4433]
//     [--status http://127.0.0.1:8080/api/status]
//     [--serial <adb-serial>] [--adb adb] [--aec 1] [--dry-run]
import { execFile } from "node:child_process";
import { DEFAULT_CLINIC_RASTER } from "./clinic-profile.mjs";

export const DEFAULT_STATUS_URL = "http://127.0.0.1:8080/api/status";
// Projection-layer scale wired from CLINIC_RASTER (see clinic-profile.mjs):
// 1680/1792 => 1.1 (default, query may be omitted), 2048 => 1.22,
// 2176 => 1.30. Validated to [1.0, 1.35] by the viewer; default unchanged.
export const LAYER_SCALE_DEFAULT = 1.1;
export const LAYER_SCALE_MIN = 1;
export const LAYER_SCALE_MAX = 1.35;
export const CLINIC_LAYER_SCALE_BY_RASTER = {
  1680: 1.1,
  1792: 1.1,
  2048: 1.22,
  2176: 1.3,
};
// IWER setEyeRes(w, h) sets a cap, NOT the actual resolution. Always use this
// cap (per sharp/sweep calibration) so the calibrated layer is never clamped.
export const IWER_EYE_CAP = 2400;
// Calibrated IWER layer bases (see host-inject calibration 1680/1760 * scale).
export const IWER_CALIB_BASE_W = 1680;
export const IWER_CALIB_BASE_H = 1760;
export const BROWSER_PKG = "com.oculus.browser";
export const VIEW_ACTION = "android.intent.action.VIEW";
export const REQUIRED_MIC_CODEC = "mulaw";
// Live /api/status fetch budget. AbortSignal.timeout keeps a hung server from
// hanging the launcher (adb already has its own exec timeout).
export const STATUS_FETCH_TIMEOUT_MS = 8000;
// On-device model check when launching. Verified here as "Quest 3".
export const QUEST_MODEL_RE = /quest/i;

// ------------------------------------------------------------------ arg parsing

const FLAG_DEFS = {
  "--url": "url",
  "--host": "host",
  "--port": "port",
  "--wt-port": "wtPort",
  "--status": "statusUrl",
  "--serial": "serial",
  "--adb": "adb",
  "--aec": "aec",
  "--mic-codec": "micCodec",
  "--raster": "raster",
  "--dry-run": "dryRun",
  "--help": "help",
  "-h": "help",
};

export function parseArgs(argv) {
  const opts = {
    url: "",
    host: "",
    port: "",
    wtPort: "",
    statusUrl: DEFAULT_STATUS_URL,
    serial: "",
    adb: "adb",
    aec: "1",
    micCodec: REQUIRED_MIC_CODEC,
    raster: "",
    dryRun: false,
    help: false,
  };
  const args = [...argv];
  while (args.length > 0) {
    const flag = args.shift();
    const key = FLAG_DEFS[flag];
    if (!key) throw new Error(`unknown flag: ${flag} (see --help)`);
    if (key === "dryRun") {
      opts.dryRun = true;
      continue;
    }
    if (key === "help") {
      opts.help = true;
      continue;
    }
    const value = args.shift();
    if (value === undefined || value.startsWith("-")) {
      throw new Error(`flag ${flag} requires a value`);
    }
    opts[key] = value;
  }
  return opts;
}

export function usage() {
  return [
    "quest-viewer.mjs — open the native Quest Browser viewer for a clinical exam",
    "",
    "  node quest-viewer.mjs --url <clinical-exam-URL> [options]",
    "",
    "  --url <url>      clinical exam page served via `opencloudxr serve --url` (required)",
    "  --host <ip>      LAN IP for WebTransport host (default: fresh LAN IP from status)",
    "  --port <n>       viewer HTTP port (default: from status pairing URL, else 8080)",
    "  --wt-port <n>    WebTransport UDP port (default: from live status webtransportURL)",
    "  --status <url>   status endpoint (default: http://127.0.0.1:8080/api/status)",
    "  --serial <id>    adb device serial (default: auto, requires exactly one Quest)",
    "  --adb <bin>      adb binary (default: adb)",
    "  --aec <0|1>      echo cancellation hint (default: 1)",
    "  --mic-codec <c>  must be mulaw: Opus is skipped by the PCM stream (default: mulaw)",
    "  --raster <n>     eye raster px: 1680|1792|2048|2176 (default: $CLINIC_RASTER or clinic default; drives ?layerScale=)",
    "  --dry-run        print the plan, run no adb commands",
  ].join("\n");
}

// ------------------------------------------------------------------ validation

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOSTNAME_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/;

export function isValidIPv4(s) {
  const m = IPV4_RE.exec(String(s ?? "").trim());
  if (!m) return false;
  return m.slice(1, 5).every((octet) => Number(octet) <= 255);
}

export function isValidHostname(s) {
  const v = String(s ?? "").trim();
  if (!v || v.length > 253) return false;
  if (v.includes("@") || v.includes("/") || v.includes(":") || v.includes(" ")) return false;
  return HOSTNAME_RE.test(v);
}

export function isValidHost(s) {
  const v = String(s ?? "").trim();
  if (!v) return false;
  // A dotted numeric quad must be a valid IPv4 address; otherwise it is a
  // typo, not a hostname (e.g. 999.1.1.1 must not pass as a DNS name).
  if (/^[0-9.]+$/.test(v) && v.includes(".")) return isValidIPv4(v);
  return isValidIPv4(v) || isValidHostname(v);
}

export function isLoopbackHost(h) {
  const v = String(h ?? "").toLowerCase();
  if (v === "localhost" || v === "::1") return true;
  const m = IPV4_RE.exec(v);
  if (m) return Number(m[1]) === 127;
  return false;
}

export function parsePort(raw, name) {
  const n = Number(String(raw ?? "").trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`invalid ${name}: ${JSON.stringify(raw)} (want 1..65535)`);
  }
  return n;
}

// Clinical exam target: http(s) with a hostname; remote plaintext http is
// rejected (loopback http://localhost|127.0.0.1 stays allowed for local dev),
// mirroring the urlbridge target rules.
export function validateClinicalUrl(raw) {
  if (!raw) throw new Error("--url is required (clinical exam page for `serve --url`)");
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw new Error(`invalid --url: ${redactToken(String(raw))}`);
  }
  if (u.username || u.password) throw new Error("invalid --url: userinfo credentials are not allowed");
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`invalid --url scheme ${u.protocol}: only https:// (or http:// on loopback) is allowed`);
  }
  if (!u.hostname || !isValidHost(u.hostname)) {
    throw new Error(`invalid --url host: ${redactToken(String(raw))}`);
  }
  if (u.protocol === "http:" && !isLoopbackHost(u.hostname)) {
    throw new Error(`invalid --url: remote plaintext http://${u.hostname} is not allowed (use https:// or loopback)`);
  }
  return u;
}

// Query/hash stripped so clinical page params (ids, tokens) never reach logs.
export function stripURLQuery(raw) {
  try {
    const u = new URL(String(raw));
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return String(raw).split(/[?#]/)[0];
  }
}

// Defensive: delete ?token=/ ?access_token= (and userinfo) before any URL is
// logged/emitted. Query params that carry cert pins (hash) are preserved.
export function redactToken(raw) {
  const s = String(raw ?? "");
  try {
    const u = new URL(s);
    let dirty = false;
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
      dirty = true;
    }
    if (u.searchParams.has("token")) {
      u.searchParams.delete("token");
      dirty = true;
    }
    if (u.searchParams.has("access_token")) {
      u.searchParams.delete("access_token");
      dirty = true;
    }
    return dirty ? u.toString() : s;
  } catch {
    return s
      .replace(/:\/\/[^/\s'"`]+@/g, "://")
      .replace(/([?&])token=[^&'"`\s]*/g, (m, sep) => (sep === "?" ? "?" : ""))
      .replace(/([?&])access_token=[^&'"`\s]*/g, (m, sep) => (sep === "?" ? "?" : ""))
      .replace(/[?&]$/, "");
  }
}

// Status endpoint must stay local (loopback) and credential-free. The status
// payload carries the LAN WebTransport address; the endpoint itself must never
// be fetched over the network with embedded credentials.
export function validateStatusUrl(raw) {
  const s = String(raw ?? "");
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error("invalid --status: not a URL");
  }
  if (u.username || u.password) throw new Error("invalid --status: userinfo credentials are not allowed");
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`invalid --status scheme: ${u.protocol} (want http: or https:)`);
  }
  if (!isValidHost(u.hostname) || !isLoopbackHost(u.hostname)) {
    throw new Error(`invalid --status host: ${u.hostname || "(empty)"} (want a loopback host)`);
  }
  return u.toString();
}

// ------------------------------------------------------------------ status

export function defaultFetchFn(url, init) {
  return fetch(url, init);
}

export async function fetchStatus(fetchFn, statusUrl, { timeoutMs = STATUS_FETCH_TIMEOUT_MS } = {}) {
  const safeUrl = redactToken(statusUrl);
  let signal;
  try {
    signal = AbortSignal.timeout(timeoutMs);
  } catch {
    signal = undefined;
  }
  let resp;
  try {
    resp = await fetchFn(statusUrl, { headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) });
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      throw new Error(`status fetch timed out after ${timeoutMs}ms: GET ${safeUrl}`);
    }
    throw new Error(`status fetch failed: GET ${safeUrl}: ${err?.message ?? err}`);
  }
  if (resp.status === 401) {
    throw new Error(
      "status fetch: HTTP 401 from /api/status (server requires auth). " +
        "Unlock the dashboard / pair the headset first; this CLI never handles credentials.",
    );
  }
  if (!resp.ok) {
    throw new Error(`status fetch: GET ${safeUrl} -> HTTP ${resp.status}`);
  }
  try {
    return await resp.json();
  } catch (err) {
    throw new Error(`status fetch: invalid JSON from ${safeUrl}: ${err?.message ?? err}`);
  }
}

// Normalized live status. Throws on bad shape. Pairing URLs are redacted
// defensively (status must never carry ?token=, but never trust the wire).
export function validateStatus(st) {
  if (!st || typeof st !== "object") throw new Error("invalid status: expected a JSON object");
  if (typeof st.webtransportURL !== "string" || !st.webtransportURL) {
    throw new Error("invalid status: missing webtransportURL");
  }
  let wt;
  try {
    wt = new URL(st.webtransportURL);
  } catch {
    throw new Error(`invalid status webtransportURL: ${redactToken(st.webtransportURL)}`);
  }
  if (wt.protocol !== "https:") throw new Error(`invalid status webtransportURL scheme: ${wt.protocol} (want https:)`);
  if (!isValidHost(wt.hostname)) throw new Error(`invalid status webtransportURL host: ${redactToken(st.webtransportURL)}`);
  if (!wt.port) throw new Error("invalid status webtransportURL: missing port");

  const caTrusted = st.certMode === "ca" || st.caTrusted === true;
  let hashHex = null;
  if (!caTrusted) {
    const raw = String(st.certHash ?? st.certHashHex ?? st.hash ?? "");
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
      throw new Error("invalid status: certHash must be 64 hex chars (live pin) in pin mode");
    }
    hashHex = raw.toLowerCase();
  }

  const pairingURLs = Array.isArray(st.pairingURLs)
    ? st.pairingURLs.filter((u) => typeof u === "string").map(redactToken)
    : [];

  return {
    wtUrl: `https://${wt.hostname}:${wt.port}/q72b`,
    wtHost: wt.hostname,
    wtPort: Number(wt.port),
    caTrusted,
    hashHex, // live pin; stale ?hash= pins in pairing URLs are ignored
    pairingURLs,
    activeURL: typeof st.activeURL === "string" ? st.activeURL : "",
    micCodecHint: typeof st.micCodec === "string" ? st.micCodec : "",
  };
}

export function pairingHosts(pairingURLs) {
  const out = [];
  for (const raw of pairingURLs) {
    try {
      const u = new URL(raw);
      if (u.hostname && isValidHost(u.hostname)) out.push(u.hostname);
    } catch {
      // ignore unparsable entries; wt host is the fallback
    }
  }
  return out;
}

export function pairingHttpPort(pairingURLs) {
  for (const raw of pairingURLs) {
    try {
      const u = new URL(raw);
      if (u.port) return Number(u.port);
    } catch {
      // keep looking
    }
  }
  return 0;
}

// Fresh LAN host: explicit --host wins; else the first non-loopback host
// seen in status pairing URLs; else the live webtransportURL host (which may
// be loopback when no LAN interface is up — warn, the Quest cannot reach it).
export function resolveViewerHost({ explicitHost, wtHost, pairingURLs }) {
  const warnings = [];
  if (explicitHost) {
    if (!isValidHost(explicitHost)) throw new Error(`invalid --host: ${JSON.stringify(explicitHost)}`);
    if (isLoopbackHost(explicitHost)) {
      warnings.push(`--host ${explicitHost} is loopback; the Quest cannot reach it over Wi-Fi`);
    }
    return { host: explicitHost, warnings };
  }
  for (const h of pairingHosts(pairingURLs)) {
    if (!isLoopbackHost(h)) return { host: h, warnings };
  }
  if (isLoopbackHost(wtHost)) {
    warnings.push("status reports only a loopback host (no LAN interface?); the Quest cannot reach it — pass --host <lan-ip>");
  }
  return { host: wtHost, warnings };
}

export function resolveHttpPort({ explicitPort, pairingURLs, statusUrl }) {
  if (explicitPort !== "" && explicitPort !== undefined) return parsePort(explicitPort, "--port");
  const fromPairing = pairingHttpPort(pairingURLs);
  if (fromPairing) return parsePort(fromPairing, "status pairing port");
  try {
    const u = new URL(statusUrl);
    if (u.port) return parsePort(u.port, "status URL port");
  } catch {
    // fall through to default
  }
  return 8080;
}

// Clinic raster -> projection-layer scale. 1680/1792 share the 1.10 viewer
// default (query may be omitted); 2048 => 1.22, 2176 => 1.30. Pure.
export function layerScaleForRaster(raster) {
  const n = Number(String(raster ?? "").trim());
  if (!Number.isInteger(n) || !(n in CLINIC_LAYER_SCALE_BY_RASTER)) {
    throw new Error(`invalid raster: ${JSON.stringify(raster)} (want 1680|1792|2048|2176)`);
  }
  return CLINIC_LAYER_SCALE_BY_RASTER[n];
}

// Resolve the eye raster: explicit --raster wins, else $CLINIC_RASTER, else
// the exported clinic default (1792). Mirrors clinic-profile.mjs validation.
export function resolveClinicRaster({ explicit = "", env = process.env } = {}) {
  const raw = String(explicit ?? "").trim() || String(env?.CLINIC_RASTER ?? "").trim();
  if (!raw) return Number(DEFAULT_CLINIC_RASTER);
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid CLINIC_RASTER=${raw}. Use 1680, 1792, 2048, or 2176.`);
  }
  const parsed = Number(raw);
  if (!Object.hasOwn(CLINIC_LAYER_SCALE_BY_RASTER, String(parsed))) {
    throw new Error(`Unsupported CLINIC_RASTER=${raw}. Use 1680, 1792, 2048, or 2176.`);
  }
  return parsed;
}

// Explicit ?layerScale= must stay inside the viewer-supported range
// [1, 1.35]. Returns the numeric scale. Pure.
export function validateLayerScale(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < LAYER_SCALE_MIN || n > LAYER_SCALE_MAX) {
    throw new Error(`invalid layerScale: ${JSON.stringify(raw)} (want 1..1.35)`);
  }
  return n;
}

// Expected calibrated IWER dims for a layer scale:
// width = 2 * round(1680 * scale), height = round(1760 * scale).
// Applies to both the decoded texture and the XR layer. Pure.
export function expectedCalibratedDims(scale) {
  const n = validateLayerScale(scale);
  return {
    width: 2 * Math.round(IWER_CALIB_BASE_W * n),
    height: Math.round(IWER_CALIB_BASE_H * n),
  };
}

// Viewer URL: scheme follows trust (CA -> https, no pin; pin mode -> http +
// live hash). Query order is fixed for golden tests. No token is ever added.
// layerScale is appended last; the 1.10 default may be omitted (viewer
// default is unchanged).
export function buildViewerUrl({ scheme, host, port, wtUrl, hashHex, caTrusted, aec = "1", layerScale = null }) {
  if (!isValidHost(host)) throw new Error(`invalid viewer host: ${JSON.stringify(host)}`);
  const p = parsePort(port, "viewer port");
  if (aec !== "0" && aec !== "1") throw new Error(`invalid aec: ${JSON.stringify(aec)} (want 0 or 1)`);
  const q = new URLSearchParams();
  q.set("wt", wtUrl);
  if (!caTrusted) {
    if (!hashHex || !/^[0-9a-f]{64}$/.test(hashHex)) {
      throw new Error("pin mode requires the live 64-hex cert hash from /api/status");
    }
    q.set("hash", hashHex);
  }
  q.set("mode", "xr");
  q.set("mic", "1");
  q.set("audio", "1");
  q.set("micCodec", REQUIRED_MIC_CODEC);
  q.set("aec", aec);
  if (layerScale !== null && layerScale !== undefined && layerScale !== "") {
    const n = validateLayerScale(layerScale);
    if (Math.abs(n - LAYER_SCALE_DEFAULT) > 1e-9) q.set("layerScale", String(n));
  }
  return `${scheme}://${host}:${p}/?${q.toString()}`;
}

// ------------------------------------------------------------------ adb

export function defaultExecFn(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

// Single-quote for the on-device shell (`adb shell` joins argv with spaces,
// so a raw `&` would background the command). No local shell is involved
// (execFile), the quotes survive intact to the device shell.
export function quoteAdbShellArg(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

export function parseAdbDevices(text) {
  const devices = [];
  for (const line of String(text ?? "").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("List of") || t.startsWith("*")) continue;
    const [serial, state] = t.split(/\s+/);
    if (serial && state) devices.push({ serial, state });
  }
  return devices;
}

// Exactly one ready Quest by default; explicit --serial must match a ready one.
// Unauthorized/offline entries never count (and never get commands).
export function selectSerial(devices, explicit) {
  const ready = devices.filter((d) => d.state === "device");
  if (explicit) {
    const hit = ready.find((d) => d.serial === explicit);
    if (!hit) {
      const states = devices.map((d) => `${d.serial}:${d.state}`).join(", ") || "none";
      throw new Error(`adb serial ${JSON.stringify(explicit)} is not a ready device (seen: ${states})`);
    }
    return hit.serial;
  }
  if (ready.length === 0) {
    const states = devices.map((d) => `${d.serial}:${d.state}`).join(", ") || "none";
    throw new Error(`no ready Quest found via adb (seen: ${states}); connect one or pass --serial`);
  }
  if (ready.length > 1) {
    throw new Error(`multiple ready devices (${ready.map((d) => d.serial).join(", ")}); pass --serial to pick one`);
  }
  return ready[0].serial;
}

// Read-only model guard before launching: the selected adb device must report
// an Oculus/Meta Quest model via `shell getprop ro.product.model`
// (verified here as "Quest 3"). Runs only on the launch path, never in dry-run.
export function isQuestModel(model) {
  return QUEST_MODEL_RE.test(String(model ?? "").trim());
}

export function buildGetPropArgs(serial) {
  return ["-s", serial, "shell", "getprop", "ro.product.model"];
}

export async function confirmQuestDevice(execFn, adb, serial) {
  let out;
  try {
    out = await execFn(adb, buildGetPropArgs(serial));
  } catch (err) {
    throw new Error(`quest model check failed for adb serial ${JSON.stringify(serial)}: ${err?.message ?? err}`);
  }
  const model = String(out?.stdout ?? "").trim();
  if (!isQuestModel(model)) {
    throw new Error(
      `adb serial ${JSON.stringify(serial)} is not a Quest headset ` +
        `(ro.product.model=${JSON.stringify(model || "(empty)")}); refusing to launch`,
    );
  }
  return model;
}

export function parseAdbReverseList(text, selectedSerial) {
  // Unlike "forward --list", "adb -s SERIAL reverse --list" is scoped
  // to one device. Its first field can be a transport name (e.g. UsbFfs).
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const parts = t.split(/\s+/);
    if (parts.length !== 3 && parts.length !== 2) continue;
    const [hostSpec, targetSpec] = parts.slice(-2);
    const serial = selectedSerial || (parts.length === 3 && parts[0]);
    if (serial && hostSpec && targetSpec) out.push({ serial, hostSpec, targetSpec });
  }
  return out;
}

// Create the reverse spec only when free, skip when it already matches;
// anything else occupying the spec is a hard error (never steal ports).
export function reverseDecision(list, serial, spec) {
  const mine = list.filter((e) => e.serial === serial && e.hostSpec === spec);
  if (mine.some((e) => e.targetSpec === spec)) return "skip";
  if (mine.length > 0) {
    throw new Error(
      `adb reverse ${spec} is occupied by ${mine.map((e) => e.targetSpec).join(", ")}; refusing to steal it`,
    );
  }
  return "create";
}

export function reverseSpec(httpPort) {
  const p = parsePort(httpPort, "reverse port");
  return `tcp:${p}`;
}

export function buildReverseArgs(serial, spec) {
  return ["-s", serial, "reverse", spec, spec];
}

export function buildAmStartArgs(serial, viewerUrl) {
  return [
    "-s",
    serial,
    "shell",
    "am",
    "start",
    "-a",
    VIEW_ACTION,
    "-d",
    quoteAdbShellArg(viewerUrl),
    BROWSER_PKG,
  ];
}

// `adb shell am start` can print errors and still exit 0, so its output is
// the only signal that the browser actually opened. Any trimmed line
// starting with "Error" (stdout or stderr) is a failure. "Warning:" lines
// are not failures — e.g. the intent was delivered to the already-running
// browser instance. Device text is redacted before it is shown/recorded.
// The "Error:"/"Warning:" prefix is kept apart from redactToken: passed
// whole, such a line containing "?token=" parses as a URL with that scheme
// and gets mangled/lowercased; the remainder is still passed through
// redactToken, which strips token/access_token params and userinfo.
function redactDeviceLine(line) {
  const m = /^(?:Error|Warning):\s+/.exec(line);
  if (!m) return redactToken(line);
  return m[0] + redactToken(line.slice(m[0].length));
}

export function checkAmStartOutput(out, warnings) {
  const errors = [];
  const foundWarnings = [];
  for (const stream of [out?.stdout ?? "", out?.stderr ?? ""]) {
    for (const rawLine of String(stream).split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith("Error")) {
        errors.push(redactDeviceLine(line));
      } else if (
        line.startsWith("Warning:") ||
        line.startsWith("Activity not started, intent has been delivered")
      ) {
        foundWarnings.push(redactDeviceLine(line));
      }
    }
  }
  if (errors.length > 0) {
    throw new Error(
      `Quest Browser did not open: ${errors.join("; ")}; ` +
        `check that ${BROWSER_PKG} is installed and enabled`,
    );
  }
  warnings.push(...foundWarnings);
}

// ------------------------------------------------------------------ plan + main

export function validateOptions(opts) {
  if (opts.micCodec !== REQUIRED_MIC_CODEC) {
    throw new Error(`micCodec must be ${REQUIRED_MIC_CODEC}: Opus is skipped by the PCM mic stream`);
  }
  if (opts.aec !== "0" && opts.aec !== "1") throw new Error(`invalid --aec: ${JSON.stringify(opts.aec)} (want 0 or 1)`);
  if (!opts.adb) throw new Error("--adb must not be empty");
  validateClinicalUrl(opts.url);
  if (opts.host && !isValidHost(opts.host)) throw new Error(`invalid --host: ${JSON.stringify(opts.host)}`);
  if (opts.port !== "") parsePort(opts.port, "--port");
  if (opts.wtPort !== "") parsePort(opts.wtPort, "--wt-port");
  if (opts.raster !== "" && opts.raster !== undefined) resolveClinicRaster({ explicit: opts.raster, env: {} });
  return validateStatusUrl(opts.statusUrl);
}

export async function planView(opts, deps = {}) {
  const fetchFn = deps.fetchFn ?? defaultFetchFn;
  const execFn = deps.execFn ?? defaultExecFn;
  const adb = opts.adb || "adb";
  const warnings = [];

  const statusUrl = validateOptions(opts);
  const clinical = validateClinicalUrl(opts.url);

  const rawStatus = await fetchStatus(fetchFn, statusUrl);
  const st = validateStatus(rawStatus);
  if (st.micCodecHint && st.micCodecHint !== REQUIRED_MIC_CODEC) {
    warnings.push(`server prefers micCodec=${st.micCodecHint}; forcing ${REQUIRED_MIC_CODEC} (Opus is skipped by the PCM stream)`);
  }

  const { host, warnings: hostWarnings } = resolveViewerHost({
    explicitHost: opts.host,
    wtHost: st.wtHost,
    pairingURLs: st.pairingURLs,
  });
  warnings.push(...hostWarnings);

  const httpPort = resolveHttpPort({ explicitPort: opts.port, pairingURLs: st.pairingURLs, statusUrl });
  const wtPort = opts.wtPort !== "" ? parsePort(opts.wtPort, "--wt-port") : st.wtPort;
  const wtUrl = `https://${host}:${wtPort}/q72b`;
  if (opts.host && (host !== st.wtHost || wtPort !== st.wtPort)) {
    warnings.push(`--host override: WebTransport endpoint is now ${redactToken(wtUrl)} (was live ${redactToken(st.wtUrl)})`);
  }

  const scheme = st.caTrusted ? "https" : "http";
  const raster = resolveClinicRaster({ explicit: opts.raster ?? "", env: deps.env ?? process.env });
  const layerScale = layerScaleForRaster(raster);
  const viewerUrl = buildViewerUrl({
    scheme,
    // ADB reverse exposes HTTP on the Quest loopback secure context.
    // Only WebTransport uses the LAN address in pin mode.
    host: st.caTrusted ? host : "127.0.0.1",
    port: httpPort,
    wtUrl,
    hashHex: st.hashHex,
    caTrusted: st.caTrusted,
    aec: opts.aec,
    layerScale,
  });

  // Cross-check the clinical exam target against the server's active URL by
  // origin only (query may be stripped server-side under --no-trace). A
  // mismatch is fatal: launching the wrong page on the headset is worse than
  // aborting. Origins carry no query/token, so they are safe to report.
  if (st.activeURL) {
    try {
      const active = new URL(st.activeURL);
      if (active.host !== clinical.host || active.protocol !== clinical.protocol) {
        throw new Error(
          `server activeURL origin (${active.protocol}//${active.host}) does not match --url origin ` +
            `(${clinical.protocol}//${clinical.host}); refusing to launch the wrong exam page`,
        );
      }
    } catch (err) {
      if (err?.message?.includes("refusing to launch the wrong exam page")) throw err;
      warnings.push("server activeURL is unparsable; continuing with the live viewer endpoint");
    }
  }

  const spec = reverseSpec(httpPort);
  let serial = "";
  let reverse = "create";
  const commands = [];
  if (!opts.dryRun) {
    const devOut = await execFn(adb, ["devices", "-l"]);
    serial = selectSerial(parseAdbDevices(devOut.stdout), opts.serial);
    await confirmQuestDevice(execFn, adb, serial);
    const revOut = await execFn(adb, ["-s", serial, "reverse", "--list"]);
    reverse = reverseDecision(parseAdbReverseList(revOut.stdout, serial), serial, spec);
    if (reverse === "create") {
      commands.push([adb, ...buildReverseArgs(serial, spec)]);
      await execFn(adb, buildReverseArgs(serial, spec));
    }
    commands.push([adb, ...buildAmStartArgs(serial, viewerUrl)]);
    const amOut = await execFn(adb, buildAmStartArgs(serial, viewerUrl));
    checkAmStartOutput(amOut, warnings);
  } else {
    // Dry run still resolves the serial/direction when adb answers, but
    // never executes mutating commands. Unavailable adb -> placeholder.
    try {
      const devOut = await execFn(adb, ["devices", "-l"]);
      serial = selectSerial(parseAdbDevices(devOut.stdout), opts.serial);
      const revOut = await execFn(adb, ["-s", serial, "reverse", "--list"]);
      reverse = reverseDecision(parseAdbReverseList(revOut.stdout, serial), serial, spec);
    } catch (err) {
      warnings.push(`dry-run adb probe skipped: ${err?.message ?? err}`);
      serial = opts.serial || "<quest-serial>";
    }
    if (reverse === "create") commands.push([adb, ...buildReverseArgs(serial, spec)]);
    commands.push([adb, ...buildAmStartArgs(serial, viewerUrl)]);
  }

  return {
    viewerUrl,
    redactedUrl: redactToken(viewerUrl),
    examOrigin: `${clinical.protocol}//${clinical.host}`,
    serial,
    reverse,
    scheme,
    host,
    httpPort,
    raster,
    layerScale,
    wtUrl: redactToken(wtUrl),
    hashSource: st.caTrusted ? "none (CA mode)" : "live /api/status certHash",
    dryRun: Boolean(opts.dryRun),
    warnings,
    commands,
  };
}

export function formatPlan(plan) {
  const lines = [
    `viewer: ${redactToken(plan.redactedUrl)}`,
    `exam: ${plan.examOrigin}`,
    `serial: ${plan.serial}  reverse tcp:${plan.httpPort}: ${plan.reverse}  hash: ${plan.hashSource}`,
  ];
  for (const w of plan.warnings) lines.push(`warn: ${redactToken(w)}`);
  if (plan.dryRun) {
    lines.push("dry-run commands (not executed):");
    for (const c of plan.commands) lines.push(`  ${redactToken(c.join(" "))}`);
  } else {
    lines.push("executed:");
    for (const c of plan.commands) lines.push(`  ${redactToken(c.join(" "))}`);
  }
  return lines.join("\n");
}

async function main(argv, deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`error: ${err?.message ?? err}\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help || !opts.url) {
    process.stdout.write(`${usage()}\n`);
    if (!opts.help) process.exitCode = 2;
    return;
  }
  try {
    const plan = await planView(opts, deps);
    process.stdout.write(`${formatPlan(plan)}\n`);
  } catch (err) {
    process.stderr.write(`error: ${redactToken(err?.message ?? String(err))}\n`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] != null && import.meta.url === (await import("node:url").then((u) => {
  try {
    return u.pathToFileURL(process.argv[1]).href;
  } catch {
    return "";
  }
}));
if (isMain) {
  await main(process.argv.slice(2));
}
