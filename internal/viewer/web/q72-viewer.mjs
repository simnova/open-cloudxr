// Q72B viewer: WebTransport pin + datagrams, bounded uni-stream reads, dual
// WebCodecs HEVC latest-frame-wins decode, exact stereo pairing, XR layers
// SRGB8_ALPHA8 @90 with rotational reprojection, paced no-XR mode, ring export.
// Browser-only (WebTransport / WebCodecs / WebXR / WebGL). Pure logic in
// q72-wire.mjs + q72-reproject.mjs (unit-tested under node).
import { DeliveryPhase } from "./delivery-phase.mjs";
import { StandingQueue } from "./standing-queue.mjs";
import {
  encodeFeedback,
  FEEDBACK_VERSION,
  LOSS_BORDER_CLAMP,
  LOSS_DECODER_ERROR,
  LOSS_GAP50,
} from "./feedback.mjs";
import { encodeGazeTrailer, FOV_TIER_ADAPTIVE_FIXED, FOV_TIER_OFF } from "./feedback_gaze.mjs";
import {
  COMBINED_LEN,
  decodeQ72H,
  encodeCombinedDatagram,
  IWSDKInputLocomotor,
  isQ72H,
} from "./iwsdk-input-locomotion.mjs";
import { isQ72A, Q72AudioEngine } from "./q72-audio.mjs";
import { computeAdaptiveReprojectHomography, homographyCoversViewport } from "./q72-reproject.mjs";
import { WgpuLiveProbe } from "./q72-wgpu-live-probe.mjs";
import {
  AU_CAP,
  ageMs,
  decodeFrameHeader,
  decodeRtt,
  encodeLtrAck,
  encodePose,
  encodeRtt,
  FixedRing,
  FixedSubmitRing,
  submitRow,
  FRAME_HDR_LEN,
  HVCC_CAP,
  RING_CAP,
  rttEchoValid,
  StereoAssembler,
} from "./q72-wire.mjs";
import { canDrainStillBurst, poseStill } from "./still-burst.mjs";

// O(1) bounded timestamp ring buffer (eliminates 16k-element Array.splice per frame after ~3 min).
class TimeRing {
  constructor(cap) {
    this.buf = new Float64Array(cap);
    this.cap = cap;
    this.head = 0;
    this.len = 0;
  }
  push(t) {
    this.buf[this.head] = t;
    this.head = (this.head + 1) % this.cap;
    if (this.len < this.cap) this.len++;
  }
  hz() {
    if (this.len < 10) return 0;
    const newest = this.buf[(this.head - 1 + this.cap) % this.cap];
    const oldest = this.len < this.cap ? this.buf[0] : this.buf[this.head];
    const span = newest - oldest;
    return span > 0 ? (1000 * (this.len - 1)) / span : 0;
  }
}

export const POSE_HZ = 90;
const IDR_HOLD_MS = 220; // short 220 ms (~20 pkt) burst per IDR request to avoid epoch churn
const HUD_DEPTH_M = 2.5; // comfortable 2.5 m optical convergence for stereo HUD

/**
 * Computes per-eye nasal horizontal NDC vertex shift so an in-headset stereo HUD
 * converges comfortably at depthMeters (~2.5 m) instead of optical infinity.
 * Left eye shifts +X, right eye shifts -X (crossed/nasal disparity).
 */
export function computeHudShiftX(eye, views, depthMeters = HUD_DEPTH_M) {
  if (!views || views.length < 2 || !views[eye] || !views[eye].projectionMatrix) return 0;
  const pL = views[0]?.transform?.matrix;
  const pR = views[1]?.transform?.matrix;
  let ipd = 0.063;
  if (pL && pR && pL.length >= 15 && pR.length >= 15) {
    const d = Math.hypot(pR[12] - pL[12], pR[13] - pL[13], pR[14] - pL[14]);
    if (Number.isFinite(d) && d >= 0.054 && d <= 0.074) ipd = d;
  }
  const p0 = views[eye].projectionMatrix[0];
  if (!Number.isFinite(p0) || !(depthMeters > 0.2)) return 0;
  return ((eye === 0 ? 1 : -1) * p0 * (ipd * 0.5)) / depthMeters;
}
const STREAM_READ_MS = 2000; // bounded single-stream read budget
const FIN_WAIT_MS = 250; // bounded wait for FIN after AU
const RTT_READY_WAIT_MS = 100; // opt-in ping-only readiness bound
const RTS_MS = 1000; // RTT ping cadence
const MAX_STREAMS = 32; // bounded concurrent uni streams (absorbs Wi-Fi micro-bursts at 180 streams/s)
const PENDING_CAP = 32; // bounded decode-flight map per eye
// A single active stereo pair and room for a brief burst. Only slots
// actually used acquire full-sized GPU storage.
const XR_TEXTURE_SLOT_COUNT = 7;
const eyeSlots = (init) => Array.from({ length: XR_TEXTURE_SLOT_COUNT }, init);
const PING_CAP = 64; // bounded outstanding RTT pings
export const MIC_INFLIGHT_CAP = 10; // bounded pending mic datagrams (~10 x 10ms = 100ms voice)
const VEC_CAP = 512; // bounded telemetry vectors (rtts/gaps)
const SUBMIT_CAP = 16384; // bounded paired-submit ring (120 s @90 Hz = 10800)
const IDENT_H = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
// Shared read-only fallback FOV for drawEye (never mutated there): avoids
// allocating a fresh object per eye per XR frame when window.__q72Fov is unset.
const DEFAULT_FOV = Object.freeze({ cx: 0.5, cy: 0.5, kx: 0, ky: 0 });

// Fire-and-forget stream teardown operation: swallow synchronous throws and
// async rejections without awaiting (teardown must stay synchronous).
function ignoreStreamOp(op) {
  let result;
  try {
    result = op();
  } catch {
    return;
  }
  if (result && typeof result.catch === "function") result.catch(() => {});
}

function hexToBytes(hex) {
  const s = hex.replace(/[^0-9a-fA-F]/g, "");
  if (s.length !== 64) throw new Error("cert hash must hold 32 SHA-256 bytes");
  const b = new Uint8Array(s.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return b;
}

// Token propagation: the optional auth token rides on this page's
// ?token= query (e.g. from the scanned pairing URL). It is sent to
// /api/status as the X-OpenCloudXR-Token header and appended to the
// WebTransport URL (browsers cannot set headers on WebTransport), but is
// NEVER logged.
export function tokenFromLocationSearch(search) {
  try {
    return new URLSearchParams(search || "").get("token") || "";
  } catch {
    return "";
  }
}

export function resolveAuthToken(opts = {}) {
  // An explicit empty token selects cookie/ticket auth, even on a pairing URL.
  if (typeof opts.token === "string") return opts.token;
  try {
    return tokenFromLocationSearch(globalThis.location?.search);
  } catch {
    return "";
  }
}

// Append ?token= to a WebTransport URL when a token is configured and the
// URL does not already carry one. Returns the URL unchanged otherwise.
// The result contains the secret and must never be logged.
export function appendTokenToUrl(url, token) {
  if (!token || typeof url !== "string" || !url) return url;
  try {
    const u = new URL(url);
    if (u.searchParams.has("token")) return url;
    u.searchParams.set("token", token);
    return u.toString();
  } catch {
    if (/[?&]token=/.test(url)) return url;
    return url + (url.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(token);
  }
}

// The server no longer accepts this browser's session (server restart, logout,
// or the 8 h limit). Retrying cannot help: the user has to pair again.
class StreamAuthError extends Error {
  constructor() {
    super("session ended: pair this headset again");
    this.name = "StreamAuthError";
  }
}

// Browsers send no cookie on WebTransport, so a viewer unlocked by cookie
// trades it for a single-use ticket that opens the stream at wtUrl once.
// Returns "" when the server needs none. Throws StreamAuthError on 401 and a
// plain Error on anything worth retrying. The ticket must never be logged.
async function fetchStreamTicket(wtUrl) {
  const res = await fetch("/api/auth/stream-ticket", {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ host: new URL(wtUrl).hostname }),
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 401) throw new StreamAuthError();
  if (res.status === 404) return ""; // viewer served without the auth API
  if (!res.ok) throw new Error(`stream ticket request failed: HTTP ${res.status}`);
  // A JSON parse error may quote the body, so it is not passed on.
  const j = await res.json().catch(() => {
    throw new Error("stream ticket response unreadable");
  });
  return typeof j?.ticket === "string" ? j.ticket : "";
}

// The URL for ONE WebTransport open: ?token= when the page has the token,
// otherwise a fresh ?ticket=. Contains a secret; never log it.
async function authorizedStreamUrl(url, token) {
  const withToken = appendTokenToUrl(url, token);
  if (/[?&]token=/.test(withToken)) return withToken;
  const ticket = await fetchStreamTicket(url);
  if (!ticket) return url;
  const u = new URL(url);
  u.searchParams.set("ticket", ticket);
  return u.toString();
}

// CA mode: a CA-signed --cert/--key server needs no SHA-256 pin at all.
export function statusIsCaTrusted(j) {
  return !!j && (j.certMode === "ca" || j.caTrusted === true);
}

// Fetch the LIVE /api/status cert info from the same HTTP origin.
// Ratchet #40: the live pin wins over a stale ?hash= so a Quest Browser tab
// still holding a previous server run's pin can never black-screen on TLS
// mismatch after a restart. CA-signed servers report certMode:'ca' /
// caTrusted:true with an empty certHash, in which case callers must drop
// any stale pin and omit serverCertificateHashes entirely.
// Bounded to 1.5 s by default; every failure mode (offline, no endpoint,
// unit-test harness without a server) yields { hashHex: null,
// caTrusted: false } and the caller keeps its manual hash untouched.
export async function fetchLiveCertInfo(opts = {}) {
  const empty = { hashHex: null, caTrusted: false, certMode: null, micCodec: null, foveationK: null };
  const fetchFn = opts.fetchImpl ?? (typeof fetch === "function" ? fetch : null);
  if (!fetchFn) return empty;
  const url = opts.url ?? "/api/status";
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 1500;
  const token = resolveAuthToken(opts);
  let ctrl = null;
  try {
    ctrl = new AbortController();
  } catch {
    ctrl = null;
  }
  let timer = null;
  const timeoutP = new Promise((resolve) => {
    timer = setTimeout(() => {
      try {
        ctrl?.abort();
      } catch {
        /* noop */
      }
      resolve(null);
    }, timeoutMs);
  });
  const init = {};
  if (ctrl) init.signal = ctrl.signal;
  if (token) init.headers = { "X-OpenCloudXR-Token": token };
  let fetchP;
  try {
    fetchP = Promise.resolve(fetchFn(url, Object.keys(init).length ? init : undefined));
  } catch {
    if (timer) clearTimeout(timer);
    return empty;
  }
  fetchP.catch(() => {}); // timeout may win the race; never unhandled
  try {
    const res = await Promise.race([fetchP, timeoutP]);
    if (!res || res.ok === false) return empty;
    const j = await res.json();
    const caTrusted = statusIsCaTrusted(j);
    const raw = (j && (j.certHash ?? j.certHashHex ?? j.hash)) ?? null;
    let hashHex = null;
    if (typeof raw === "string") {
      const clean = raw.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
      hashHex = clean.length === 64 ? clean : null;
    }
    const rawMicCodec = j?.micCodec;
    const micCodec = rawMicCodec === "mulaw" || rawMicCodec === "opus" ? rawMicCodec : null;
    return {
      hashHex: caTrusted ? null : hashHex,
      caTrusted,
      certMode: caTrusted ? "ca" : typeof j?.certMode === "string" ? j.certMode : null,
      micCodec,
      foveationK: Number.isFinite(j?.foveationK) ? j.foveationK : null,
    };
  } catch {
    return empty;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchLiveCertHashHex(opts = {}) {
  const info = await fetchLiveCertInfo(opts);
  return info.hashHex;
}

// ---- Phase 3 (Track 3): bulletproof transport watchdog (pure policy) ----
// These helpers are the deterministic, unit-tested core of the viewer
// auto-reconnect watchdog. They never touch the DOM/WebXR/WebTransport, so
// node can exercise every decision branch exactly. The 90 Hz XR RAF path
// never calls them; only the 100 ms feedback loop and transport close events do.
const RECONNECT_DELAYS_MS = [250, 500, 1000, 2000, 5000];
export const FREEZE_THRESHOLD_MS = 2500;

// A close is a session takeover (newer tab/client) when the server says so.
// Code 1 is the app-level "replaced" code; the reason string is the fallback.
export function isReplacedClose(info) {
  if (!info) return false;
  if (info.closeCode === 1) return true;
  return /replaced/i.test(String(info.reason || ""));
}

// Exponential backoff: 250 -> 500 -> 1000 -> 2000 -> 5000 ms cap.
// Deterministic base only; the caller adds small jitter to de-sync clients.
export function nextReconnectDelayMs(attempt) {
  const a = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return RECONNECT_DELAYS_MS[Math.min(a, RECONNECT_DELAYS_MS.length - 1)];
}

// Two-strike ingress freeze policy over the existing 100 ms feedback loop:
//   strike 1 (strikes === 0): request an IDR probe (cheap, no transport reset)
//   strike 2 (strikes >= 1):  transport-only reconnect
// Inactive while not running, before the first paired frame, or while the
// page/XR session is hidden (sleep/system overlay) so a sleeping headset never
// triggers a false reconnect.
export function evalFreezeWatchdog(opts = {}) {
  const {
    running,
    pairedCount,
    nowMs,
    lastReceiptMs,
    hidden,
    xrVisible,
    strikes,
    thresholdMs = FREEZE_THRESHOLD_MS,
  } = opts;
  if (!running) return "none";
  if (hidden || !xrVisible) return "none"; // sleeping / not visible
  if (!(pairedCount > 0)) return "none"; // nothing has streamed yet
  if (!(lastReceiptMs > 0)) return "none"; // no receipt clock yet
  if (!(nowMs - lastReceiptMs >= thresholdMs)) return "none";
  return strikes > 0 ? "reconnect" : "probe_idr";
}

// ---- Lean per-eye stall telemetry (pure, node-testable) ----
// Age since the latest decoded OUTPUT for one eye on the local clock.
// atMs <= 0 (or non-finite nowMs) means "no output yet this session" -> 0,
// never negative. Scalar only: no allocations, no image/mic data.
export function eyeDecodedAgeMs(atMs, nowMs) {
  if (!(atMs > 0) || !Number.isFinite(nowMs)) return 0;
  const d = nowMs - atMs;
  return Math.max(d, 0);
}

// ---- Bounded-FIFO keep rule for the 2-entry pre-upload queue ----
// Transport and decode can consume the entire 60 ms pose-age budget
// before upload. Give a close pair of new arrivals one refresh to drain
// in order. Never wait for another frame. slotCount defaults to the
// legacy 3-slot ring (slots 0..2, so slot 3 is prohibited); the XR draw
// path passes the actual ring length.
export function shouldKeepQueuedPair(front, next, now, slotCount = 3) {
  if (!front || !next || !Number.isFinite(now)) return false;
  if (!Number.isInteger(slotCount) || slotCount < 1) return false;
  for (const pair of [front, next]) {
    const { preUploadedSlot: slot, queuedAtMs, sampleMs, poseSeq } = pair;
    if (!Number.isInteger(slot) || slot < 0 || slot >= slotCount || !Number.isInteger(poseSeq)) return false;
    if (
      !Number.isFinite(queuedAtMs) ||
      !Number.isFinite(sampleMs) ||
      !(sampleMs > 0 && sampleMs <= queuedAtMs && queuedAtMs <= now)
    )
      return false;
  }
  // PrepareStereoPair increments poseSeq per render even when two
  // animation frames used the same most recent headset sample.
  const gap = next.sampleMs - front.sampleMs;
  const queuedAgeMs = now - front.queuedAtMs;
  const frontPoseAgeMs = now - front.sampleMs;
  const nextPoseAgeMs = now - next.sampleMs;
  // 15 ms remains the general bound (with 250 ms / 24 ms limits). It widens
  // to 22 ms only for a fresh, tightly-sampled pair: both pose ages <=150 ms
  // and sample gap <=12 ms.
  const withinQueuedAge =
    queuedAgeMs <= 15 || (queuedAgeMs <= 22 && frontPoseAgeMs <= 150 && nextPoseAgeMs <= 150 && gap <= 12);
  return (
    front.preUploadedSlot !== next.preUploadedSlot &&
    Number.isInteger(front.epoch) &&
    front.epoch === next.epoch &&
    next.poseSeq > front.poseSeq &&
    gap >= 0 &&
    gap <= 24 &&
    front.queuedAtMs <= next.queuedAtMs &&
    withinQueuedAge &&
    frontPoseAgeMs <= 250
  );
}

// Display rate for the VR session: 90 Hz, or ?displayHz=72 for a scene made at
// 72 Hz. Then every picture is shown exactly once and none waits for a refresh.
export function displayHz(search, supported) {
  const hz = Number(new URLSearchParams(search || "").get("displayHz"));
  return hz > 0 && Array.from(supported ?? []).includes(hz) ? hz : 90;
}

// ---- HEVC codec derivation from wire hvcC (ISO 14496-15) ----
// hvcC[0]=version(1), [1]=space(2b)|tier(1b)|profile(5b), [2..5]=compat u32 BE,
// [6..11]=constraints, [12]=level_idc. Codec string carries profile + level so
// the decoder is configured ONLY by the real key (never a blind fixed guess).
// Throws on malformed hvcC; caller treats as needKey + drop (no orphan state).
export function deriveHevcCodec(hvcc) {
  if (!(hvcc instanceof Uint8Array) || hvcc.length < 13) throw new Error("hvcc too short");
  if (hvcc[0] !== 1) throw new Error("hvcc version != 1");
  const space = (hvcc[1] >> 6) & 3,
    tier = (hvcc[1] >> 5) & 1,
    profile = hvcc[1] & 0x1f;
  const compat = ((hvcc[2] << 24) | (hvcc[3] << 16) | (hvcc[4] << 8) | hvcc[5]) >>> 0;
  const level = hvcc[12];
  if (profile < 1 || profile > 3) throw new Error(`hvcc profile ${profile} unsupported (1-3)`);
  if (level === 0) throw new Error("hvcc level 0 invalid");
  const spaceStr = ["", "A", "B", "C"][space];
  const hex = compat.toString(16); // compat flags, minimal lowercase hex
  return `hvc1.${spaceStr}${profile}.${hex}.L${level}.${tier ? "H" : "B"}0`;
}

// Byte-exact hvcC comparison. The codec string above carries only profile,
// compatibility, tier and level, so two hvcC blobs with different SPS/PPS
// (e.g. another raster at the same level from a restarted encoder) derive
// the same string; the decoder must still be reconfigured with the new
// description when the bytes differ.
export function hvccBytesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// ---- Buffered chunk handling: retain remainder, never silently discard ----
function streamToReader(stream) {
  // Browser WebTransportReceiveStream is itself a ReadableStream.
  if (stream && typeof stream.getReader === "function") return stream.getReader();
  if (stream && stream.readable && typeof stream.readable.getReader === "function") {
    return stream.readable.getReader(); // compat fallback only
  }
  throw new Error("stream not readable");
}

class ChunkBuffer {
  constructor() {
    this.left = null;
  }
  // Read n bytes into a fresh Uint8Array. When deadline is Infinity (waiting
  // between frames on a persistent Q72S stream), returns null cleanly on FIN
  // when 0 bytes of the next record were read.
  async readExactly(reader, n, cap, deadline, allowCleanFinAtStart = false) {
    if (!Number.isInteger(n) || n < 1) throw new Error("read length invalid");
    if (n > cap) throw new Error("read cap exceeded");
    const out = new Uint8Array(n);
    let off = 0;
    if (this.left && this.left.length) {
      const k = Math.min(this.left.length, n);
      out.set(this.left.subarray(0, k), 0);
      off = k;
      this.left = k < this.left.length ? this.left.subarray(k) : null;
      if (off === n) return out;
    }
    while (off < n) {
      let r;
      if (Number.isFinite(deadline)) {
        const ms = deadline - performance.now();
        if (!(ms > 0)) throw new Error("read-timeout (deadline)");
        let tid;
        try {
          r = await Promise.race([
            reader.read(),
            new Promise((_, rej) => {
              tid = setTimeout(() => rej(new Error("read-timeout")), ms);
            }),
          ]);
        } finally {
          clearTimeout(tid);
        }
      } else {
        r = await reader.read();
      }
      if (r.done) {
        if (allowCleanFinAtStart && off === 0) return null;
        throw new Error(`stream FIN early (need ${n - off}B more)`);
      }
      const v = r.value;
      if (!v || !v.length) continue;
      const need = n - off;
      if (v.length <= need) {
        out.set(v, off);
        off += v.length;
      } else {
        out.set(v.subarray(0, need), off);
        off = n;
        this.left = v.subarray(need);
      }
    }
    return out;
  }
}

// Diagnostic pair-stream flag: explicit wire-only query pairStream=1,
// honored ONLY in noxr mode. Default absent: zero behavior change. The flag
// may ride on the page URL (bootstrap ?diag= page query) or on the
// WebTransport server URL query; either satisfies the explicit harness gate.
export function hasPairStreamFlag(pageSearch, serverUrl) {
  try {
    const q = new URLSearchParams(pageSearch || "");
    if (q.get("pairStream") === "1") return true;
  } catch {
    /* no page query */
  }
  try {
    if (typeof serverUrl === "string" && serverUrl.includes("pairStream=1")) {
      const u = new URL(serverUrl, "https://pair-stream.local/72b");
      if (u.searchParams.get("pairStream") === "1") return true;
    }
  } catch {
    /* bad server URL: no flag */
  }
  return false;
}

// Consume an incoming eye uni-stream: supports both long-lived persistent 'Q72S'
// streams (back-to-back self-delimited Q72F records with zero per-frame stream opens)
// and legacy single-frame 'Q72F' streams (strict FIN, no trailing bytes).
export async function consumeEyeStream(stream, onFrame, opts = {}) {
  const budgetMs = opts.budgetMs ?? STREAM_READ_MS;
  const isRunning = opts.isRunning ?? (() => true);
  const reader = streamToReader(stream);
  const buf = new ChunkBuffer();
  try {
    const magic = await buf.readExactly(reader, 4, 4, performance.now() + budgetMs);
    if (magic[0] === 0x51 && magic[1] === 0x37 && magic[2] === 0x32 && magic[3] === 0x53) {
      let count = 0;
      while (isRunning()) {
        const hdrBytes = await buf.readExactly(reader, FRAME_HDR_LEN, FRAME_HDR_LEN, Infinity, true);
        if (!hdrBytes) return { mode: "Q72S", count }; // clean EOF at record boundary
        if (!isRunning()) return { mode: "Q72S", count };
        const h = decodeFrameHeader(hdrBytes);
        const deadline = performance.now() + budgetMs;
        let hvcc = null;
        if (h.hvccLen > 0) hvcc = await buf.readExactly(reader, h.hvccLen, HVCC_CAP, deadline);
        const au = await buf.readExactly(reader, h.auLen, AU_CAP, deadline);
        onFrame(h, hvcc, au);
        count++;
      }
      return { mode: "Q72S", count };
    }
    const deadline = performance.now() + budgetMs;
    const restHdr = await buf.readExactly(reader, FRAME_HDR_LEN - 4, FRAME_HDR_LEN - 4, deadline);
    const hdrBytes = new Uint8Array(FRAME_HDR_LEN);
    hdrBytes.set(magic, 0);
    hdrBytes.set(restHdr, 4);
    const h = decodeFrameHeader(hdrBytes);
    let hvcc = null;
    if (h.hvccLen > 0) hvcc = await buf.readExactly(reader, h.hvccLen, HVCC_CAP, deadline);
    const au = await buf.readExactly(reader, h.auLen, AU_CAP, deadline);
    if (buf.left && buf.left.length) throw new Error("trailing bytes after AU");
    const finMs = Math.min(FIN_WAIT_MS, Math.max(1, deadline - performance.now()));
    let tid;
    let tail;
    try {
      tail = await Promise.race([
        reader.read(),
        new Promise((res) => {
          tid = setTimeout(() => res({ timeout: true }), finMs);
        }),
      ]);
    } finally {
      clearTimeout(tid);
    }
    if (tail && tail.timeout) throw new Error("no FIN (timeout) after AU");
    if (!tail.done || (tail.value && tail.value.length)) throw new Error("trailing bytes after AU");
    onFrame(h, hvcc, au);
    return { mode: "Q72F", count: 1 };
  } catch (e) {
    try {
      if (typeof reader.cancel === "function") await reader.cancel(e.message);
    } catch {
      /* noop */
    }
    throw e;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* noop */
    }
  }
}

// Read one WIRE frame stream: 176-B header, then hvcC + AU payloads, then FIN.
// Strict: FIN is REQUIRED (timeout without FIN throws); any byte past the AU
// (coalesced next-stream bytes or garbage) throws 'trailing bytes'.
export async function readFrameStream(stream, opts = {}) {
  const budgetMs = opts.budgetMs ?? STREAM_READ_MS;
  const deadline = performance.now() + budgetMs;
  const reader = streamToReader(stream);
  const buf = new ChunkBuffer();
  try {
    const hdrBytes = await buf.readExactly(reader, FRAME_HDR_LEN, FRAME_HDR_LEN, deadline);
    const h = decodeFrameHeader(hdrBytes); // strict: throws on any contract break
    let hvcc = null;
    if (h.hvccLen > 0) hvcc = await buf.readExactly(reader, h.hvccLen, HVCC_CAP, deadline);
    const au = await buf.readExactly(reader, h.auLen, AU_CAP, deadline);
    if (buf.left && buf.left.length) throw new Error("trailing bytes after AU");
    const finMs = Math.min(FIN_WAIT_MS, Math.max(1, deadline - performance.now()));
    let tail;
    try {
      tail = await Promise.race([
        reader.read(),
        new Promise((res) => setTimeout(() => res({ timeout: true }), finMs)),
      ]);
    } catch {
      throw new Error("FIN wait failed");
    }
    if (tail && tail.timeout) throw new Error("no FIN (timeout) after AU");
    if (!tail.done) throw new Error("trailing bytes after AU");
    const v = tail.value;
    if (v && v.length) throw new Error("trailing bytes after AU");
    return { h, hvcc, au };
  } catch (e) {
    try {
      if (typeof reader.cancel === "function") await reader.cancel(e.message);
    } catch {
      /* noop */
    }
    throw e;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* noop */
    }
  }
}

// Read one pair-stream: two complete Q72F records concatenated L then R on
// one uni stream (header/payload each via one reader readExactly), then a
// single clean FIN with no trailing bytes. Strict: any read failure throws
// before either eye is admitted (no partial single eyes); eye order must be
// L,R; speculative reads are forbidden (one reader, sequential).
export async function readPairStream(stream, opts = {}) {
  const budgetMs = opts.budgetMs ?? STREAM_READ_MS;
  const deadline = performance.now() + budgetMs;
  const reader = streamToReader(stream);
  const buf = new ChunkBuffer();
  try {
    const hdrL = await buf.readExactly(reader, FRAME_HDR_LEN, FRAME_HDR_LEN, deadline);
    const hL = decodeFrameHeader(hdrL);
    let hvccL = null;
    if (hL.hvccLen > 0) hvccL = await buf.readExactly(reader, hL.hvccLen, HVCC_CAP, deadline);
    const auL = await buf.readExactly(reader, hL.auLen, AU_CAP, deadline);
    const hdrR = await buf.readExactly(reader, FRAME_HDR_LEN, FRAME_HDR_LEN, deadline);
    const hR = decodeFrameHeader(hdrR);
    let hvccR = null;
    if (hR.hvccLen > 0) hvccR = await buf.readExactly(reader, hR.hvccLen, HVCC_CAP, deadline);
    const auR = await buf.readExactly(reader, hR.auLen, AU_CAP, deadline);
    if (buf.left && buf.left.length) throw new Error("trailing bytes after pair AU");
    const finMs = Math.min(FIN_WAIT_MS, Math.max(1, deadline - performance.now()));
    let tail;
    try {
      tail = await Promise.race([
        reader.read(),
        new Promise((res) => setTimeout(() => res({ timeout: true }), finMs)),
      ]);
    } catch {
      throw new Error("FIN wait failed");
    }
    if (tail && tail.timeout) throw new Error("no FIN (timeout) after pair AU");
    if (!tail.done) throw new Error("trailing bytes after pair AU");
    const v = tail.value;
    if (v && v.length) throw new Error("trailing bytes after pair AU");
    if (hL.eye !== 0 || hR.eye !== 1) throw new Error("pair-stream eye order must be L,R");
    return { hL, hvccL, auL, hR, hvccR, auR };
  } catch (e) {
    try {
      if (typeof reader.cancel === "function") await reader.cancel(e.message);
    } catch {
      /* noop */
    }
    throw e;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* noop */
    }
  }
}

// Optional projection-layer resolution: ?layerScale=1.22 (URL) or
// opts.layerScale (override wins). Validated to [1.0, 1.35]; default 1.10
// unchanged. Pure (node-testable): no DOM/WebXR/WebTransport access.
export const LAYER_SCALE_DEFAULT = 1.1;
export const LAYER_SCALE_MIN = 1.0;
export const LAYER_SCALE_MAX = 1.35;

export function parseLayerScale(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(n)) return null;
  if (n < LAYER_SCALE_MIN || n > LAYER_SCALE_MAX) return null;
  return n;
}

export function resolveLayerScale(opts = {}, search) {
  const rawOpts = opts?.layerScale;
  const hasExplicitOpts = rawOpts !== undefined && rawOpts !== null && rawOpts !== "";
  if (hasExplicitOpts) {
    const fromOpts = parseLayerScale(rawOpts);
    // Explicit but invalid never falls through to URL: safe default.
    if (fromOpts !== null) return fromOpts;
    return LAYER_SCALE_DEFAULT;
  }
  let raw = null;
  try {
    const s = search ?? globalThis.location?.search ?? "";
    raw = new URLSearchParams(s || "").get("layerScale");
  } catch {
    raw = null;
  }
  // Browser scenes get no sharpening on the Mac, so they use the largest layer.
  return parseLayerScale(raw) ?? (opts?.browserScene ? LAYER_SCALE_MAX : LAYER_SCALE_DEFAULT);
}

// Contrast-adaptive sharpening on the headset: ?sharpen=0..0.2 (URL) or
// opts.sharpen. It undoes the blur of resizing the stream to the layer and the
// layer to the panel. Browser scenes default to the maximum. Metal scenes default
// to 0, a single-tap draw, because the Mac sharpens them before the encoder.
export const SHARPEN_MAX = 0.2;
export function resolveSharpen(opts = {}, search = globalThis.location?.search) {
  const raw = opts.sharpen ?? new URLSearchParams(search || "").get("sharpen");
  if (raw === null || raw === "") return opts.browserScene ? SHARPEN_MAX : 0;
  const n = Number(raw);
  return n > 0 ? Math.min(n, SHARPEN_MAX) : 0;
}

// The unwarp must match the warp of the server this connection reaches, which can
// change across a restart. A ?fovK= in the viewer link (fixed) wins.
export function useStreamFoveation(k) {
  if (k === null || typeof window === "undefined" || window.__q72Fov?.fixed) return;
  window.__q72Fov = { cx: 0.5, cy: 0.5, kx: k, ky: k };
}

export function linkProgram(gl, vs, fs, name) {
  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vs],
    [gl.FRAGMENT_SHADER, fs],
  ]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const info = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`${name} shader compile: ${info}`);
    }
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`${name} program link: ${gl.getProgramInfoLog(program)}`);
  }
  return program;
}

// Ordered projection-layer scaleFactor attempts: the validated request
// first, then the existing 1.10 default, then native, then 1.0. De-duplicated
// (epsilon 1e-9) with non-finite/non-positive entries dropped. For the
// default request (1.10) this reduces to the historical [1.10, native, 1.0].
export function layerScaleCandidates(requested, nativeScale) {
  const req = parseLayerScale(requested) ?? LAYER_SCALE_DEFAULT;
  const out = [];
  for (const v of [req, LAYER_SCALE_DEFAULT, Number(nativeScale), 1.0]) {
    if (!Number.isFinite(v) || !(v > 0)) continue;
    if (out.some((e) => Math.abs(e - v) < 1e-9)) continue;
    out.push(v);
  }
  return out;
}

// Synchronously request the immersive session in the click handler BEFORE any
// await (user activation). Returns the promise; the viewer awaits it later.
// Call this as the FIRST statement of the Start-button onclick.
export function requestImmersiveSessionNow() {
  if (!navigator.xr) throw new Error("no navigator.xr");
  return navigator.xr.requestSession("immersive-vr", {
    requiredFeatures: ["layers"],
    optionalFeatures: ["local-floor", "hand-tracking"],
  });
}

export class Q72Viewer {
  constructor(opts) {
    this.url = opts.url;
    this.certHashHex = opts.certHashHex;
    // CA-signed mode (--cert/--key): no SHA-256 pin is used at all. The
    // optional auth token (never logged) authenticates /api/status fetches
    // via header and the WebTransport handshake via ?token=. Without it, each
    // handshake uses a single-use ticket (authorizedStreamUrl).
    this.caTrusted = opts.caTrusted === true || opts.certMode === "ca";
    this.token = resolveAuthToken(opts);
    if (this.caTrusted) this.certHashHex = "";
    this.overscan = opts.overscan ?? 0.07;
    this.layerScale = resolveLayerScale(opts);
    this.sharpen = resolveSharpen(opts);
    this.mode = opts.mode ?? "xr"; // 'xr' | 'noxr'
    this.turnMode = opts.turnMode === "off" || opts.turnMode === "smooth" ? opts.turnMode : "snap";
    this.enableAudio = opts.enableAudio ?? true;
    this.enableMic = opts.enableMic ?? false;
    // Mic stream may already be acquired inside the click gesture by index.html.
    // The host's preferred uplink codec comes from /api/status (or ?micCodec=).
    this.micStreamPromise = opts.micStreamPromise ?? null;
    const micQs = new URLSearchParams(globalThis.location?.search || "");
    const qMicCodec = micQs.get("micCodec");
    this.micCodec = qMicCodec === "mulaw" || qMicCodec === "opus" ? qMicCodec : null;
    this.aec = opts.aec ?? micQs.get("aec") === "1";
    this.audio =
      opts.audioEngine ??
      new Q72AudioEngine({
        onMicPacket: (dg) => this.sendMic(dg),
        onLog: (s) => this.log(s),
      });
    if (opts.audioEngine) {
      this.audio.onMicPacket = (dg) => this.sendMic(dg);
      this.audio.onLog = (s) => this.log(s);
    }
    this.locomotor = new IWSDKInputLocomotor({ turnMode: this.turnMode });
    this.worldViewMats = [new Float32Array(16), new Float32Array(16)];
    this.poseBuf = new Float32Array(64);
    this.combinedBuf = new Uint8Array(COMBINED_LEN);
    this.texDims = [
      [2048, 2048],
      [2048, 2048],
    ];
    this.texAllocated = [
      [0, 0],
      [0, 0],
    ];
    this.rtexRing = null; // 7-slot ring: 1 active + up to 6 pending [[texL,texR] x7]; GL storage allocated on first use per slot
    this.texAllocatedRing = eyeSlots(() => [
      [0, 0],
      [0, 0],
    ]);
    this.texTopDownRing = eyeSlots(() => [false, false]);
    this.activeTexSlot = 0;
    this.layerWidth = 0;
    this.layerHeight = 0;
    this.layerScaleFactor = 1.0;
    this.onLog = opts.onLog ?? (() => {});
    // Phase 8: one-shot stop notification for the Resume VR affordance. The
    // latch guarantees exactly one callback per stop cycle even when the XR
    // 'end' event races an explicit Stop click; start() re-arms it.
    this.onStopped = opts.onStopped ?? null;
    this._stoppedNotified = false;
    this.xrSessionPromise = opts.xrSessionPromise ?? null; // pre-requested (activation-safe)
    this.asm = new StereoAssembler({ holdMs: 140, encodeHoldMs: 300 });
    this.ring = new FixedRing(RING_CAP);
    this.submitRing = new FixedSubmitRing(SUBMIT_CAP); // one row per paired submit (120 s)
    this.keyHvcc = [new Map(), new Map()]; // poseSeq -> hvcc for paired-key config
    this.seq = 0;
    this.running = false;
    this.gen = 0; // stop generation: stale loops exit
    // Phase 3 (Track 3) transport watchdog state. Intentional stop/start and
    // single-flight reconnect guards are separate from the render generation.
    this._stopping = false; // stop() in flight: never reconnect, never re-enter stop
    this._starting = false; // start() in flight: no reconnect until the run is live
    this._reconnectTimer = null; // pending transport-only reconnect (never an XR restart)
    this._reconnectAttempt = 0; // backoff step; reset on the first paired frame
    this._freezeStrikes = 0; // 2-strike ingress freeze watchdog
    this._reconnecting = false; // _rebindTransport single-flight
    this._replacedFatal = false; // newer client took over: auto-reconnect disabled
    this._transportGen = 0; // transport epoch: stale closed handlers are ignored
    this._transportClosed = true; // no live transport yet
    this.transport = null;
    this.uniReader = null; // single stable reader for incomingUnidirectionalStreams
    this.dgReader = null; // single stable datagram reader
    this.dgWriter = null; // single cached datagram writer (latest-only, no await)
    this.decoders = [null, null];
    // Ratchet #40 dedicated decode worker (XR mode only, lazy-created on the
    // first stream; null = main-thread decode path is active/fallback).
    this.decodeWorker = null;
    this._workerFailed = false; // latched per start(): worker/transfer failure -> main-thread fallback
    this._workerGen = -1; // viewer generation the live worker was created for
    this._workerStallBase = 0; // main-thread ingressStalls offset folded into worker snapshots
    this._workerRingIdx = new Map(); // "poseSeq:eye" -> ring row index (bounded, see _setWorkerRingIdx)
    this.configured = [false, false];
    this.configCodec = [null, null]; // derived codec string per eye
    this.configHvcc = [null, null]; // hvcC bytes last configured per eye (copy)
    this.pendingDecode = [new Map(), new Map()]; // ts(us poseSeq) -> header, bounded
    this.inflight = 0;
    this.rtts = [];
    this.pingSeq = 1;
    this.pingAt = new Map(); // nonce -> {sendMs, sentNowMs, gen}, bounded PING_CAP
    this.rttAttempted = 0; // rttLoop wakes that attempted one probe
    this.rttSkipped = 0; // local admission skip (desiredSize<=0 / no transport)
    this.rttSent = 0; // writes submitted to the datagram writer
    this.rttRejected = 0; // async write rejections (post-submit promise reject)
    this.rttEchoes = 0; // valid echoes total (unbounded count; rtts vector is p95 window)
    this.micSent = 0; // mic datagrams submitted to the local writer
    this.micRejected = 0; // asynchronously rejected by the current writer
    this.micDropped = 0; // mic local admission drops (in-flight cap full / no transport)
    this._micInflight = 0; // pending mic write promises (bounded MIC_INFLIGHT_CAP, never awaited)
    this._micEpoch = 0; // bumped on teardown/reset: stale write settles never touch the new run
    this.rttReady = new URLSearchParams(globalThis.location?.search).get("rttReady") !== "0";
    this.fastSubmitIndex = new URLSearchParams(globalThis.location?.search).get("fastSubmitIndex") === "1";
    // Opt-in diagnostic pair-stream: explicit wire-only query pairStream=1,
    // honored ONLY in noxr mode (this.mode === 'noxr'). Default absent: zero
    // behavior change (per-eye streams via readFrameStream/handleStream).
    this.pairStream = hasPairStreamFlag(globalThis.location?.search, opts.url) && this.mode === "noxr";
    // Opt-in no-XR Quest WebGL2 VideoFrame upload-only arm (exact URL: ?noxrGlUpload=1).
    // Honored ONLY in noxr mode (retainPair no-XR branch). Default '0'/absent:
    // zero behavior change (no GL context, no uploads, no extra metrics cost).
    this.noxrGlUpload = new URLSearchParams(globalThis.location?.search).get("noxrGlUpload") === "1";
    this.glUploadPairs = 0; // verified successful upload pairs (one gl.getError each)
    this.glUploadFail = 0; // failed upload pairs (first error kept, never thrown)
    this.glUploadErrorFirst = null;
    this.glUploadTimes = []; // bounded synchronous-issue ms per verified pair (VEC_CAP)
    this.glUploadReady = false;
    this.glRenderer = "";
    this.glVendor = "";
    // Opt-in no-XR Quest WebGPU importExternalTexture upload-only arm (exact
    // URL: ?noxrWebGpu=1). Honored ONLY in noxr mode, mutually exclusive with
    // the equivalent ?noxrGlUpload=1 flag (never stacked: active requires the
    // GL flag absent; both set disables WebGPU with an explicit diagnostic).
    // Default '0'/absent: zero behavior change (no adapter/device, no extra
    // metrics cost).
    this.noxrWebGpu = new URLSearchParams(globalThis.location?.search).get("noxrWebGpu") === "1";
    this.noxrWebGpuActive = this.noxrWebGpu && this.mode === "noxr" && !this.noxrGlUpload;
    this.wgpuPairs = 0; // verified successful upload pairs (one submit each)
    this.wgpuFail = 0; // failed upload pairs (first error kept, never thrown)
    this.wgpuErrorFirst = null;
    this.wgpuTimes = []; // bounded synchronous-issue ms per verified pair (VEC_CAP)
    this.wgpuReady = false;
    this.wgpuAdapter = ""; // adapter census string only, NOT a hardware claim
    this.wgpuInitMs = 0;
    this.wgpuUnsupportedReason =
      this.noxrWebGpu && this.noxrGlUpload ? "mutually exclusive with noxrGlUpload; webgpu disabled" : null;
    this.wgpuValidationErrors = 0;
    this.wgpuLost = 0;
    this.wgpuProbe = null;
    this.rttReadyWaited = 0;
    this.rttReadyTimedOut = 0;
    this.rttReadyWaitMaxMs = 0;
    this.rttEvicted = 0; // pending evictions to keep PING_CAP bounded
    this.ingressStalls = 0;
    this.lastReceiptMs = 0;
    this.pairedCount = 0;
    this.submittedPairs = 0;
    this.freshUploads = 0; // fresh GPU uploads (once per new pair identity)
    this.preservedQueuedPairs = 0; // fronts kept by shouldKeepQueuedPair/Triple over the >60ms drain
    this.deliveryPhase = new DeliveryPhase();
    this.standingQueue = new StandingQueue();
    this.standingQueueDrops = 0; // drawTrackedPair: pairs skipped because the queue never drained
    this.lastFreshAt = 0;
    this.pacedRepeats = 0;
    this.stillBurstDraws = 0;
    this.queueOverflowDrops = 0; // retainPair: oldest pending evicted/reused when pending slots are full
    this.queueAgeShedDrops = 0; // drawTrackedPair: stale or motion-incompatible fronts shed
    this.reprojectDraws = 0; // every-RAF reprojection draws from cached textures
    this.decodedCount = [0, 0];
    // Lean per-eye stall telemetry: scalar numbers only (no frames, no
    // image/mic bytes). Decoded* tracks the latest decoder OUTPUT per eye;
    // Presented* tracks the latest pair submitted to the app draw path per
    // eye (2D canvas or XR layer upload) — NOT a compositor vsync/display
    // claim. Zero means "none yet this session"; resetEyeTelemetry() clears
    // on every fresh start().
    this.eyeDecodedAtMs = [0, 0]; // Window-clock performance.now() of latest decoded output per eye
    this.eyeDecodedPoseSeq = [0, 0]; // source pair ID of latest decoded output per eye
    this.eyeDecodedSampleMs = [0, 0]; // source capture sampleMs of latest decoded output per eye
    this.eyePresentedPoseSeq = [0, 0]; // source pair ID last submitted to app draw per eye
    this.eyePresentedSampleMs = [0, 0]; // source capture sampleMs last submitted to app draw per eye
    this.orphanOutputs = 0;
    this.reconfigs = 0;
    this.drawErrors = 0;
    this.decoderErrors = 0;
    this.drawErrorFirst = null;
    this._glCheckedDraws = 0;
    this.outOfRange = 0;
    this.laterEyeGaps = [];
    this.lastPairMs = 0;
    this.xrSession = null;
    this.xrRefSpace = null;
    this.lastHapticSeq = [0, 0];
    this.hapticsPlayed = 0;
    this.feedbackSeq = 0;
    this.feedbackSent = 0;
    this._fbPrevStalls = 0;
    this._fbPrevOutOfRange = 0;
    this._fbPrevDecoderErr = 0;
    this._fbPendingLossFlags = 0; // flags in an unsent (backpressured) packet, retried next send
    this.enableHud = opts.enableHud ?? new URLSearchParams(globalThis.location?.search).get("hud") === "1";
    this.hudAuBytes = 0;
    this.lastAuBytes = [0, 0];
    this.xrYawRateDps = 0;
    this.xrPitchRateDps = 0;
    this._prevXrFwd = null;
    this._prevXrSampleMs = 0;
    this.hudBitrateMbps = 0;
    this.hudLastPaintMs = 0;
    this.hudDirty = false;
    this.hudTimer = null;
    this.hudProg = null;
    this.hudLoc = null;
    this.hudQuad = null;
    this.hudTex = null;
    this.hudCanvas = null;
    this.hudCtx = null;
    this.gl = null;
    this.xrBinding = null;
    this.projLayer = null;
    this.xrFBO = null; // private reusable FBO for texture-type layers
    this.rvao = null; // WebGL2 VAO for the reproject fullscreen triangle (null = fallback path)
    this._boundXrColorTex = null; // colorTexture currently attached to xrFBO (TBDR flush avoidance)
    this.pairQueue = []; // bounded FIFO pending queue: up to 6 pre-uploaded pairs (7-slot ring, 1 active) absorbs decode bursts
    this.cachedPair = null; // uploaded GPU textures: {poseSeq,epoch,capC2W_L,capProj_L,capC2W_R,capProj_R,sampleMs,recvMs,decodeMs}
    this.poseMats = null; // latest local pose matrices for uplink
    this.rafTimes = new TimeRing(SUBMIT_CAP); // XR RAF timestamps (O(1) ring, zero splice)
    this.drawTimes = new TimeRing(SUBMIT_CAP); // fresh app-draw timestamps (O(1) ring)
    this.noxrHz = 0; // explicit no-XR scorer window rate (NOT native timing)
    this._pairTimes = [];
    this._lastLogAt = 0;
    this._lastDropLogAt = 0; // throttle dependency-drop logs (no per-frame log)
  }
  setTurnMode(mode) {
    this.turnMode = mode === "off" || mode === "smooth" ? mode : "snap";
    if (this.locomotor) this.locomotor.turnMode = this.turnMode;
  }

  resetEyeTelemetry() {
    // Fresh session: clear per-eye stall telemetry in place (no allocation).
    // Ages read as 0 = "no decoded output yet" until the first output lands.
    for (let eye = 0; eye < 2; eye++) {
      this.eyeDecodedAtMs[eye] = 0;
      this.eyeDecodedPoseSeq[eye] = 0;
      this.eyeDecodedSampleMs[eye] = 0;
      this.eyePresentedPoseSeq[eye] = 0;
      this.eyePresentedSampleMs[eye] = 0;
    }
  }

  log(...a) {
    const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    if (now - this._lastLogAt < 200 && String(a[0]).startsWith("eye")) return; // throttle hot path
    this._lastLogAt = now;
    this.onLog(a.join(" "));
  }
  dropLog(msg) {
    // Dependency/transport drops: counted always, logged at most 1 Hz.
    const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    if (now - this._lastDropLogAt < 1000) return;
    this._lastDropLogAt = now;
    this.onLog(msg);
  }

  async start() {
    // Fresh run: clear every stop/reconnect latch before any await. _starting
    // suppresses transport auto-reconnect until the run is fully live and is
    // always cleared in finally (even when start throws).
    this._stopping = false;
    this._replacedFatal = false;
    this._stoppedNotified = false;
    this._reconnectAttempt = 0;
    this._freezeStrikes = 0;
    this.resetEyeTelemetry(); // fresh session: stale per-eye ages/IDs must not leak across runs
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._starting = true;
    try {
      await this._startInner();
    } finally {
      this._starting = false;
    }
  }

  async _startInner() {
    const genAtStart = this.gen;
    this._workerFailed = false; // fresh session: retry the decode worker lazily
    this._workerRingIdx.clear();
    // Isolated WebGPU upload-arm warmup BEFORE the transport ready/start
    // handshake: adapter/device + precreated 2x1792^2 targets/pipeline/
    // sampler. Fail closed with an explicit diagnostic; never gates
    // transport/decoders (baseline wire+decode still runs).
    if (this.noxrWebGpuActive) {
      const generation = this.gen;
      try {
        await this.ensureNoxrWebGpu();
      } catch (e) {
        this.wgpuReady = false;
        if (!this.wgpuErrorFirst) this.wgpuErrorFirst = String((e && e.message) || e);
        if (!this.wgpuUnsupportedReason) this.wgpuUnsupportedReason = String((e && e.message) || e);
      }
      if (generation !== this.gen) return;
    }
    // Ratchet #40: auto-refresh the live cert pin from same-origin /api/status
    // BEFORE opening WebTransport, so a stale Quest Browser tab (?hash= from a
    // previous server run) never black-screens on TLS pin mismatch. 1.5 s bound;
    // any failure (offline / unit test / no endpoint) keeps the manual hash.
    // CA-signed servers (certMode:'ca' / caTrusted:true) instead clear the
    // stale pin and omit serverCertificateHashes entirely below.
    {
      const liveInfo = await fetchLiveCertInfo({ timeoutMs: 1500, token: this.token });
      if (genAtStart !== this.gen) return;
      // ?micCodec= (already in this.micCodec) wins over the live server hint.
      if (!this.micCodec && liveInfo.micCodec) this.micCodec = liveInfo.micCodec;
      useStreamFoveation(liveInfo.foveationK);
      if (liveInfo.caTrusted) {
        this.caTrusted = true;
        this.certHashHex = "";
      } else if (liveInfo.hashHex) {
        const curHash = String(this.certHashHex || "")
          .replace(/[^0-9a-fA-F]/g, "")
          .toLowerCase();
        if (liveInfo.hashHex !== curHash) {
          this.log("cert hash refreshed from live /api/status (stale pin replaced)");
          this.certHashHex = liveInfo.hashHex;
        }
      }
    }
    if (this.caTrusted) this.certHashHex = "";
    // Browsers send neither headers nor cookies on WebTransport: the
    // credential rides on the handshake URL. Never log it.
    let wtUrl;
    try {
      wtUrl = await authorizedStreamUrl(this.url, this.token);
    } catch (e) {
      if (genAtStart !== this.gen) return;
      if (e instanceof StreamAuthError) await this._stopForAuth();
      throw e;
    }
    if (genAtStart !== this.gen) return;
    if (this.caTrusted) {
      this.transport = new WebTransport(wtUrl, { allowPooling: false });
    } else {
      const hashes = [hexToBytes(this.certHashHex)];
      this.transport = new WebTransport(wtUrl, {
        allowPooling: false,
        serverCertificateHashes: hashes.map((b) => ({ algorithm: "sha-256", value: b.buffer })),
      });
    }
    // Transport epoch: any closed handler from a previous run/rebind is stale.
    this._transportClosed = false;
    this._watchTransportClosed(this.transport, ++this._transportGen);
    await this.transport.ready;
    // stop() may have bumped the generation while ready was pending: never
    // continue into readers/loops for a run the user already stopped.
    if (genAtStart !== this.gen) {
      try {
        this.transport?.close();
      } catch {
        /* noop */
      }
      return;
    }
    if (!this.running && this.gen === 0) {
      /* fall through: start below */
    }
    this.log("WT ready");
    this.running = true;
    const gen = this.gen;
    this.setupDecoders();
    // Single stable readers/writers (never a fresh lock per iteration).
    try {
      this.uniReader = this.transport.incomingUnidirectionalStreams.getReader();
    } catch (e) {
      throw new Error(`uni streams reader: ${e.message}`);
    }
    try {
      this.dgReader = this.transport.datagrams.readable.getReader();
      this.dgWriter = this.transport.datagrams.writable.getWriter();
    } catch {
      /* datagrams optional-degraded: poseLoop falls back per-packet */
    }
    this.recvDatagrams(gen).catch(() => {});
    this.acceptStreams(gen).catch(() => {});
    this.rttLoop(gen).catch(() => {});
    this.feedbackLoop(gen).catch(() => {});
    if (this.enableAudio || this.enableMic) {
      this.audio
        .start({
          enableSpeaker: this.enableAudio,
          enableMic: this.enableMic,
          micStreamPromise: this.micStreamPromise,
          micCodec: this.micCodec,
          aec: this.aec,
        })
        .catch((e) => this.log(`audio start warn: ${e?.message || e}`));
    }
    if (this.mode === "xr") {
      this.poseFromRafOnly = true; // uplink driven by XR RAF (latest-only)
      await this.startXR(gen);
    } else {
      this.poseLoop(gen).catch(() => {});
      this.noxrLoop();
    }
    if (this.xrSession) {
      this.xrSession.addEventListener(
        "end",
        () => {
          // Intentional stop() ends the session itself: never re-enter stop
          // (that would double-bump gen and tear down a fresh run).
          if (this._stopping) return;
          // Quest sleep / Oculus button exit ends the XRSession without a Stop
          // click: tear down and let the UI offer one-tap Resume VR.
          this.stop("xr-end").catch(() => {});
        },
        { once: true },
      );
    }
  }

  // ---- Phase 3 (Track 3): transport-only auto-reconnect ----
  // Never calls xrSession.end() or requestSession(): the XR session, GL
  // context/layers and the 90 Hz RAF keep running untouched; only the dead
  // WebTransport plus its readers/worker/decoders are rebuilt.
  _watchTransportClosed(transport, transportGen) {
    if (!transport || !transport.closed || typeof transport.closed.then !== "function") return;
    const onClosed = (info) => this._onTransportClosed(transportGen, info);
    try {
      transport.closed.then(onClosed, onClosed).catch(() => {});
    } catch {
      /* noop */
    }
  }

  _onTransportClosed(transportGen, info) {
    if (transportGen !== this._transportGen) return; // stale transport (prior run/rebind)
    this._transportClosed = true;
    if (this._stopping || this._starting) return; // intentional stop / startup owns teardown
    if (isReplacedClose(info)) {
      this._replacedFatal = true;
      this.log("session replaced by newer client — auto-reconnect disabled");
      // Phase 8: a takeover ends this client's run so the UI can offer Resume.
      this.stop("replaced").catch(() => {});
      return;
    }
    if (this.running) this._scheduleTransportReconnect("transport closed");
  }

  _scheduleTransportReconnect(reason) {
    if (!this.running || this._stopping || this._starting || this._replacedFatal || this._reconnecting)
      return;
    if (this._reconnectTimer) return; // single-flight: one pending attempt
    const attempt = this._reconnectAttempt++;
    // Deterministic exponential base + small jitter so two viewers never
    // reconnect in lockstep against a restarting server.
    const delay = nextReconnectDelayMs(attempt) + Math.floor(Math.random() * 50);
    this.log(`transport reconnect in ${delay}ms (${reason})`);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._rebindTransport(reason).catch(() => {});
    }, delay);
  }

  // The session is gone: end the run, and leave VR so the page can ask for a
  // new pairing code. A start() that failed early has not taken over the
  // pre-requested XR session yet, so stop() would not end it.
  async _stopForAuth() {
    if (!this.xrSession) this.xrSessionPromise?.then((s) => s?.end()).catch(() => {});
    await this.stop("auth");
  }

  // Tear down ONLY transport-bound state: transport, readers, decode worker,
  // VideoDecoders. this.xrSession / xrRefSpace / GL textures and programs stay
  // alive so the headset never leaves immersive mode or re-requests a session.
  _teardownTransportForRebind() {
    this._transportGen++; // old transport's closed handler is now stale
    ignoreStreamOp(() => this.uniReader?.cancel?.());
    ignoreStreamOp(() => this.uniReader?.releaseLock?.());
    ignoreStreamOp(() => this.dgReader?.cancel?.());
    ignoreStreamOp(() => this.dgReader?.releaseLock?.());
    ignoreStreamOp(() => this.dgWriter?.releaseLock?.());
    this.uniReader = this.dgReader = this.dgWriter = null;
    const old = this.transport;
    this.transport = null;
    this._transportClosed = true;
    try {
      old?.close();
    } catch {
      /* noop */
    }
    try {
      this.decodeWorker?.postMessage({ type: "reset" });
    } catch {
      /* noop */
    }
    try {
      this.decodeWorker?.terminate();
    } catch {
      /* noop */
    }
    this.decodeWorker = null;
    this._workerGen = -1;
    this._workerFailed = false; // allow a fresh worker for the new transport
    this._workerRingIdx.clear();
    for (const d of this.decoders) {
      try {
        d?.close();
      } catch {
        /* noop */
      }
    }
    this.decoders = [null, null];
    this.configured = [false, false];
    this.configCodec = [null, null];
    this.configHvcc = [null, null];
    this.pendingDecode[0].clear();
    this.pendingDecode[1].clear();
    this.keyHvcc[0].clear();
    this.keyHvcc[1].clear();
    this.pingAt.clear();
    this._resetMicInflight(); // stale mic write settles must not touch the rebound transport
    // Server restart: the new server renumbers audio seqs, haptic seqs and
    // video epochs from low values, so stale downlink counters would drop
    // its first packets/pulses/keys. Reset only that sequence state here
    // (rebind only): the AudioContext, worklet, mic and XR session stay
    // live, and the within-connection reorder guards are untouched.
    try {
      this.audio?.resetDownlinkSequenceState?.();
    } catch {
      /* noop */
    }
    this.lastHapticSeq = [0, 0];
    // Replace the main-thread assembler (the worker path already gets a
    // fresh one): its old epoch would refuse the restarted server's keys
    // as stale-epoch, and _setNeedKey does not clear the epoch. Close any
    // VideoFrames it still holds exactly once, keep the same options, and
    // leave the fresh assembler demanding a key.
    try {
      const oldAsm = this.asm;
      for (const slot of oldAsm?.slots ?? []) {
        try {
          slot?.closeAll?.();
        } catch {
          /* noop */
        }
      }
      this.asm = new StereoAssembler({
        holdMs: Number.isFinite(oldAsm?.holdMs) ? oldAsm.holdMs : 140,
        encodeHoldMs: Number.isFinite(oldAsm?.encodeHoldMs) ? oldAsm.encodeHoldMs : 300,
      });
    } catch {
      try {
        this.asm.needKey = true;
      } catch {
        /* noop */
      }
    }
  }

  async _rebindTransport(reason = "transport") {
    if (this._reconnecting || this._stopping || !this.running || this._replacedFatal) return;
    this._reconnecting = true;
    const genAtStart = this.gen;
    let retry = false;
    try {
      // Refresh the live pin first (bounded 1.5 s): a server restart may have
      // rotated its self-signed cert. Failure keeps the current pin.
      const liveInfo = await fetchLiveCertInfo({ timeoutMs: 1500, token: this.token });
      if (this._stopping || !this.running || genAtStart !== this.gen) return;
      if (!this.micCodec && liveInfo.micCodec) this.micCodec = liveInfo.micCodec;
      useStreamFoveation(liveInfo.foveationK);
      if (liveInfo.caTrusted) {
        this.caTrusted = true;
        this.certHashHex = "";
      } else if (liveInfo.hashHex) {
        const curHash = String(this.certHashHex || "")
          .replace(/[^0-9a-fA-F]/g, "")
          .toLowerCase();
        if (liveInfo.hashHex !== curHash) this.certHashHex = liveInfo.hashHex;
      }
      if (this.caTrusted) this.certHashHex = "";
      this._teardownTransportForRebind();
      const wtUrl = await authorizedStreamUrl(this.url, this.token);
      if (this._stopping || !this.running || genAtStart !== this.gen) return;
      let transport;
      if (this.caTrusted) {
        transport = new WebTransport(wtUrl, { allowPooling: false });
      } else {
        const hashes = [hexToBytes(this.certHashHex)];
        transport = new WebTransport(wtUrl, {
          allowPooling: false,
          serverCertificateHashes: hashes.map((b) => ({ algorithm: "sha-256", value: b.buffer })),
        });
      }
      this.transport = transport;
      this._transportClosed = false;
      this._watchTransportClosed(transport, ++this._transportGen);
      try {
        await transport.ready;
      } catch (e) {
        if (this.transport === transport) {
          this.transport = null;
          this._transportClosed = true;
        }
        throw e;
      }
      if (this._stopping || !this.running || genAtStart !== this.gen) {
        try {
          transport.close();
        } catch {
          /* noop */
        }
        if (this.transport === transport) {
          this.transport = null;
          this._transportClosed = true;
        }
        return;
      }
      try {
        this.uniReader = transport.incomingUnidirectionalStreams.getReader();
      } catch (e) {
        throw new Error(`uni streams reader: ${e.message}`);
      }
      try {
        this.dgReader = transport.datagrams.readable.getReader();
        this.dgWriter = transport.datagrams.writable.getWriter();
      } catch {
        /* datagrams optional-degraded: poseLoop falls back per-packet */
      }
      this.setupDecoders();
      // Restart ONLY the transport-fed loops on the existing gen/session;
      // rtt/feedback/pose/XR loops never stopped.
      this.recvDatagrams(this.gen).catch(() => {});
      this.acceptStreams(this.gen).catch(() => {});
      this.log(`transport rebound (${reason})`);
    } catch (e) {
      this.log(`transport rebind failed: ${(e && e.message) || e}`);
      if (genAtStart === this.gen) {
        this._transportClosed = true;
        if (e instanceof StreamAuthError) await this._stopForAuth();
        else retry = !this._stopping;
      }
    } finally {
      this._reconnecting = false;
      // Schedule after releasing the single-flight latch, else the retry
      // would be rejected by our own _reconnecting guard.
      if (retry) this._scheduleTransportReconnect("rebind failed");
    }
  }

  setupDecoders() {
    for (let eye = 0; eye < 2; eye++) {
      this.makeDecoder(eye);
    }
  }

  makeDecoder(eye) {
    const dec = new VideoDecoder({
      // Key output.timestamp (µs integer poseSeq) -> header; bounded map, so
      // concurrent decodes never overwrite each other's identity.
      // Callbacks from a decoder that has since been replaced are inert.
      output: (frame) => {
        if (this.decoders[eye] === dec) {
          this.onDecoded(eye, frame);
          return;
        }
        this.orphanOutputs++;
        try {
          frame.close();
        } catch {
          /* noop */
        }
      },
      error: (e) => {
        if (this.decoders[eye] === dec) this.onDecoderError(eye, e);
      },
    });
    this.decoders[eye] = dec;
    this.configured[eye] = false;
    this.configCodec[eye] = null;
    this.configHvcc[eye] = null;
  }

  _ensureDecoder(eye) {
    const dec = this.decoders[eye];
    if (dec && dec.state !== "closed") return;
    if (this._transportClosed || this._stopping) return; // torn down: a late key must not revive decoding
    try {
      this.makeDecoder(eye);
    } catch {
      this.decoders[eye] = null; // configure below fails and re-requests a key
    }
  }

  // Detach first so any callback fired by close() is already stale.
  _discardDecoder(eye) {
    const dec = this.decoders[eye];
    this.decoders[eye] = null;
    try {
      dec?.close();
    } catch {
      /* already closed */
    }
  }

  _setNeedKeyFrom(nowMs) {
    try {
      this.asm._setNeedKey(nowMs);
    } catch {
      this.asm.needKey = true;
    }
  }

  onDecoderError(eye, e) {
    this.decoderErrors++;
    // Drop flight map, mark unconfigured, demand key. Per WebCodecs the decoder
    // is already closed when its error callback fires and can never be reused:
    // discard it here; the next paired key creates and configures a new one.
    this.pendingDecode[eye].clear();
    this.configured[eye] = false;
    this.configCodec[eye] = null;
    this.configHvcc[eye] = null;
    try {
      this.asm._setNeedKey(performance.now());
    } catch {
      this.asm.needKey = true;
    }
    this._discardDecoder(eye);
    this.log(`decoder${eye} error ${e && e.message ? e.message : e}; needKey (flight cleared)`);
  }

  onDecoded(eye, frame) {
    const now = performance.now();
    const ts = frame && typeof frame.timestamp === "number" ? Math.round(frame.timestamp) : NaN;
    const map = this.pendingDecode[eye];
    const h = map.get(ts);
    if (!Number.isFinite(ts) || !h) {
      this.orphanOutputs++;
      try {
        frame.close();
      } catch {
        /* noop */
      }
      return; // never backlog unknown output
    }
    map.delete(ts);
    frame._poseSeq = h.poseSeq;
    frame._decodeMs = now;
    frame._epoch = h.epoch;
    frame._recvMs = h._recvMs;
    frame._sampleMs = h.sampleMs;
    frame._capC2W = h.c2w;
    frame._capProj = h.proj;
    frame._topDown = !!h.topDown;
    const dropped = this.asm.slots[eye].set(frame); // latest-frame-wins: closes superseded
    if (dropped) this.log(`eye${eye} superseded close poseSeq=${h.poseSeq}`);
    this.asm.decoded(h);
    this.decodedCount[eye]++;
    // LTR ack only after successful decode (post-DPB), mirroring the decode
    // worker: a frame that fails to decode must never be acked as usable.
    if (h.hasLtrToken) {
      try {
        const w = this.dgWriter;
        if (w) Promise.resolve(w.write(encodeLtrAck({ eye, token: h.ltrToken }))).catch(() => {});
      } catch {
        /* ignore */
      }
    }
    // Per-eye stall telemetry: latest decoder OUTPUT per eye (scalar stores only).
    this.eyeDecodedAtMs[eye] = now;
    this.eyeDecodedPoseSeq[eye] = h.poseSeq;
    this.eyeDecodedSampleMs[eye] = h.sampleMs || 0;
    const rowIndex = this.ring.n;
    if (
      this.ring.push([h.poseSeq, h.sampleMs, h._recvMs, now, 0, h.auLen, h.isKey ? 1 : 0, eye]) &&
      this.fastSubmitIndex
    ) {
      frame._ringIdx = rowIndex;
    }
    this.retainPair(now);
  }

  closePairQueue() {
    this.deliveryPhase.reset();
    this.standingQueue.reset();
    this.lastFreshAt = 0;
    while (this.pairQueue.length > 0) {
      const p = this.pairQueue.shift();
      // Handles both raw VideoFrame entries ({L,R}) and lightweight
      // pre-uploaded metadata entries ({preUploadedSlot,...} with no L/R).
      try {
        p?.L?.close();
      } catch {
        /* noop */
      }
      try {
        p?.R?.close();
      } catch {
        /* noop */
      }
    }
  }

  // Ratchet #40: worker-decoded pairs enter here directly (pairOverride);
  // the main-thread decode path keeps the legacy asm.pairReady(now) source.
  // Everything downstream (7-slot rtexRing pre-upload, pairQueue depth <= 6
  // pending on a 7-slot ring) is shared unchanged by both paths.
  retainPair(now, pairOverride = null) {
    const pair = pairOverride || this.asm.pairReady(now);
    if (!pair) return;
    this.pairedCount++;
    // First paired frame after a rebind/freeze proves ingress is alive again:
    // clear the watchdog latches (two int compares in the normal case).
    if (this._reconnectAttempt !== 0 || this._freezeStrikes !== 0) {
      this._reconnectAttempt = 0;
      this._freezeStrikes = 0;
    }
    if (this.lastPairMs) {
      this.laterEyeGaps.push(now - this.lastPairMs);
      if (this.laterEyeGaps.length > VEC_CAP) this.laterEyeGaps.shift();
    }
    this.lastPairMs = now;
    if (this.mode === "xr") {
      // Ratchet #6 (Grok r06): NEVER upload VideoFrames inside the XR RAF.
      // The ring holds 1 active slot plus up to 6 pending pre-uploads.
      // Pick a free slot that is neither activeTexSlot nor referenced by
      // a queued entry; when no such slot exists, evict the OLDEST
      // pending entry (closing any VideoFrames it still holds) and reuse
      // a freed non-active slot. The active slot is never overwritten.
      // Frames are closed immediately (zero VideoFrame backlog); only
      // lightweight metadata enters pairQueue, so drawTrackedPair only flips
      // the active slot (ZERO texSubImage2D inside the XR RAF).
      if (this.glReady && this.rtexRing) {
        const slotCount = this.rtexRing.length;
        if (this.pairQueue.length >= slotCount - 1 && this.pairQueue.length) {
          const evicted = this.pairQueue.shift();
          this.queueOverflowDrops++;
          try {
            evicted?.L?.close();
          } catch {
            /* noop */
          }
          try {
            evicted?.R?.close();
          } catch {
            /* noop */
          }
        }
        // At most six reservations plus the active slot. No Set or
        // per-frame array allocations on this path.
        let pinned = 1 << this.activeTexSlot;
        for (const e of this.pairQueue) {
          if (Number.isInteger(e.preUploadedSlot)) pinned |= 1 << e.preUploadedSlot;
        }
        let slot = 0;
        while (slot < slotCount && pinned & (1 << slot)) slot++;
        let uploaded = false;
        if (slot < slotCount) {
          try {
            this.uploadEyeTextureToSlot(0, pair.L, slot);
            this.uploadEyeTextureToSlot(1, pair.R, slot);
            uploaded = true;
          } catch {
            uploaded = false;
          }
        }
        try {
          pair.L.close();
        } catch {
          /* noop */
        }
        try {
          pair.R.close();
        } catch {
          /* noop */
        }
        if (uploaded) {
          const meta = {
            preUploadedSlot: slot,
            queuedAtMs: performance.now(), // successful pre-upload stamp (Window clock)
            poseSeq: pair.poseSeq,
            epoch: pair.epoch,
            sampleMs: pair.L?._sampleMs || 0,
            recvMs: pair.L?._recvMs || 0,
            decodeMs: Math.max(pair.L?._decodeMs || 0, pair.R?._decodeMs || 0),
            ringIdxL: pair.L?._ringIdx,
            ringIdxR: pair.R?._ringIdx,
            capC2W_L: pair.L?._capC2W ?? null,
            capProj_L: pair.L?._capProj ?? null,
            capC2W_R: pair.R?._capC2W ?? null,
            capProj_R: pair.R?._capProj ?? null,
            topDownL: !!pair.L?._topDown,
            topDownR: !!pair.R?._topDown,
          };
          this.deliveryPhase.observe(meta.queuedAtMs);
          this.pairQueue.push(meta);
        }
        // Upload failed: frames already closed above, pair dropped (never
        // queue raw VideoFrames while glReady, so the XR RAF stays upload-free).
        // Draw happens ONLY inside the XR RAF (drawTrackedPair), never here.
      } else {
        // Pre-GL-init fallback (before XR GL completes): no textures exist,
        // so close immediately to stay leak-free; drawTrackedPair shows the
        // loading state until pre-uploads begin. NEVER queues raw frames.
        try {
          pair.L.close();
        } catch {
          /* noop */
        }
        try {
          pair.R.close();
        } catch {
          /* noop */
        }
      }
      // Draw happens ONLY inside the XR RAF (drawTrackedPair), never here.
    } else {
      if (this.noxrWebGpuActive) this.present2DWebGpuUploadOnly(pair);
      if (this.noxrGlUpload) this.present2DGlUploadOnly(pair);
      this.present2D(pair, now);
      try {
        pair.L.close();
      } catch {
        /* noop */
      }
      try {
        pair.R.close();
      } catch {
        /* noop */
      }
      this.submittedPairs++;
      // Per-eye presented source IDs: submitted to the 2D app draw path here,
      // NOT a compositor/display vsync claim.
      this.eyePresentedPoseSeq[0] = pair.poseSeq;
      this.eyePresentedPoseSeq[1] = pair.poseSeq;
      this.eyePresentedSampleMs[0] = pair.L._sampleMs || 0;
      this.eyePresentedSampleMs[1] = pair.R._sampleMs || 0;
      // Mark first submit by exact identity: indexed fast path when carried,
      // scan fallback otherwise (same row snapshot as the XR path).
      this.ring.markSubmit(pair.poseSeq, 0, now, pair.L._ringIdx);
      this.ring.markSubmit(pair.poseSeq, 1, now, pair.R._ringIdx);
      this.submitRing.push(submitRow(pair, now, 1));
      this._pairTimes.push(now);
      // 120 s window within 16,384 pairs: time-evict + hard cap.
      while (this._pairTimes.length > 2 && now - this._pairTimes[0] > 120000) this._pairTimes.shift();
      if (this._pairTimes.length > SUBMIT_CAP) this._pairTimes.splice(0, this._pairTimes.length - SUBMIT_CAP);
      if (this._pairTimes.length >= 10) {
        const span = this._pairTimes[this._pairTimes.length - 1] - this._pairTimes[0];
        if (span > 0) this.noxrHz = (1000 * (this._pairTimes.length - 1)) / span;
      }
    }
    const ageL = ageMs(now, pair.L._sampleMs);
    this.metrics = { paired: this.pairedCount, ageMs: ageL };
  }

  async acceptStreams(gen) {
    while (this.running && gen === this.gen) {
      let next;
      try {
        next = await this.uniReader.read();
      } catch {
        return;
      }
      if (!next || next.done || !this.running || gen !== this.gen) return;
      const stream = next.value;
      const now = performance.now();
      if (this.lastReceiptMs && now - this.lastReceiptMs > 30) this.ingressStalls++;
      this.lastReceiptMs = now;
      if (this.inflight >= MAX_STREAMS) {
        this.log(`drop stream: concurrency cap ${MAX_STREAMS}`);
        try {
          await stream.cancel?.("concurrency-cap");
        } catch {
          /* noop */
        }
        try {
          stream.getReader?.().releaseLock?.();
        } catch {
          /* noop */
        }
        continue;
      }
      // Ratchet #40: in XR mode hand the Q72S uni-stream to the dedicated
      // decode worker (ownership moves with the transfer; the worker owns
      // ingest + VideoDecode + stereo assembly from here). Any Worker /
      // ReadableStream-transfer failure falls through to the main-thread
      // consumeEyeStream + VideoDecoder path below, unchanged.
      if (!this.pairStream && this.tryTransferStreamToDecodeWorker(stream, gen)) continue;
      this.inflight++;
      const handler = this.pairStream ? this.handlePairStream(stream) : this.handleStream(stream, gen);
      handler
        .catch((e) => {
          this.log(`stream reject: ${e.message}`);
          if (this.running && gen === this.gen) {
            try {
              this.asm._setNeedKey(performance.now());
            } catch {
              this.asm.needKey = true;
            }
          }
        })
        .finally(() => {
          this.inflight--;
        });
    }
  }

  async handlePairStream(stream) {
    // One uni stream carries exactly L then R complete records + one FIN.
    // Timestamp BOTH eyes at the same complete-stream FIN; verify same pair
    // identity BEFORE submitting either to the assembler; never admit a
    // partial single eye (read failure throws first).
    const { hL, hvccL, auL, hR, hvccR, auR } = await readPairStream(stream);
    const now = performance.now(); // same-stream FIN, browser clock
    if (
      hL.poseSeq !== hR.poseSeq ||
      hL.epoch !== hR.epoch ||
      hL.width !== hR.width ||
      hL.height !== hR.height
    ) {
      this.dropLog(`drop pair-stream poseSeq=${hL.poseSeq}/${hR.poseSeq}: pair identity mismatch`);
      return;
    }
    hL._recvMs = now;
    hR._recvMs = now;
    hL._au = auL;
    hR._au = auR;
    this.lastAuBytes[0] = auL?.byteLength || 0;
    this.lastAuBytes[1] = auR?.byteLength || 0;
    this.hudAuBytes += this.lastAuBytes[0] + this.lastAuBytes[1];
    if (hL.isKey && hvccL) {
      const km = this.keyHvcc[0];
      if (km.size >= PENDING_CAP) km.delete(km.keys().next().value);
      km.set(hL.poseSeq, hvccL);
    }
    if (hR.isKey && hvccR) {
      const km = this.keyHvcc[1];
      if (km.size >= PENDING_CAP) km.delete(km.keys().next().value);
      km.set(hR.poseSeq, hvccR);
    }
    if (hL.isLtrRefresh && this.configured[0]) {
      this.asm.needKey = false;
      this.asm.needKeySince = 0;
    }
    if (hR.isLtrRefresh && this.configured[1]) {
      this.asm.needKey = false;
      this.asm.needKeySince = 0;
    }
    const aL = this.asm.admit(hL, now);
    if (!aL.admit) {
      this.dropLog(`drop poseSeq=${hL.poseSeq} eye=0: ${aL.reason}`);
      return;
    }
    const aR = this.asm.admit(hR, now);
    if (!aR.admit) {
      this.dropLog(`drop poseSeq=${hR.poseSeq} eye=1: ${aR.reason}`);
      return;
    }
    for (let eye = 0; eye < 2; eye++) {
      let nxt;
      while ((nxt = this.asm.nextReady(eye))) {
        if (!this.submitEncoded(nxt, now)) break;
      }
    }
  }

  onWireFrame(h, hvcc, au) {
    const now = performance.now();
    if (this.lastReceiptMs && now - this.lastReceiptMs > 30) this.ingressStalls++;
    this.lastReceiptMs = now;
    h._recvMs = now; // complete AU on browser clock
    h._au = au;
    this.lastAuBytes[h.eye] = au?.byteLength || 0;
    this.hudAuBytes += this.lastAuBytes[h.eye];
    // Cache key hvcC by identity for paired-config (both eyes before submit).
    if (h.isKey && hvcc) {
      const km = this.keyHvcc[h.eye];
      if (km.size >= PENDING_CAP) km.delete(km.keys().next().value);
      km.set(h.poseSeq, hvcc);
    }
    if (h.isLtrRefresh && this.configured[h.eye]) {
      this.asm.needKey = false;
      this.asm.needKeySince = 0;
    }
    const adm = this.asm.admit(h, now);
    if (!adm.admit) {
      if (adm.reason !== "stale-epoch") this.dropLog(`drop poseSeq=${h.poseSeq} eye=${h.eye}: ${adm.reason}`);
      return;
    }
    // Drain in actual dependency order: submit parent before child even if
    // the child stream completed first (buffered in assembler.encodeBuf).
    for (let eye = 0; eye < 2; eye++) {
      let nxt;
      while ((nxt = this.asm.nextReady(eye))) {
        if (!this.submitEncoded(nxt, now)) break;
      }
    }
  }

  async handleStream(stream, gen) {
    await consumeEyeStream(stream, (h, hvcc, au) => this.onWireFrame(h, hvcc, au), {
      isRunning: () => this.running && gen === this.gen,
    });
  }

  // ---- Ratchet #40: dedicated decode worker lifecycle ----
  // XR-only lazy worker (q72-decode-worker.mjs): owns consumeEyeStream +
  // per-eye VideoDecoders + StereoAssembler; this thread keeps transport,
  // XR rendering (7-slot rtexRing / bounded pairQueue), pose/RTT/feedback
  // loops, and a stats mirror so every counter stays exact. Any failure
  // latches _workerFailed for the session and the main-thread path above
  // (handleStream/onWireFrame/submitEncoded/onDecoded) takes over cleanly.
  ensureDecodeWorker(gen) {
    if (this.decodeWorker) return true;
    if (this._workerFailed) return false;
    if (!(this.mode === "xr" && typeof Worker === "function" && typeof window !== "undefined")) return false;
    let w;
    try {
      w = new Worker(new URL("./q72-decode-worker.mjs", import.meta.url), { type: "module" });
    } catch (e) {
      this._latchDecodeWorkerFailed(`create failed: ${(e && e.message) || e}`);
      return false;
    }
    const genAtCreate = gen;
    w.onmessage = (ev) => {
      try {
        this.onDecodeWorkerMessage((ev && ev.data) || {}, genAtCreate);
      } catch (e) {
        this.log(`decode worker message error: ${(e && e.message) || e}`);
      }
    };
    w.onerror = (ev) => {
      if (genAtCreate === this.gen)
        this._latchDecodeWorkerFailed(`error: ${(ev && ev.message) || "worker error"}`);
    };
    w.onmessageerror = () => {
      if (genAtCreate === this.gen)
        this._latchDecodeWorkerFailed("messageerror (ReadableStream transfer unsupported)");
    };
    this.decodeWorker = w;
    this._workerGen = genAtCreate;
    this._workerStallBase = this.ingressStalls;
    try {
      // Clock-origin sync: the worker stamps receipt/decode/needKey times with
      // winNow() = performance.now() + (workerTimeOrigin - mainTimeOrigin), so
      // every timestamp stays on this exact Window clock.
      w.postMessage({
        type: "init",
        mainTimeOrigin: performance.timeOrigin,
        holdMs: this.asm.holdMs,
        encodeHoldMs: this.asm.encodeHoldMs,
      });
    } catch (e) {
      this._latchDecodeWorkerFailed(`init failed: ${(e && e.message) || e}`);
      return false;
    }
    return true;
  }

  tryTransferStreamToDecodeWorker(stream, gen) {
    if (!(this.mode === "xr" && typeof Worker === "function" && typeof window !== "undefined")) return false;
    if (this.pairStream) return false;
    if (!this.ensureDecodeWorker(gen)) return false;
    try {
      this.decodeWorker.postMessage({ type: "stream", readable: stream, epoch: gen }, [stream]);
      return true;
    } catch (e) {
      this._latchDecodeWorkerFailed(`stream transfer failed: ${(e && e.message) || e}`);
      return false; // caller falls back to main-thread handleStream for this stream
    }
  }

  _latchDecodeWorkerFailed(reason) {
    if (!this._workerFailed) this.log(`decode worker unavailable (${reason}); main-thread decode fallback`);
    this._workerFailed = true;
    try {
      this.decodeWorker?.terminate();
    } catch {
      /* noop */
    }
    this.decodeWorker = null;
    this._workerGen = -1;
    this._workerRingIdx.clear();
    // Main-thread decoders sat idle while the worker owned decode: force a
    // fresh paired-key configuration on the fallback path.
    this.configured = [false, false];
    this.configCodec = [null, null];
    this.configHvcc = [null, null];
    for (const d of this.decoders) {
      try {
        d?.reset?.();
      } catch {
        /* noop */
      }
    }
  }

  forwardWorkerNeedKey() {
    if (!this.decodeWorker || this._workerFailed) return;
    try {
      this.decodeWorker.postMessage({ type: "need-key", nowMs: performance.now() });
    } catch (e) {
      this._latchDecodeWorkerFailed(`need-key forward failed: ${(e && e.message) || e}`);
    }
  }

  _setWorkerRingIdx(poseSeq, eye, idx) {
    this._workerRingIdx.set(`${poseSeq}:${eye}`, idx);
    while (this._workerRingIdx.size > 4096) {
      this._workerRingIdx.delete(this._workerRingIdx.keys().next().value);
    }
  }

  // Apply one worker statsDelta snapshot. Counter fields are absolute worker
  // values (idempotent); auBytesDelta accumulates onto the HUD counter the
  // main thread consumes; ingressStalls folds in the main-thread offset taken
  // at worker creation so stream-arrival stalls counted here are preserved.
  applyWorkerStats(sd) {
    if (!sd || typeof sd !== "object") return;
    if (Number.isInteger(sd.ingressStalls)) {
      this.ingressStalls = sd.ingressStalls + (this._workerStallBase | 0);
    }
    if (Number.isFinite(sd.lastReceiptMs) && sd.lastReceiptMs > 0) this.lastReceiptMs = sd.lastReceiptMs;
    if (Array.isArray(sd.decodedCount)) {
      this.decodedCount[0] = sd.decodedCount[0] || 0;
      this.decodedCount[1] = sd.decodedCount[1] || 0;
    }
    if (Number.isFinite(sd.orphanOutputs)) this.orphanOutputs = sd.orphanOutputs;
    if (Number.isFinite(sd.reconfigs)) this.reconfigs = sd.reconfigs;
    if (Array.isArray(sd.lastAuBytes)) {
      this.lastAuBytes[0] = sd.lastAuBytes[0] || 0;
      this.lastAuBytes[1] = sd.lastAuBytes[1] || 0;
    }
    if (Number.isFinite(sd.auBytesDelta) && sd.auBytesDelta > 0) this.hudAuBytes += sd.auBytesDelta;
    if (Array.isArray(sd.configured)) {
      this.configured[0] = !!sd.configured[0];
      this.configured[1] = !!sd.configured[1];
    }
    if (sd.asm && typeof sd.asm === "object") {
      this.asm.needKey = !!sd.asm.needKey;
      this.asm.needKeySince = sd.asm.needKeySince || 0;
      this.asm.droppedDep = sd.asm.droppedDep || 0;
      this.asm.expiredDrops = sd.asm.expiredDrops || 0;
      this.asm.mismatchRefused = sd.asm.mismatchRefused || 0;
      if (Array.isArray(sd.asm.superseded)) {
        this.asm.slots[0].superseded = sd.asm.superseded[0] || 0;
        this.asm.slots[1].superseded = sd.asm.superseded[1] || 0;
      }
      // asm.paired is mirrored implicitly via pairedCount (retainPair increments),
      // never overwritten here, so a pair can never double-count.
    }
  }

  onDecodeWorkerMessage(data, gen) {
    if (gen !== this.gen) {
      // Stale worker from a prior generation: close any frames, touch nothing.
      try {
        data?.L?.close();
      } catch {
        /* noop */
      }
      try {
        data?.R?.close();
      } catch {
        /* noop */
      }
      return;
    }
    if (!data || typeof data.type !== "string") return;
    switch (data.type) {
      case "pair":
        this.handleWorkerPair(data);
        return;
      case "ready":
        this.applyWorkerStats(data.statsDelta);
        this.log("decode worker ready (clock-synced)");
        return;
      case "ltrAck": {
        this.applyWorkerStats(data.statsDelta);
        try {
          const w = this.dgWriter;
          if (w && (data.eye === 0 || data.eye === 1)) {
            const pkt = encodeLtrAck({ eye: data.eye, token: data.token });
            Promise.resolve(w.write(pkt)).catch(() => {});
          }
        } catch {
          /* ignore */
        }
        return;
      }
      case "decoded": {
        this.applyWorkerStats(data.statsDelta);
        const row = data.frameRing;
        if (
          Array.isArray(row) &&
          row.length >= 8 &&
          Number.isInteger(data.poseSeq) &&
          (data.eye === 0 || data.eye === 1)
        ) {
          const idx = this.ring.n;
          if (this.ring.push(row)) this._setWorkerRingIdx(data.poseSeq, data.eye, idx);
          // Worker decode output per eye: mirror the stall telemetry the
          // main-thread onDecoded path maintains. row[3] is the worker's
          // Window-clock decode stamp; row[1] the source sampleMs.
          this.eyeDecodedAtMs[data.eye] = Number.isFinite(row[3]) && row[3] > 0 ? row[3] : performance.now();
          this.eyeDecodedPoseSeq[data.eye] = data.poseSeq;
          this.eyeDecodedSampleMs[data.eye] = row[1] || 0;
        }
        return;
      }
      case "decoder-error":
        this.decoderErrors++;
        this.applyWorkerStats(data.statsDelta);
        this.log(data.message || "decoder error");
        return;
      case "reconfigured":
        this.applyWorkerStats(data.statsDelta); // silent, exactly like submitEncoded
        return;
      case "drop":
        this.applyWorkerStats(data.statsDelta);
        if (data.message) this.dropLog(data.message);
        return;
      case "stream-error":
        this.applyWorkerStats(data.statsDelta);
        this.log(`stream reject: ${data.message || "worker stream error"}`);
        // Mirror the acceptStreams rejection path (worker stats already carry
        // needKey; this keeps the flag up even if a snapshot raced a reset).
        if (this.running && gen === this.gen) {
          try {
            this.asm._setNeedKey(performance.now());
          } catch {
            this.asm.needKey = true;
          }
        }
        return;
      default:
        // stall / needkey / orphan / telemetry / stream-end / reset-ok / worker-error:
        // every counter lives in statsDelta, applied idempotently above.
        this.applyWorkerStats(data.statsDelta);
        return;
    }
  }

  handleWorkerPair(data) {
    const { L, R, meta, frameRings } = data;
    this.applyWorkerStats(data.statsDelta);
    if (!L || !R || !meta) {
      try {
        L?.close();
      } catch {
        /* noop */
      }
      try {
        R?.close();
      } catch {
        /* noop */
      }
      return;
    }
    if (!this.running) {
      try {
        L.close();
      } catch {
        /* noop */
      }
      try {
        R.close();
      } catch {
        /* noop */
      }
      return;
    }
    // Ring identity: decoded events normally pre-push both rows (FIFO port);
    // otherwise push the pair's frameRings now. Indexes feed markSubmit.
    let ringIdxL = this._workerRingIdx.get(`${meta.poseSeq}:0`);
    let ringIdxR = this._workerRingIdx.get(`${meta.poseSeq}:1`);
    if (ringIdxL === undefined && Array.isArray(frameRings?.L)) {
      const idx = this.ring.n;
      if (this.ring.push(frameRings.L)) ringIdxL = idx;
    }
    if (ringIdxR === undefined && Array.isArray(frameRings?.R)) {
      const idx = this.ring.n;
      if (this.ring.push(frameRings.R)) ringIdxR = idx;
    }
    this._workerRingIdx.delete(`${meta.poseSeq}:0`);
    this._workerRingIdx.delete(`${meta.poseSeq}:1`);
    // Backfill stall telemetry when a 'decoded' event never arrived for an
    // eye (ring-full drop): meta carries both eyes' Window-clock decode
    // stamps. Never clobbers a newer eye record with an older pair: only a
    // strictly newer source pair ID backfills (stale/duplicate pairs keep
    // the newer decode age and IDs intact).
    if (
      Number.isInteger(meta.poseSeq) &&
      Number.isFinite(meta.decodeMsL) &&
      meta.decodeMsL > 0 &&
      (this.eyeDecodedPoseSeq[0] === 0 || this.eyeDecodedPoseSeq[0] < meta.poseSeq)
    ) {
      this.eyeDecodedAtMs[0] = meta.decodeMsL;
      this.eyeDecodedPoseSeq[0] = meta.poseSeq;
      this.eyeDecodedSampleMs[0] = meta.sampleMs || 0;
    }
    if (
      Number.isInteger(meta.poseSeq) &&
      Number.isFinite(meta.decodeMsR) &&
      meta.decodeMsR > 0 &&
      (this.eyeDecodedPoseSeq[1] === 0 || this.eyeDecodedPoseSeq[1] < meta.poseSeq)
    ) {
      this.eyeDecodedAtMs[1] = meta.decodeMsR;
      this.eyeDecodedPoseSeq[1] = meta.poseSeq;
      this.eyeDecodedSampleMs[1] = meta.sampleMs || 0;
    }
    // Frame expandos do not reliably survive transfer: rebuild every field
    // retainPair/drawTrackedPair reads from meta (all Window-clock stamps).
    try {
      L._poseSeq = meta.poseSeq;
      L._epoch = meta.epoch;
      L._recvMs = meta.recvMs || 0;
      L._decodeMs = meta.decodeMsL || 0;
      L._sampleMs = meta.sampleMs || 0;
      L._capC2W = meta.capC2W_L ?? null;
      L._capProj = meta.capProj_L ?? null;
      L._topDown = !!meta.topDownL;
      if (Number.isInteger(ringIdxL)) L._ringIdx = ringIdxL;
    } catch {
      /* noop */
    }
    try {
      R._poseSeq = meta.poseSeq;
      R._epoch = meta.epoch;
      R._recvMs = meta.recvMs || 0;
      R._decodeMs = meta.decodeMsR || 0;
      R._sampleMs = meta.sampleMs || 0;
      R._capC2W = meta.capC2W_R ?? null;
      R._capProj = meta.capProj_R ?? null;
      R._topDown = !!meta.topDownR;
      if (Number.isInteger(ringIdxR)) R._ringIdx = ringIdxR;
    } catch {
      /* noop */
    }
    this.retainPair(performance.now(), { L, R, poseSeq: meta.poseSeq, epoch: meta.epoch });
  }

  submitEncoded(h, recvMs) {
    const now = recvMs;
    if (h.isKey) {
      // Paired-IDR config: require the stored hvcC, same epoch already paired
      // in the assembler. Configure ONLY by the real key.
      const hvcc = this.keyHvcc[h.eye].get(h.poseSeq);
      if (!hvcc) {
        this.dropLog(`drop key eye=${h.eye}: missing hvcC`);
        return true;
      }
      let codec;
      try {
        codec = deriveHevcCodec(hvcc);
      } catch (e) {
        this.dropLog(`drop key: bad hvcC (${e.message})`);
        return true;
      }
      this._ensureDecoder(h.eye);
      try {
        if (
          !this.configured[h.eye] ||
          this.configCodec[h.eye] !== codec ||
          !hvccBytesEqual(this.configHvcc[h.eye], hvcc)
        ) {
          this.decoders[h.eye].configure({
            codec,
            description: hvcc,
            optimizeForLatency: true,
            latencyMode: "realtime",
            hardwareAcceleration: "prefer-hardware",
          });
          this.configured[h.eye] = true;
          this.configCodec[h.eye] = codec;
          this.configHvcc[h.eye] = hvcc.slice();
          this.reconfigs++;
        }
      } catch (e) {
        // The assembler cleared needKey when it paired this key: demand another
        // one. The replacement decoder is made lazily by that key, so repeated
        // failures cost at most one decoder per IDR.
        this.pendingDecode[h.eye].clear();
        this._discardDecoder(h.eye);
        this._setNeedKeyFrom(now);
        this.dropLog(`drop key eye=${h.eye}: configure failed (${(e && e.message) || e})`);
        this.configured[h.eye] = false;
        this.configCodec[h.eye] = null;
        this.configHvcc[h.eye] = null;
        return true;
      }
      this.keyHvcc[h.eye].delete(h.poseSeq);
    }
    if (!this.configured[h.eye]) {
      // Await a paired key, and make sure one is actually being requested.
      this._setNeedKeyFrom(now);
      return true;
    }
    const dec = this.decoders[h.eye];
    if (dec && typeof dec.decodeQueueSize === "number" && dec.decodeQueueSize >= PENDING_CAP) {
      try {
        this.asm._setNeedKey(now);
      } catch {
        this.asm.needKey = true;
      }
      this.dropLog(`decoder${h.eye} queue backpressure (${dec.decodeQueueSize}); requesting IDR`);
      return false;
    }
    const chunkType = h.isKey ? "key" : "delta";
    const ts = h.poseSeq;
    const map = this.pendingDecode[h.eye];
    if (map.size >= PENDING_CAP) map.delete(map.keys().next().value);
    map.set(ts, h);
    try {
      dec.decode(new EncodedVideoChunk({ type: chunkType, timestamp: ts, duration: 11111, data: h._au }));
    } catch (e) {
      map.delete(ts);
      // This eye's reference chain is broken: accept nothing but a paired key,
      // so an LTR refresh cannot cancel the request.
      this.configured[h.eye] = false;
      this._setNeedKeyFrom(now);
      this.dropLog(`decode submit failed eye=${h.eye}: ${e.message}`);
    }
    return true;
  }

  currentFlags() {
    let f = this.mode === "noxr" ? 2 : 0; // bit1 bench/fixture
    // Bounded IDR request: short 220 ms burst on entry, then re-pulse briefly
    // every 800 ms (> server 600 ms cooldown) if still stranded in needKey so
    // back-to-back losses never stall for 2.5s while still preventing epoch churn.
    if (this.asm.needKey) {
      const elapsed = performance.now() - (this.asm.needKeySince || performance.now());
      if (elapsed < IDR_HOLD_MS || elapsed % 800 < 220) f |= 1;
    }
    return f;
  }

  // Latest-only fire-and-forget datagram send: never await per packet.
  // Returns true when the write was submitted, false on local admission skip.
  // Optional onRejected fires async on write rejection; caller owns gen-guard.
  sendLatest(dg, onRejected) {
    try {
      if (!this.dgWriter) {
        const w = this.transport.datagrams.writable.getWriter();
        w.write(dg)
          .catch((e) => {
            try {
              onRejected?.(e);
            } catch {
              /* noop */
            }
          })
          .finally(() => {
            try {
              w.releaseLock();
            } catch {
              /* noop */
            }
          });
        return true;
      }
      if (this.dgWriter.desiredSize != null && this.dgWriter.desiredSize <= 0) return false; // drop stale, keep latest
      this.dgWriter.write(dg).catch((e) => {
        try {
          onRejected?.(e);
        } catch {
          /* noop */
        }
      });
      return true;
    } catch {
      return false; /* never gates media path */
    }
  }

  // Poses go stale, but dropping consecutive 10 ms mic packets loses
  // syllables. Submit in capture order, bounding the pending audio at 100 ms.
  sendMic(dg) {
    if (!(dg instanceof Uint8Array) || !dg.length) return false;
    if (this._micInflight >= MIC_INFLIGHT_CAP) {
      this.micDropped++;
      return false;
    }
    const epoch = this._micEpoch;
    const cached = this.dgWriter;
    let writer;
    const release = () => {
      if (!cached) {
        try {
          writer?.releaseLock();
        } catch {
          /* transport already closed */
        }
      }
    };
    try {
      writer = cached ?? this.transport.datagrams.writable.getWriter();
      const pending = writer.write(dg);
      // A queued write belongs to the stream. Release a temporary lock now
      // so the next mic packet or pose can submit while this write drains.
      release();
      this.micSent++;
      this._micInflight++;
      const settle = (failed) => {
        if (epoch === this._micEpoch) {
          this._micInflight--;
          if (failed) this.micRejected++;
        }
      };
      Promise.resolve(pending).then(
        () => settle(false),
        () => settle(true),
      );
      return true;
    } catch {
      release();
      this.micDropped++;
      return false;
    }
  }

  // Generation-safe mic reset: drop pending count, invalidate stale write
  // settles. Cumulative micSent/micDropped are preserved (like rttSent).
  _resetMicInflight() {
    this._micEpoch++;
    this._micInflight = 0;
  }

  sampleAndSendPose(sampleMs, mats, inputDg = null) {
    if (!this.running) return;
    this.seq = (this.seq % 0xffffffff) + 1;
    try {
      const dg = encodePose({ seq: this.seq, sampleMs, flags: this.currentFlags(), mats });
      if (inputDg) {
        this.sendLatest(encodeCombinedDatagram(dg, inputDg, this.combinedBuf));
      } else {
        this.sendLatest(dg);
      }
    } catch {
      /* noop */
    }
  }

  async poseLoop(gen) {
    let last = performance.now();
    while (this.running && gen === this.gen) {
      const now = performance.now();
      const wait = Math.max(0, 1000 / POSE_HZ - (now - last));
      await new Promise((r) => setTimeout(r, wait));
      if (!this.running || gen !== this.gen) return;
      last = performance.now();
      let mats = this.poseMats;
      if (!mats) {
        // Synthesize a valid standing 6-DoF stereo rig (y=1.6m, 64mm IPD, gentle yaw sweep)
        // so desktop / noxr preview renders real 3D stereo motion rather than a degenerate zero matrix.
        mats = this.poseBuf;
        mats.fill(0);
        const yaw = Math.sin(last * 0.00055) * 0.28;
        const cy = Math.cos(yaw),
          sy = Math.sin(yaw);
        const f = 1.0,
          zn = 0.05,
          zf = 100.0;
        const a = -(zf + zn) / (zf - zn),
          b = -(2.0 * zf * zn) / (zf - zn);
        for (let eye = 0; eye < 2; eye++) {
          const ipd = eye === 0 ? -0.032 : 0.032;
          const c = eye * 32;
          mats[c + 0] = cy;
          mats[c + 2] = -sy;
          mats[c + 5] = 1.0;
          mats[c + 8] = sy;
          mats[c + 10] = cy;
          mats[c + 12] = cy * ipd;
          mats[c + 13] = 1.6;
          mats[c + 14] = -sy * ipd;
          mats[c + 15] = 1.0;
          const p = eye * 32 + 16;
          mats[p + 0] = f;
          mats[p + 5] = f;
          mats[p + 10] = a;
          mats[p + 11] = -1.0;
          mats[p + 14] = b;
        }
      }
      this.sampleAndSendPose(last, mats);
    }
  }

  async rttLoop(gen) {
    while (this.running && gen === this.gen) {
      await new Promise((r) => setTimeout(r, RTS_MS));
      if (!this.running || gen !== this.gen) return;
      try {
        this.rttAttempted++;
        const nonce = this.pingSeq++ >>> 0;
        const genAtSend = gen;
        const writer = this.dgWriter;
        if (this.rttReady && writer && writer.desiredSize <= 0 && writer.ready != null) {
          // Only the low-rate probe waits. The pose writer still drops stale
          // datagrams without awaiting capacity.
          const started = performance.now();
          let timeout;
          const status = await Promise.race([
            writer.ready.then(
              () => "ready",
              () => "rejected",
            ),
            new Promise((resolve) => {
              timeout = setTimeout(() => resolve("timeout"), RTT_READY_WAIT_MS);
            }),
          ]).finally(() => clearTimeout(timeout));
          if (!this.running || genAtSend !== this.gen) return;
          this.rttReadyWaitMaxMs = Math.max(this.rttReadyWaitMaxMs, performance.now() - started);
          if (status !== "ready") {
            this.rttSkipped++;
            if (status === "timeout") this.rttReadyTimedOut++;
            continue;
          }
          this.rttReadyWaited++;
        }
        // Timestamp just before submission: no await between nowMs and write.
        const nowMs = performance.now();
        let dg;
        try {
          dg = encodeRtt({ nonce, nowMs });
        } catch {
          this.rttSkipped++; // encode failure: never submitted, never pending
          continue;
        }
        const admitted = this.sendLatest(dg, () => {
          // Async rejection owns only its own slot in its own generation.
          if (this.gen !== genAtSend) return;
          const rec = this.pingAt.get(nonce);
          if (rec && rec.sentNowMs === nowMs && rec.gen === genAtSend) {
            this.pingAt.delete(nonce);
            this.rttRejected++;
          }
        });
        if (!admitted) {
          this.rttSkipped++; // local backpressure / no transport: never pending
          continue;
        }
        // Admitted only: own exactly one bounded pending slot.
        if (this.pingAt.size >= PING_CAP) {
          const oldest = this.pingAt.keys().next().value;
          this.pingAt.delete(oldest);
          this.rttEvicted++;
        }
        this.pingAt.set(nonce, { sendMs: nowMs, sentNowMs: nowMs, gen: genAtSend });
        this.rttSent++;
      } catch {
        /* low-rate check never gates poses */
      }
    }
  }

  async feedbackLoop(gen) {
    while (this.running && gen === this.gen) {
      await new Promise((r) => setTimeout(r, 100));
      if (!this.running || gen !== this.gen) return;
      try {
        // 10 Hz ingress-freeze watchdog (never in the 90 Hz XR RAF path).
        this._runFreezeWatchdog();
        this.feedbackSeq = (this.feedbackSeq % 0xffffffff) + 1;
        // Trailing RTT median of last 5 probes so one stale Wi-Fi beacon spike
        // cannot hold AIMD pinned down for 10+ seconds.
        let rttMs = 10;
        if (this.rtts.length > 0) {
          const tail = this.rtts.slice(-5).sort((a, b) => a - b);
          rttMs = tail[Math.floor(tail.length / 2)];
        }
        const gapMs = this.laterEyeGaps.length > 0 ? this.laterEyeGaps[this.laterEyeGaps.length - 1] : 12;
        // Loss flags are derived from monotonic counters and latched into
        // _fbPendingLossFlags until a packet actually goes out: if
        // sendLatest drops this packet under backpressure, the baselines
        // below stay put (and the latch keeps even the gap flag, whose
        // gapMs sample may shrink before the retry), so every flag rides
        // the next sent packet exactly once. Draw/render errors are
        // telemetry only and never set LOSS_DECODER_ERROR.
        let lossFlags = this._fbPendingLossFlags || 0;
        if (this.decoderErrors > this._fbPrevDecoderErr) lossFlags |= LOSS_DECODER_ERROR;
        if (gapMs > 50 && this.ingressStalls > this._fbPrevStalls) lossFlags |= LOSS_GAP50;
        if (this.outOfRange > this._fbPrevOutOfRange) lossFlags |= LOSS_BORDER_CLAMP;
        this._fbPendingLossFlags = lossFlags;

        const nowFb = performance.now();
        const ageDrawMs =
          this.cachedPair && this.cachedPair.sampleMs > 0
            ? Math.max(0, Math.min(250, nowFb - this.cachedPair.sampleMs))
            : rttMs;
        const clampU16 = (v) => Math.max(0, Math.min(65535, Math.round(v)));
        const clampI16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v)));
        const pkt = encodeFeedback({
          seq: this.feedbackSeq,
          captureEpochPresented: this.cachedPair?.epoch || 1,
          rttMsX10: clampU16(rttMs * 10),
          ageAtDrawMsX10: clampU16(ageDrawMs * 10),
          decodeLagMsX10: clampU16(Math.min(gapMs, 30) * 10),
          poseToSubmitMsX10: clampU16((rttMs + 16) * 10),
          yawRateDpsX10: clampI16(this.xrYawRateDps * 10),
          pitchRateDpsX10: clampI16(this.xrPitchRateDps * 10),
          auBytesL: (this.lastAuBytes[0] || 0) >>> 0,
          auBytesR: (this.lastAuBytes[1] || 0) >>> 0,
          ltrAckToken: 0,
          lossFlags,
          eyesPresented: this.pairedCount > 0 ? 3 : 0,
          stillArtifactVote: 0,
          version: FEEDBACK_VERSION,
        });
        const fov = (typeof window !== "undefined" && window.__q72Fov) || { cx: 0.5, cy: 0.5, kx: 0 };
        encodeGazeTrailer(pkt, {
          gazeU: fov.cx ?? 0.5,
          gazeV: fov.cy ?? 0.5,
          gazeConfidence: 1.0,
          foveationK: fov.kx ?? 0,
          tier: (fov.kx ?? 0) > 0.01 ? FOV_TIER_ADAPTIVE_FIXED : FOV_TIER_OFF,
          flags: 0,
        });
        if (this.sendLatest(pkt)) {
          this.feedbackSent++;
          this._fbPrevDecoderErr = this.decoderErrors;
          this._fbPrevStalls = this.ingressStalls;
          this._fbPrevOutOfRange = this.outOfRange;
          this._fbPendingLossFlags = 0;
        }
      } catch {
        /* never gates media path */
      }
    }
  }

  // 2-strike ingress freeze policy. Strike 1 asks for an IDR (transport may
  // still be alive: recover without resetting CaptureLaw/epoch); strike 2
  // rebuilds only the transport. Stays silent while hidden/sleeping.
  _runFreezeWatchdog() {
    if (this._stopping || this._starting || this._replacedFatal) return;
    const nowMs = performance.now();
    const hidden = typeof document !== "undefined" && document.hidden === true;
    const xrVisible = !this.xrSession || this.xrSession.visibilityState !== "hidden";
    const verdict = evalFreezeWatchdog({
      running: this.running,
      pairedCount: this.pairedCount,
      nowMs,
      lastReceiptMs: this.lastReceiptMs,
      hidden,
      xrVisible,
      strikes: this._freezeStrikes,
      thresholdMs: FREEZE_THRESHOLD_MS,
    });
    if (verdict === "probe_idr") {
      this._freezeStrikes++;
      this.lastReceiptMs = nowMs; // a second strike needs another full 2.5 s window
      this._probeRtt();
      try {
        this.asm._setNeedKey(nowMs);
      } catch {
        this.asm.needKey = true;
      }
      this.forwardWorkerNeedKey();
      this.log("ingress freeze 2.5s: IDR probe (strike 1)");
    } else if (verdict === "reconnect") {
      // Restamp so a slow backoff does not re-log/re-probe every 100 ms tick;
      // _scheduleTransportReconnect dedupes the pending attempt itself.
      this.lastReceiptMs = nowMs;
      this._scheduleTransportReconnect("ingress freeze");
    }
  }

  // Immediate low-rate RTT probe (same bounded pending-slot rules as rttLoop).
  _probeRtt() {
    try {
      const nonce = this.pingSeq++ >>> 0;
      const nowMs = performance.now();
      const dg = encodeRtt({ nonce, nowMs });
      if (!this.sendLatest(dg)) return;
      if (this.pingAt.size >= PING_CAP) {
        const oldest = this.pingAt.keys().next().value;
        this.pingAt.delete(oldest);
        this.rttEvicted++;
      }
      this.pingAt.set(nonce, { sendMs: nowMs, sentNowMs: nowMs, gen: this.gen });
      this.rttSent++;
    } catch {
      /* probe is best-effort, never gates media */
    }
  }

  async recvDatagrams(gen) {
    while (this.running && gen === this.gen) {
      let res;
      try {
        res = await this.dgReader.read();
      } catch {
        return;
      }
      if (!this.running || gen !== this.gen) return; // stale reader: never touch new run
      if (!res || res.done) return;
      const value = res.value;
      if (isQ72A(value)) {
        this.audio.onDownlinkDatagram(value);
        continue;
      }
      if (isQ72H(value)) {
        try {
          this.playHaptic(decodeQ72H(value));
        } catch {
          /* noop */
        }
        continue;
      }
      try {
        const r = decodeRtt(value);
        const rec = this.pingAt.get(r.nonce);
        // RTT requires exact nonce AND exact echoed time (verbatim echo).
        // Own-slot check: only the generation that sent it may consume it.
        if (rec !== undefined && rec.gen === gen && rttEchoValid(rec, r)) {
          this.pingAt.delete(r.nonce);
          this.rttEchoes++;
          this.rtts.push(performance.now() - rec.sendMs); // same-clock RTT
          if (this.rtts.length > VEC_CAP) this.rtts.shift();
        }
      } catch {
        /* pose path sends Q72P uplink only; ignore non-RTT */
      }
    }
  }

  playHaptic(h) {
    if (!this.xrSession || !h || h.hand > 1) return;
    if (h.seq > 0 && h.seq <= this.lastHapticSeq[h.hand]) return;
    if (h.seq > 0) this.lastHapticSeq[h.hand] = h.seq;
    const want = h.hand === 0 ? "left" : "right";
    const strength = Math.max(0, Math.min(1, h.intensity / 255));
    const dur = Math.max(1, Math.min(4000, h.durationMs || 25));
    for (const src of this.xrSession.inputSources || []) {
      if (src.handedness !== want || !src.gamepad) continue;
      // XRHand sources expose a gamepad too, but no rumble hardware: never let a
      // hand source shadow the real controller (or attempt a bogus pulse).
      if (src.hand) continue;
      const gp = src.gamepad;
      const actuators = gp.hapticActuators;
      if (!actuators || actuators.length === 0) continue;
      try {
        const actuator = actuators.find((a) => a && typeof a.pulse === "function");
        if (actuator) {
          actuator.pulse(strength, dur).catch(() => {});
          this.hapticsPlayed++;
          return;
        }
        if (gp.vibrationActuator && typeof gp.vibrationActuator.playEffect === "function") {
          gp.vibrationActuator
            .playEffect("dual-rumble", {
              duration: dur,
              strongMagnitude: h.flags & 2 ? strength * 0.5 : strength,
              weakMagnitude: strength,
            })
            .catch(() => {});
          this.hapticsPlayed++;
          return;
        }
      } catch {
        /* ignore unsupported actuator */
      }
    }
  }

  // ---- WebXR: SRGB8_ALPHA8 projection layer, native 90 after first rAF ----
  async startXR(gen) {
    if (!navigator.xr) throw new Error("no navigator.xr");
    let session = null;
    if (this.xrSessionPromise) {
      session = await this.xrSessionPromise; // requested synchronously in click
    } else {
      const ok = await navigator.xr.isSessionSupported("immersive-vr");
      if (!ok) throw new Error("immersive-vr unsupported");
      session = await navigator.xr.requestSession("immersive-vr", {
        requiredFeatures: ["layers"],
        optionalFeatures: ["local-floor", "hand-tracking"],
      });
    }
    if (!this.running || gen !== this.gen) {
      try {
        await session.end();
      } catch {
        /* noop */
      }
      return;
    }
    this.xrSession = session;
    try {
      this.xrRefSpace = await session.requestReferenceSpace("local-floor");
    } catch {
      this.xrRefSpace = await session.requestReferenceSpace("viewer");
    }
    // The locomotor is built once and outlives XR sessions; a new session gets
    // a new reference space, so a stale absorbMat from a prior session must
    // never leak into this one.
    if (gen !== this.gen) return;
    if (this.locomotor) this.locomotor.absorbMat = null;
    // Recover seamlessly when Quest OS shifts the reference space (sitting <-> standing,
    // Guardian floor recalibration, or Meta-button recenter) or returns from system overlay.
    // On "reset" with an event transform, absorb only its planar yaw+XZ part so the
    // world pose stays continuous across the recenter, while Y and pitch/roll are
    // dropped: local-floor y=0 and +Y gravity must always remain 100% locked to
    // Quest OS's calibrated physical room floor. Without a usable transform the
    // new origin is unknown, so fall back to clearing absorbMat. A
    // "visibilitychange" wake must not touch absorbMat at all: no space moved.
    const onSpaceReset = (reason, ev) => {
      if (!this.running || gen !== this.gen) return;
      // Sleep/wake recovery: a resumed session must not inherit a stale
      // ingress clock (that would fire an instant false freeze). If the
      // transport died while asleep, rebound it now instead of waiting for
      // the next 100 ms watchdog tick. Never after a session takeover.
      this.lastReceiptMs = performance.now();
      this._freezeStrikes = 0;
      if ((!this.transport || this._transportClosed) && !this._replacedFatal) {
        this._scheduleTransportReconnect("xr wake");
      }
      if (reason === "reset") {
        let absorbed = false;
        try {
          const matrix = ev?.transform?.matrix;
          if (this.locomotor && matrix != null) {
            absorbed = this.locomotor.absorbPlanarResetTransform(matrix);
          }
        } catch {
          absorbed = false;
        }
        if (!absorbed && this.locomotor) this.locomotor.absorbMat = null;
      }
      const needDecoderKey = !this.configured[0] || !this.configured[1];
      this.log(
        `XR space/visibility reset (${reason}); synced to local-floor${needDecoderKey ? " & requesting IDR" : " (stream healthy)"}`,
      );
      if (needDecoderKey) this.cachedPair = null;
      this._boundXrColorTex = null; // session/space reset: force FBO (re)attach on next drawEye
      this._prevXrFwd = null;
      this.xrYawRateDps = 0;
      this.xrPitchRateDps = 0;
      this.closePairQueue();
      // Keep healthy HEVC decoders running instead of forcing need-key drops on
      // Guardian/visibilitychange (avoids 1-2.5s blue-screen stalls); the very next
      // decoded stereo pair (~25-35 ms) refreshes cachedPair cleanly in the new floor space.
      if (needDecoderKey) {
        try {
          this.asm._setNeedKey(performance.now());
        } catch {
          this.asm.needKey = true;
        }
        this.forwardWorkerNeedKey(); // Ratchet #40: mirror into the decode worker's assembler
      }
    };
    try {
      this.xrRefSpace.addEventListener("reset", (ev) => onSpaceReset("reset", ev));
    } catch {
      /* noop */
    }
    try {
      session.addEventListener("visibilitychange", () => {
        if (session.visibilityState === "visible") onSpaceReset("visibilitychange");
      });
    } catch {
      /* noop */
    }
    const canvas = document.getElementById("q72gl");
    this.gl = canvas.getContext("webgl2", {
      xrCompatible: true,
      colorSpace: "srgb",
      antialias: false,
      depth: false,
      stencil: false,
      alpha: false,
      powerPreference: "high-performance",
    });
    if (!this.gl) throw new Error("webgl2 unavailable");
    await this.gl.makeXRCompatible();
    this.xrBinding = new XRWebGLBinding(session, this.gl);
    // Target 1.10x default (~1848x1936 per eye — >1:1 match to our 1792x1792 foveated
    // stream while cutting Adreno 740 fill-rate 23% vs 1.25x so Quest 3's
    // onXRFrame and HW HEVC decoder stay locked at 90.0 Hz without dropped VSYNCs).
    // Optional sharpness experiment: ?layerScale=1.22 | 1.30 (validated
    // 1.0..1.35, opts.layerScale wins) for 2048/2176-class streams.
    let nativeScale = 1.0;
    try {
      if (
        typeof XRWebGLLayer !== "undefined" &&
        typeof XRWebGLLayer.getNativeFramebufferScaleFactor === "function"
      ) {
        nativeScale = XRWebGLLayer.getNativeFramebufferScaleFactor(session) || 1.0;
      }
    } catch {
      /* noop */
    }
    const candidates = layerScaleCandidates(this.layerScale, nativeScale);
    this.projLayer = null;
    for (const sf of candidates) {
      if (!(sf > 0)) continue;
      try {
        this.projLayer = this.xrBinding.createProjectionLayer({
          textureType: "texture",
          colorFormat: this.gl.SRGB8_ALPHA8,
          scaleFactor: sf,
        });
        this.layerScaleFactor = sf;
        break;
      } catch {
        /* try next scaleFactor */
      }
    }
    if (!this.projLayer) {
      this.projLayer = this.xrBinding.createProjectionLayer({
        textureType: "texture",
        colorFormat: this.gl.SRGB8_ALPHA8,
      });
      this.layerScaleFactor = 1.0;
    }
    // Disable Quest compositor fixed-foveated rendering so it does not double-blur
    // the periphery on top of OpenCloudXR's Metal Möbius foveated warp.
    if ("fixedFoveation" in this.projLayer) {
      try {
        this.projLayer.fixedFoveation = 0;
      } catch {
        /* noop */
      }
    }
    this.layerWidth = this.projLayer.textureWidth || 0;
    this.layerHeight = this.projLayer.textureHeight || 0;
    this.log(
      `XR layer ${this.layerWidth}x${this.layerHeight} scale=${this.layerScaleFactor.toFixed(2)} (native=${nativeScale.toFixed(2)})`,
    );
    session.updateRenderState({ layers: [this.projLayer] });
    this.buildReprojectGL();
    let first = true;
    const tick = (t, frame) => {
      if (!this.running || gen !== this.gen) return;
      try {
        this.onXRFrame(t, frame);
      } catch (e) {
        this.noteDrawError(e);
      }
      if (first) {
        first = false;
        try {
          session.updateTargetFrameRate?.(displayHz(globalThis.location?.search, session.supportedFrameRates));
        } catch {
          /* best effort: the display keeps its own rate */
        }
      }
      session.requestAnimationFrame(tick);
    };
    session.requestAnimationFrame(tick);
  }

  buildReprojectGL() {
    // Homography warp (in vertex shader, see below). sRGB note: decoded input is treated as sRGB
    // once (UNPACK_COLORSPACE_CONVERSION) and the SRGB8_ALPHA8 framebuffer
    // encodes once on write; no double conversion. No additional overscan
    // scale: the header capture projection already carries the overscan.
    // Quest BT.709/color-parity probe still required on device (see README).
    const gl = this.gl;
    // Homography in the vertex shader: p is NDC and v=p*0.5+0.5 made
    // v*2.-1. === p, and H*vec3(p,1.) is affine in p, so interpolating vC
    // is mathematically identical to the former per-pixel multiply.
    const vs = `precision highp float;uniform mat3 H;attribute vec2 p;varying vec3 vC;void main(){vC = H * vec3(p, 1.0);gl_Position = vec4(p, 0.0, 1.0);}`;
    // CRITICAL: precision highp float (IEEE fp32) is mandatory on Adreno 740;
    // mediump (fp16) quantizes UVs to ~2px steps across a 2048x2048 eye texture!
    // Metal scenes draw with a single tap: their CAS runs on the Mac before the
    // encoder. With uSharpen > 0 the same filter runs here, on four more taps.
    const fs = `precision highp float;varying vec3 vC;uniform sampler2D t;
      uniform vec2 uFovCenter;uniform vec2 uFovK;uniform float uFlipY;uniform float uSharpen;uniform vec2 uTexSize;
      vec2 fovFwd1D(vec2 u,vec2 c,vec2 k){vec2 uc=clamp(u,0.,1.);vec2 pos=step(c,uc);
        vec2 span=mix(max(c,vec2(0.00001)),max(1.-c,vec2(0.00001)),pos);
        vec2 s=clamp(abs(uc-c)/span,0.,1.);vec2 e=(1.+k)*s/(1.+k*s);
        return clamp(c+mix(vec2(-1.),vec2(1.),pos)*span*e,0.,1.);}
      void main(){vec3 c=vC;if(!(c.z>0.)){gl_FragColor=vec4(0.,0.,0.,1.);return;}
      vec2 uv=c.xy/c.z*0.5+0.5;if(uv.x<-0.0015||uv.x>1.0015||uv.y<-0.0015||uv.y>1.0015){gl_FragColor=vec4(0.,0.,0.,1.);return;}
      vec2 cuv=clamp(uv,0.,1.);
      vec2 encUV=fovFwd1D(cuv,uFovCenter,uFovK);
      if(uFlipY>0.5)encUV.y=1.-encUV.y;
      vec4 e=texture2D(t, encUV);
      if(uSharpen>0.){vec2 px=1./uTexSize;
        vec3 n=texture2D(t,encUV-vec2(0.,px.y)).rgb,s=texture2D(t,encUV+vec2(0.,px.y)).rgb;
        vec3 w=texture2D(t,encUV-vec2(px.x,0.)).rgb,r=texture2D(t,encUV+vec2(px.x,0.)).rgb;
        vec3 lo=min(e.rgb,min(min(n,s),min(w,r))),hi=max(e.rgb,max(max(n,s),max(w,r)));
        vec3 k=-uSharpen*sqrt(clamp(min(lo,1.-hi)/max(hi,vec3(1e-4)),0.,1.));
        e.rgb=clamp((e.rgb+(n+s+w+r)*k)/(1.+4.*k),0.,1.);}
      gl_FragColor=e;}`;
    const pr = linkProgram(gl, vs, fs, "reproject");
    this.rprog = pr;
    this.rloc = {
      t: gl.getUniformLocation(pr, "t"),
      H: gl.getUniformLocation(pr, "H"),
      p: gl.getAttribLocation(pr, "p"),
      uFovCenter: gl.getUniformLocation(pr, "uFovCenter"),
      uFovK: gl.getUniformLocation(pr, "uFovK"),
      uFlipY: gl.getUniformLocation(pr, "uFlipY"),
      uSharpen: gl.getUniformLocation(pr, "uSharpen"),
      uTexSize: gl.getUniformLocation(pr, "uTexSize"),
    };
    // Sampler unit is invariant for the whole session: set it once at init
    // (uniforms are per-program state) instead of per eye per frame.
    gl.useProgram(this.rprog);
    gl.uniform1i(this.rloc.t, 0);
    if (this.sharpen > 0) gl.uniform1f(this.rloc.uSharpen, this.sharpen);
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    this.rquad = quad;
    // Capture the fullscreen-triangle attribs in a VAO once at init so the
    // 90 Hz path binds one object per eye instead of re-issuing
    // bindBuffer/enableVertexAttribArray/vertexAttribPointer. Graceful
    // fallback (this.rvao stays null) when VAOs are unavailable.
    this.rvao = null;
    if (typeof gl.createVertexArray === "function" && typeof gl.bindVertexArray === "function") {
      this.rvao = gl.createVertexArray();
      if (this.rvao) {
        gl.bindVertexArray(this.rvao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.rquad);
        gl.enableVertexAttribArray(this.rloc.p);
        gl.vertexAttribPointer(this.rloc.p, 2, gl.FLOAT, false, 0, 0);
        gl.bindVertexArray(null);
      }
    }
    this._boundXrColorTex = null;
    // 7 texture slots (1 active + up to 6 pending). Only texture objects
    // and sampler params are created here; GL storage (texImage2D) stays
    // unallocated until a slot's first upload (texAllocatedRing zeros).
    this.rtexRing = eyeSlots(() => [gl.createTexture(), gl.createTexture()]);
    for (const slot of this.rtexRing) {
      for (const tx of slot) {
        gl.bindTexture(gl.TEXTURE_2D, tx);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }
    }
    this.activeTexSlot = 0;
    this.rtex = this.rtexRing[0]; // legacy alias: active slot
    this.texAllocatedRing = eyeSlots(() => [
      [0, 0],
      [0, 0],
    ]);
    this.texAllocated = this.texAllocatedRing[0]; // legacy alias: active slot
    this.texTopDownRing = eyeSlots(() => [false, false]);
    this.texTopDown = this.texTopDownRing[0]; // legacy alias: active slot
    try {
      if ("unpackColorSpace" in gl) gl.unpackColorSpace = "srgb"; // decode once
    } catch {
      /* noop */
    }
    // Private reusable FBO for texture-type projection layers (spec: no
    // framebuffer on XRWebGLSubImage; attach colorTexture each frame).
    this.xrFBO = gl.createFramebuffer();
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    } catch {
      /* noop */
    }
    try {
      gl.disable(gl.DEPTH_TEST);
    } catch {
      /* noop */
    } // inactive depth
    if (this.enableHud) this.buildHudGL();
    this.glReady = true;
  }

  buildHudGL() {
    const gl = this.gl;
    if (!gl || typeof document === "undefined") return;
    const vs = `precision highp float;attribute vec2 p;uniform vec4 uRect;uniform float uShiftX;varying vec2 vUV;
      void main(){vUV=vec2(p.x,1.-p.y);gl_Position=vec4(uRect.x+p.x*uRect.z+uShiftX,uRect.y+p.y*uRect.w,0.,1.);}`;
    const fs = `precision highp float;varying vec2 vUV;uniform sampler2D uHud;
      void main(){gl_FragColor=texture2D(uHud,vUV);}`;
    const pr = linkProgram(gl, vs, fs, "hud");
    this.hudProg = pr;
    this.hudLoc = {
      p: gl.getAttribLocation(pr, "p"),
      uRect: gl.getUniformLocation(pr, "uRect"),
      uShiftX: gl.getUniformLocation(pr, "uShiftX"),
      uHud: gl.getUniformLocation(pr, "uHud"),
    };
    this.hudQuad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.hudQuad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1]), gl.STATIC_DRAW);

    const cvs = document.createElement("canvas");
    cvs.width = 512;
    cvs.height = 48;
    this.hudCanvas = cvs;
    this.hudCtx = cvs.getContext("2d", { alpha: true });

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, 512, 48, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.hudTex = tex;

    this.hudLastPaintMs = performance.now();
    this.paintHudCanvas();
    this.hudTimer = setInterval(() => this.paintHudCanvas(), 500);
  }

  paintHudCanvas() {
    if (!this.hudCtx || !this.hudCanvas) return;
    const now = performance.now();
    const dtSec = Math.max(0.1, (now - this.hudLastPaintMs) / 1000);
    this.hudLastPaintMs = now;
    this.hudBitrateMbps = (this.hudAuBytes * 8) / dtSec / 1e6;
    this.hudAuBytes = 0;

    const fps = this.xrRafHz() || this.noxrHz || 0;
    const rtt = this.rtts.length > 0 ? this.rtts[this.rtts.length - 1] : 0;
    const aBuf = this.audio ? this.audio.bufferMs || 0 : 0;
    const fovK = typeof window !== "undefined" && window.__q72Fov ? window.__q72Fov.kx || 0 : 0;
    const line = `${Math.round(fps)}fps  ${rtt.toFixed(1)}ms  ${this.hudBitrateMbps.toFixed(1)}M  a${Math.round(aBuf)}ms  k${fovK.toFixed(2)}`;

    const ctx = this.hudCtx;
    ctx.clearRect(0, 0, 512, 48);
    ctx.fillStyle = "rgba(10, 14, 22, 0.72)";
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(4, 4, 504, 40, 10) : ctx.rect(4, 4, 504, 40);
    ctx.fill();
    ctx.strokeStyle = "rgba(56, 139, 253, 0.45)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.font = "600 22px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillStyle = "#e6edf3";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(line, 256, 25);
    this.hudDirty = true;
  }

  uploadHudIfDirty() {
    if (!this.enableHud || !this.hudDirty || !this.gl || !this.hudTex || !this.hudCanvas) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.hudTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    try {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.hudCanvas);
      this.hudDirty = false;
    } finally {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    }
  }

  drawHud(eye, views) {
    if (!this.enableHud || !this.hudProg || !this.hudTex || !this.gl) return;
    const gl = this.gl;
    const shiftX = computeHudShiftX(eye, views, HUD_DEPTH_M);
    gl.useProgram(this.hudProg);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.hudQuad);
    gl.enableVertexAttribArray(this.hudLoc.p);
    gl.vertexAttribPointer(this.hudLoc.p, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.hudTex);
    gl.uniform1i(this.hudLoc.uHud, 0);
    gl.uniform4f(this.hudLoc.uRect, -0.22, -0.72, 0.44, 0.07);
    gl.uniform1f(this.hudLoc.uShiftX, shiftX);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.disable(gl.BLEND);
  }

  noteDrawError(e) {
    this.drawErrors++;
    if (!this.drawErrorFirst) this.drawErrorFirst = String((e && e.message) || e);
  }

  onXRFrame(t, frame) {
    // Same-clock sample: performance.now() at the moment getViewerPose runs.
    const sampleMs = performance.now();
    this.rafTimes.push(t);
    let views = null;
    try {
      const pose = frame.getViewerPose(this.xrRefSpace);
      views = pose ? pose.views : null;
    } catch (e) {
      this.noteDrawError(e);
      return;
    }
    // Never draw with stale XRView objects: only the current frame's views.
    if (views && views.length >= 2) {
      // Sample IWSDK hands/controllers + step Slide/SnapTurn/Teleport locomotor.
      const inputDg = this.locomotor.updateFromXRFrame(
        frame,
        this.xrRefSpace,
        views[0].transform.matrix,
        sampleMs,
      );
      const wL = this.locomotor.worldMatrix(views[0].transform.matrix, this.worldViewMats[0]);
      const wR = this.locomotor.worldMatrix(views[1].transform.matrix, this.worldViewMats[1]);
      // Track honest signed head angular rates (deg/s) for 10 Hz feedback telemetry.
      const fx = -wL[8],
        fy = -wL[9],
        fz = -wL[10];
      if (this._prevXrFwd && sampleMs > this._prevXrSampleMs) {
        const dtS = (sampleMs - this._prevXrSampleMs) / 1000;
        if (dtS > 0.002 && dtS < 0.25) {
          const dot = Math.max(
            -1,
            Math.min(1, fx * this._prevXrFwd[0] + fy * this._prevXrFwd[1] + fz * this._prevXrFwd[2]),
          );
          const angDeg = Math.acos(dot) * (180 / Math.PI);
          if (angDeg > 12.0) {
            this.xrYawRateDps = 0;
            this.xrPitchRateDps = 0;
          } else {
            const dfx = fx - this._prevXrFwd[0],
              dfy = fy - this._prevXrFwd[1],
              dfz = fz - this._prevXrFwd[2];
            const yDps =
              (Math.asin(Math.max(-1, Math.min(1, dfx * wL[0] + dfy * wL[1] + dfz * wL[2]))) *
                (180 / Math.PI)) /
              dtS;
            const pDps =
              (Math.asin(Math.max(-1, Math.min(1, dfx * wL[4] + dfy * wL[5] + dfz * wL[6]))) *
                (180 / Math.PI)) /
              dtS;
            this.xrYawRateDps = 0.5 * yDps + 0.5 * this.xrYawRateDps;
            this.xrPitchRateDps = 0.5 * pDps + 0.5 * this.xrPitchRateDps;
          }
        }
      }
      if (!this._prevXrFwd) this._prevXrFwd = new Float32Array(3);
      this._prevXrFwd[0] = fx;
      this._prevXrFwd[1] = fy;
      this._prevXrFwd[2] = fz;
      this._prevXrSampleMs = sampleMs;
      const m = this.poseBuf;
      // WIRE order: L c2w, L proj, R c2w, R proj (column-major, world rig space).
      m.set(wL, 0);
      m.set(views[0].projectionMatrix, 16);
      m.set(wR, 32);
      m.set(views[1].projectionMatrix, 48);
      this.poseMats = m;
      // XR RAF uplink: single atomic 536-byte Q72X datagram (pose + hands/controllers)
      // so WebTransport highWaterMark=1 never drops hand/controller updates.
      this.sampleAndSendPose(sampleMs, m, inputDg);
      // Reproject LAST successful stereo pair using world rig matrices so
      // snap turns & locomotion stay 100% consistent with rotational warp.
      this.drawTrackedPair(views, this.worldViewMats);
    } else {
      // Tracked RAF with no views: no draw, no pose uplink beyond latest.
    }
  }

  drawTrackedPair(views, worldMats = null) {
    // Fresh upload once per new pair identity; otherwise reproject cached
    // GPU textures with the current views' homography. App draw/submit
    // timestamps (drawTimes) are distinct from RAF cadence (rafTimes).
    // New XR frame: the swapchain hands a new colorTexture each frame, so
    // force the eye-0 FBO attach (eyes 0+1 within this frame often share
    // one side-by-side texture and skip the eye-1 attach/TBDR flush).
    this._boundXrColorTex = null;
    const now = performance.now();
    let fresh = null;
    try {
      // Preserve animation in short bursts when the head is still. During
      // motion, shed the extra depth and use the original two-pair rule.
      const slotCount = this.rtexRing?.length ?? 3;
      // Only pace known periodic outages. Use the existing cached stereo
      // reprojection for a repeat, never mark it as a fresh submission.
      const until = this.deliveryPhase.until(now);
      for (let extra = this.standingQueue.excess(this.pairQueue.length, now); extra > 0; extra--) {
        this.pairQueue.shift(); // textures are uploaded already, so there is no frame to close
        this.standingQueueDrops++;
      }
      const left = worldMats?.[0] ?? views[0]?.transform?.matrix;
      const right = worldMats?.[1] ?? views[1]?.transform?.matrix;
      const cached = this.cachedPair;
      const pacing =
        until < 230 &&
        this.glReady &&
        cached &&
        cached.epoch === this.pairQueue[0]?.epoch &&
        poseStill(cached.capC2W_L, left) &&
        poseStill(cached.capC2W_R, right) &&
        canDrainStillBurst(this.pairQueue, now, slotCount, left, right, true);
      // Ease into a predicted gap, then divide the remaining time among
      // the available frames. Limit the interval and reserve at most three
      // pairs so a false prediction cannot fill all six pending slots.
      const pending = this.pairQueue.length;
      const interval = pacing && until < 110 ? Math.min(36, Math.max(19, until / pending)) : 24;
      const hold =
        pacing &&
        pending < 4 &&
        now - this.lastFreshAt < interval &&
        now - this.pairQueue[0].queuedAtMs < 89 &&
        now - cached.sampleMs < 189;
      if (hold) {
        this.pacedRepeats++;
        this.pairQueue[0].held = true;
      }
      const queueLen = this.pairQueue.length;
      while (!pacing && this.pairQueue.length >= 2) {
        const front = this.pairQueue[0];
        const sample = front?.L?._sampleMs ?? front?.sampleMs ?? 0;
        const age = sample > 0 ? now - sample : 0;
        if (
          this.pairQueue.length === 2 &&
          (!(age > 60 && age < 2000) || shouldKeepQueuedPair(front, this.pairQueue[1], now, slotCount))
        ) {
          if (age > 60 && age < 2000) this.preservedQueuedPairs++;
          break;
        }
        if (
          slotCount > 3 &&
          canDrainStillBurst(
            this.pairQueue,
            now,
            slotCount,
            worldMats?.[0] ?? views[0]?.transform?.matrix,
            worldMats?.[1] ?? views[1]?.transform?.matrix,
          )
        ) {
          this.stillBurstDraws++;
          break;
        }
        this.pairQueue.shift();
        try {
          front?.L?.close();
        } catch {
          /* noop */
        }
        try {
          front?.R?.close();
        } catch {
          /* noop */
        }
        this.queueAgeShedDrops++;
      }
      while (!hold && this.pairQueue.length > 0) {
        const cand = this.pairQueue.shift();
        if (!this.cachedPair || cand.poseSeq !== this.cachedPair.poseSeq) {
          fresh = cand;
          break;
        }
        try {
          cand?.L?.close();
        } catch {
          /* noop */
        }
        try {
          cand?.R?.close();
        } catch {
          /* noop */
        }
      }
      if (fresh) {
        if (fresh.preUploadedSlot !== undefined) {
          // Pre-RAF multi-buffered fast path: textures already uploaded
          // outside the RAF into rtexRing[preUploadedSlot]. ZERO
          // texSubImage2D inside the XR RAF: simply flip the active slot.
          this.activeTexSlot = fresh.preUploadedSlot;
          this.rtex = this.rtexRing[this.activeTexSlot];
          this.texAllocated = this.texAllocatedRing[this.activeTexSlot];
          this.texTopDown = this.texTopDownRing[this.activeTexSlot];
          const Hs = [null, null];
          const swayGain = this.locomotor ? this.locomotor.swayReprojectGain(now) : 1.0;
          const caps = [
            { c2w: fresh.capC2W_L, proj: fresh.capProj_L },
            { c2w: fresh.capC2W_R, proj: fresh.capProj_R },
          ];
          for (let eye = 0; eye < 2; eye++) {
            const curProj = views[eye].projectionMatrix;
            const curC2W = worldMats ? worldMats[eye] : views[eye].transform.matrix;
            let H = computeAdaptiveReprojectHomography(
              caps[eye].c2w,
              caps[eye].proj,
              curC2W,
              curProj,
              swayGain,
            );
            if (!H || !(H[8] > 1e-6)) {
              this.outOfRange++;
              H = IDENT_H;
            } else if (!homographyCoversViewport(H)) {
              this.outOfRange++;
            }
            Hs[eye] = H;
          }
          this.uploadHudIfDirty();
          // Both eyes first with rprog (one program/VAO setup), then both
          // HUD overlays together: eliminates 2 program + 2 VAO switches.
          const eyeViewports = [
            this.drawEye(0, views[0], Hs[0], views, true),
            this.drawEye(1, views[1], Hs[1], views, true),
          ];
          if (this.enableHud && views) {
            const gl = this.gl;
            if (this.rvao && typeof gl.bindVertexArray === "function") gl.bindVertexArray(null);
            gl.enable(gl.SCISSOR_TEST);
            for (let eye = 0; eye < 2; eye++) {
              const vp = eyeViewports[eye];
              if (vp) {
                gl.scissor(vp.x, vp.y, vp.width, vp.height);
                gl.viewport(vp.x, vp.y, vp.width, vp.height);
              }
              this.drawHud(eye, views);
            }
            gl.disable(gl.SCISSOR_TEST);
            if (this.rvao && typeof gl.bindVertexArray === "function") gl.bindVertexArray(null);
          }
          this.lastFreshAt = now;
          this.submittedPairs++;
          this.freshUploads++;
          this.reprojectDraws++;
          this.ring.markSubmit(fresh.poseSeq, 0, now, fresh.ringIdxL);
          this.ring.markSubmit(fresh.poseSeq, 1, now, fresh.ringIdxR);
          // Per-eye presented source IDs: pre-uploaded slot flipped to active
          // for the XR app draw path here, NOT a compositor/display claim.
          this.eyePresentedPoseSeq[0] = fresh.poseSeq;
          this.eyePresentedPoseSeq[1] = fresh.poseSeq;
          this.eyePresentedSampleMs[0] = fresh.sampleMs || 0;
          this.eyePresentedSampleMs[1] = fresh.sampleMs || 0;
          this.submitRing.push(submitRow(fresh, now, queueLen));
          this.drawTimes.push(now);
          this.cachedPair = {
            poseSeq: fresh.poseSeq,
            epoch: fresh.epoch,
            sampleMs: fresh.sampleMs || 0,
            capC2W_L: fresh.capC2W_L,
            capProj_L: fresh.capProj_L,
            capC2W_R: fresh.capC2W_R,
            capProj_R: fresh.capProj_R,
          };
          fresh = null;
        } else {
          // Upload BOTH eyes before any success claim; close exactly once.
          const Hs = [null, null];
          const swayGain = this.locomotor ? this.locomotor.swayReprojectGain(now) : 1.0;
          for (let eye = 0; eye < 2; eye++) {
            const cap = eye === 0 ? fresh.L : fresh.R;
            const curProj = views[eye].projectionMatrix;
            const curC2W = worldMats ? worldMats[eye] : views[eye].transform.matrix;
            // Pitch-adaptive tangential-only physical-sway ATW: exact pure rotation when
            // looking up at the sky or walking via thumbstick (0 px sky warp / 0 px vergence
            // shift), and VOR-locked tangential compensation when looking down & swaying.
            let H = computeAdaptiveReprojectHomography(cap._capC2W, cap._capProj, curC2W, curProj, swayGain);
            if (!H || !(H[8] > 1e-6)) {
              // Never discard a fresh frame across a sitting<->standing recenter or >90deg jump:
              // fall back to identity homography so cachedPair updates immediately to the new space.
              this.outOfRange++;
              H = IDENT_H;
            } else if (!homographyCoversViewport(H)) {
              this.outOfRange++;
            }
            Hs[eye] = H;
          }
          // Both homographies valid -> upload both textures, then draw both.
          for (let eye = 0; eye < 2; eye++) {
            const cap = eye === 0 ? fresh.L : fresh.R;
            this.uploadEyeTexture(eye, cap);
          }
          this.uploadHudIfDirty();
          const eyeViewports = [
            this.drawEye(0, views[0], Hs[0], views, true),
            this.drawEye(1, views[1], Hs[1], views, true),
          ];
          if (this.enableHud && views) {
            const gl = this.gl;
            if (this.rvao && typeof gl.bindVertexArray === "function") gl.bindVertexArray(null);
            gl.enable(gl.SCISSOR_TEST);
            for (let eye = 0; eye < 2; eye++) {
              const vp = eyeViewports[eye];
              if (vp) {
                gl.scissor(vp.x, vp.y, vp.width, vp.height);
                gl.viewport(vp.x, vp.y, vp.width, vp.height);
              }
              this.drawHud(eye, views);
            }
            gl.disable(gl.SCISSOR_TEST);
            if (this.rvao && typeof gl.bindVertexArray === "function") gl.bindVertexArray(null);
          }
          this.submittedPairs++;
          this.freshUploads++;
          this.reprojectDraws++;
          this.ring.markSubmit(fresh.poseSeq, 0, now, fresh.L._ringIdx);
          this.ring.markSubmit(fresh.poseSeq, 1, now, fresh.R._ringIdx);
          // Per-eye presented source IDs: uploaded + drawn on the XR app path
          // here, NOT a compositor/display claim.
          this.eyePresentedPoseSeq[0] = fresh.poseSeq;
          this.eyePresentedPoseSeq[1] = fresh.poseSeq;
          this.eyePresentedSampleMs[0] = fresh.L._sampleMs || 0;
          this.eyePresentedSampleMs[1] = fresh.R._sampleMs || 0;
          this.submitRing.push(submitRow(fresh, now, queueLen));
          this.drawTimes.push(now);
          this.cachedPair = {
            poseSeq: fresh.poseSeq,
            epoch: fresh.epoch,
            sampleMs: fresh.L._sampleMs || 0,
            capC2W_L: fresh.L._capC2W,
            capProj_L: fresh.L._capProj,
            capC2W_R: fresh.R._capC2W,
            capProj_R: fresh.R._capProj,
          };
          try {
            fresh.L.close();
          } catch {
            /* noop */
          }
          try {
            fresh.R.close();
          } catch {
            /* noop */
          }
          fresh = null;
        }
      } else if (this.cachedPair && this.glReady) {
        // Validate both eyes before touching either XR sub-image.
        const swayGain = this.locomotor ? this.locomotor.swayReprojectGain(now) : 1.0;
        const Hs = views.map((view, eye) =>
          computeAdaptiveReprojectHomography(
            eye === 0 ? this.cachedPair.capC2W_L : this.cachedPair.capC2W_R,
            eye === 0 ? this.cachedPair.capProj_L : this.cachedPair.capProj_R,
            worldMats ? worldMats[eye] : view.transform.matrix,
            view.projectionMatrix,
            swayGain,
          ),
        );
        if (!Hs.every((h) => h && h[8] > 1e-6)) {
          this.outOfRange++;
          // Head turned >90deg away from stale frame (e.g. Guardian/recenter): draw clean
          // loading state and request a fresh IDR rather than skipping the swapchain write.
          const pulse = 0.03 + 0.02 * Math.sin(now * 0.005);
          this.uploadHudIfDirty();
          for (let eye = 0; eye < 2; eye++) this.drawLoadingEye(eye, views[eye], pulse, views);
          return;
        }
        if (!Hs.every(homographyCoversViewport)) {
          this.outOfRange++;
        }
        this.uploadHudIfDirty();
        const eyeViewports = [
          this.drawEye(0, views[0], Hs[0], views, true),
          this.drawEye(1, views[1], Hs[1], views, true),
        ];
        if (this.enableHud && views) {
          const gl = this.gl;
          if (this.rvao && typeof gl.bindVertexArray === "function") gl.bindVertexArray(null);
          gl.enable(gl.SCISSOR_TEST);
          for (let eye = 0; eye < 2; eye++) {
            const vp = eyeViewports[eye];
            if (vp) {
              gl.scissor(vp.x, vp.y, vp.width, vp.height);
              gl.viewport(vp.x, vp.y, vp.width, vp.height);
            }
            this.drawHud(eye, views);
          }
          gl.disable(gl.SCISSOR_TEST);
          if (this.rvao && typeof gl.bindVertexArray === "function") gl.bindVertexArray(null);
        }
        this.reprojectDraws++;
      } else if (this.glReady) {
        // Clean in-VR breathing dark-indigo loading state while awaiting first IDR pair.
        const pulse = 0.03 + 0.02 * Math.sin(now * 0.005);
        this.uploadHudIfDirty();
        for (let eye = 0; eye < 2; eye++) this.drawLoadingEye(eye, views[eye], pulse, views);
      }
    } catch (e) {
      this.noteDrawError(e);
      // On failed fresh upload: close exactly once to avoid leaks, keep cache.
      // Pre-uploaded metadata entries hold no VideoFrames (already closed).
      if (fresh) {
        try {
          fresh?.L?.close();
        } catch {
          /* noop */
        }
        try {
          fresh?.R?.close();
        } catch {
          /* noop */
        }
        fresh = null;
      }
    }
  }

  uploadEyeTextureToSlot(eye, frame, slot) {
    const gl = this.gl;
    if (!gl || !this.rtexRing) throw new Error("GL textures not ready");
    const slotCount = this.rtexRing.length;
    if (!Number.isInteger(slot) || slot < 0 || slot >= slotCount) throw new Error(`slot 0..${slotCount - 1}`);
    const fw = frame && frame.displayWidth > 0 ? frame.displayWidth : this.texDims[eye][0];
    const fh = frame && frame.displayHeight > 0 ? frame.displayHeight : this.texDims[eye][1];
    this.texDims[eye][0] = fw;
    this.texDims[eye][1] = fh;
    this.texTopDownRing[slot][eye] = !!(
      frame &&
      (frame._topDown ?? (slot === this.activeTexSlot ? this.texTopDown?.[eye] : false))
    );
    // When uploading into the active slot keep the legacy alias coherent;
    // pre-RAF uploads target a free pending slot so the alias flips on draw.
    if (slot === this.activeTexSlot) {
      this.texTopDown = this.texTopDownRing[slot];
      this.texAllocated = this.texAllocatedRing[slot];
      this.rtex = this.rtexRing[slot];
    }
    gl.bindTexture(gl.TEXTURE_2D, this.rtexRing[slot][eye]);
    try {
      if (this.texAllocatedRing[slot][eye][0] === fw && this.texAllocatedRing[slot][eye][1] === fh) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        this.texAllocatedRing[slot][eye][0] = fw;
        this.texAllocatedRing[slot][eye][1] = fh;
      }
    } catch (e) {
      throw new Error(`texImage2D eye${eye}: ${(e && e.message) || e}`);
    }
  }

  uploadEyeTexture(eye, frame) {
    // Legacy single-slot entry (no-XR upload-only arms): uploads into the
    // currently active ping-pong slot so behavior is unchanged.
    if (this.rtexRing) return this.uploadEyeTextureToSlot(eye, frame, this.activeTexSlot | 0);
    const gl = this.gl;
    if (!gl || !this.rtex) throw new Error("GL textures not ready");
    const fw = frame && frame.displayWidth > 0 ? frame.displayWidth : this.texDims[eye][0];
    const fh = frame && frame.displayHeight > 0 ? frame.displayHeight : this.texDims[eye][1];
    this.texDims[eye][0] = fw;
    this.texDims[eye][1] = fh;
    this.texTopDown = this.texTopDown || [false, false];
    this.texTopDown[eye] = !!(frame && frame._topDown);
    gl.bindTexture(gl.TEXTURE_2D, this.rtex[eye]);
    try {
      if (this.texAllocated[eye][0] === fw && this.texAllocated[eye][1] === fh) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        this.texAllocated[eye][0] = fw;
        this.texAllocated[eye][1] = fh;
      }
    } catch (e) {
      throw new Error(`texImage2D eye${eye}: ${(e && e.message) || e}`);
    }
  }

  drawLoadingEye(eye, view, pulse, views = null) {
    const gl = this.gl;
    if (!gl || !this.xrBinding || !this.projLayer || !this.xrFBO || !view) return;
    const sub = this.xrBinding.getViewSubImage(this.projLayer, view);
    if (!sub || !sub.colorTexture || !sub.viewport) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.xrFBO);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sub.colorTexture, 0);
    const vp = sub.viewport;
    gl.viewport(vp.x, vp.y, vp.width, vp.height);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(vp.x, vp.y, vp.width, vp.height);
    gl.clearColor(0.015, 0.032 + pulse * 0.5, 0.065 + pulse, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (this.enableHud && views) this.drawHud(eye, views);
    gl.disable(gl.SCISSOR_TEST);
  }

  drawEye(eye, view, H, views = null, deferHud = false) {
    // Draw one eye into its XRWebGLSubImage within the current XR RAF.
    // Spec: texture-type layers expose colorTexture/depthStencilTexture/
    // imageIndex/viewport and NO framebuffer; attach colorTexture to our
    // private reusable FBO each frame. Depth stays inactive. With
    // deferHud, the caller draws BOTH eyes first, then both HUDs, and uses
    // the returned viewport for the deferred HUD pass.
    const gl = this.gl;
    if (!gl || !this.xrBinding || !this.projLayer) throw new Error("GL/XR binding not ready");
    if (!view) throw new Error("no current view (stale views forbidden)");
    if (eye !== 0 && eye !== 1) throw new Error("eye 0/1");
    if (!H || H.length !== 9) throw new Error("homography 3x3 required");
    for (let i = 0; i < 9; i++) if (!Number.isFinite(H[i])) throw new Error("homography non-finite");
    const sub = this.xrBinding.getViewSubImage(this.projLayer, view);
    // Actual spec names only: colorTexture + viewport (+imageIndex/depth).
    if (!sub || !sub.colorTexture || !sub.viewport)
      throw new Error("missing XR sub-image colorTexture/viewport");
    if ("framebuffer" in sub && sub.framebuffer !== undefined) {
      // Texture-type layers must not expose a framebuffer; using our own FBO.
      void 0;
    }
    if (!this.xrFBO) throw new Error("private XR FBO not ready");
    // Deferred stereo pass: eye 1 runs immediately after eye 0 with no
    // intervening GL call in drawTrackedPair, so eye 0's FBO binding (and
    // below: program, VAO, texture unit, depth, FOV uniforms) is still in
    // effect. Re-issuing identical binds/uniforms on Adreno only adds
    // driver state-validation churn between the two eye draws, so the
    // pass-start state is issued once (eye 0, or any standalone draw).
    // Per-eye state (viewport, colorTexture attach, texture, uFlipY, H)
    // is still issued for every eye; error checks above are unchanged.
    const eyePassStart = eye === 0 || !deferHud;
    if (eyePassStart) gl.bindFramebuffer(gl.FRAMEBUFFER, this.xrFBO);
    // Attach the XR color texture only when it changed (reusable FBO, no
    // per-frame alloc). Both eyes often share one side-by-side texture
    // within a frame; re-attaching mid-frame forces an Adreno TBDR tile
    // flush, so skip the attach when already bound. drawTrackedPair
    // resets _boundXrColorTex at each new frame (new swapchain texture).
    if (sub.colorTexture !== this._boundXrColorTex) {
      try {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sub.colorTexture, 0);
      } catch (e) {
        throw new Error(`FBO attach eye${eye}: ${(e && e.message) || e}`);
      }
      this._boundXrColorTex = sub.colorTexture;
    }
    const verifyGL = this._glCheckedDraws === 0;
    this._glCheckedDraws++;
    if (verifyGL) {
      const fbStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (fbStatus !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`FBO incomplete: ${fbStatus}`);
    }
    const vp = sub.viewport;
    gl.viewport(vp.x, vp.y, vp.width, vp.height);
    if (eyePassStart) {
      try {
        gl.disable(gl.DEPTH_TEST);
      } catch {
        /* inactive depth */
      }
      gl.useProgram(this.rprog);
    }
    if (this.rvao && typeof gl.bindVertexArray === "function") {
      if (eyePassStart) gl.bindVertexArray(this.rvao);
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.rquad);
      gl.enableVertexAttribArray(this.rloc.p);
      gl.vertexAttribPointer(this.rloc.p, 2, gl.FLOAT, false, 0, 0);
    }
    if (eyePassStart) gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(
      gl.TEXTURE_2D,
      this.rtexRing ? this.rtexRing[this.activeTexSlot | 0][eye] : this.rtex[eye],
    ); // cached upload, no VideoFrame here
    if (eyePassStart) gl.uniform1i(this.rloc.t, 0);
    try {
      // FOV uniforms are program-global (window.__q72Fov): eye 0 sets them
      // for the pass; eye 1 would re-upload identical values.
      if (eyePassStart) {
        const _fov = (typeof window !== "undefined" && window.__q72Fov) || DEFAULT_FOV;
        if (this.rloc.uFovCenter) gl.uniform2f(this.rloc.uFovCenter, _fov.cx ?? 0.5, _fov.cy ?? 0.5);
        if (this.rloc.uFovK) gl.uniform2f(this.rloc.uFovK, _fov.kx ?? 0, _fov.ky ?? 0);
        if (this.sharpen > 0) gl.uniform2f(this.rloc.uTexSize, this.texDims[eye][0], this.texDims[eye][1]);
      }
      if (this.rloc.uFlipY)
        gl.uniform1f(this.rloc.uFlipY, this.texTopDown && this.texTopDown[eye] ? 1.0 : 0.0);
      gl.uniformMatrix3fv(this.rloc.H, false, H);
    } catch (e) {
      throw new Error(`homography uniform eye${eye}: ${(e && e.message) || e}`);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (!deferHud && this.enableHud && views) {
      // drawHud issues its own VAO-less attrib setup: unbind rvao first so
      // it cannot capture (corrupt) the reproject VAO's attributes.
      if (this.rvao && typeof gl.bindVertexArray === "function") gl.bindVertexArray(null);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(vp.x, vp.y, vp.width, vp.height);
      this.drawHud(eye, views);
      gl.disable(gl.SCISSOR_TEST);
    }
    if (verifyGL) {
      const err = gl.getError();
      if (err !== gl.NO_ERROR) throw new Error(`GL error eye${eye}: ${err}`);
    }
    return vp; // deferred path: caller HUDs this eye with vp after both eyes
  }

  // ---- Paced no-XR mode: same wire + dual decode, 2D canvas present ----
  noxrLoop() {
    const cvs = [document.getElementById("eyeL"), document.getElementById("eyeR")];
    this.noxrCanvas = cvs;
    const tick = () => {
      if (!this.running) return;
      // Present latest decoded (unpaired display allowed here ONLY as fixture
      // monitor; scored metrics use exact pairs from retainPair).
      for (let eye = 0; eye < 2; eye++) {
        const f = this.asm.slots[eye].cur;
        if (f && f._poseSeq !== this["_shown" + eye] && cvs[eye]) {
          try {
            const ctx = cvs[eye].getContext("2d");
            ctx.save();
            ctx.translate(0, cvs[eye].height);
            ctx.scale(1, -1);
            ctx.drawImage(f, 0, 0, cvs[eye].width, cvs[eye].height);
            ctx.restore();
            this["_shown" + eye] = f._poseSeq;
          } catch {
            /* noop */
          }
        }
      }
      // Pacing ~90 Hz monitor; decode/pairing still event-driven.
      setTimeout(() => requestAnimationFrame(tick), 1000 / 90);
    };
    requestAnimationFrame(tick);
  }

  ensureNoxrGl() {
    // One real hidden existing #q72gl WebGL2 sRGB context for the upload-only
    // arm. Reuses the current buildReprojectGL() (exact SRGB8_ALPHA8
    // texImage2D helper + persistent texture ring). No XR session/binding,
    // no makeXRCompatible, no drawing here. Renderer census via
    // WEBGL_debug_renderer_info when present (adapter string only, NOT a
    // hardware decode/copy claim).
    if (this.glUploadReady) return;
    if (typeof document === "undefined") throw new Error("no document for #q72gl");
    const cvs = document.getElementById("q72gl");
    if (!cvs) throw new Error("missing #q72gl canvas");
    const gl = cvs.getContext("webgl2", { colorSpace: "srgb" });
    if (!gl) throw new Error("webgl2 unavailable (upload-only arm)");
    this.gl = gl;
    this.buildReprojectGL();
    try {
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      if (ext) {
        this.glVendor = String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) ?? "");
        this.glRenderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? "");
      } else {
        this.glVendor = "masked (no debug ext)";
        this.glRenderer = String(gl.getParameter(gl.RENDERER) ?? "");
      }
    } catch {
      if (!this.glVendor) this.glVendor = "unknown";
    }
    this.glUploadReady = true;
  }

  present2DGlUploadOnly(pair) {
    // Upload-only probe for exact 1792x1792/90 HEVC matched pairs on Quest.
    // Isolates whether native GL uploads are a bottleneck beyond the current
    // no-upload decoder gate. Uploads BOTH eyes via the exact
    // uploadEyeTexture() helper, then ONE gl.getError for the pair: count
    // ONLY on NO_ERROR, else fail clearly (counter + first error, no throw
    // so the scored present2D path below still runs). No display, no pixel /
    // texture readback, no timer queries, no sync fences; latency is
    // synchronous issue time only (performance.now around the two uploads +
    // getError), bounded VEC_CAP vector for p95. Never draws (no drawEye, no
    // XR sub-image): no XR projection/compositor claims.
    if (this.mode !== "noxr" || !this.noxrGlUpload || !this.running) return;
    const t0 = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    try {
      if (!this.glUploadReady) this.ensureNoxrGl();
      if (!this.glUploadReady || !this.gl) throw new Error("no-XR GL unavailable");
      this.uploadEyeTexture(0, pair.L);
      this.uploadEyeTexture(1, pair.R);
      const gl = this.gl;
      const err = gl.getError();
      if (err !== gl.NO_ERROR) throw new Error(`GL error after upload pair: ${err}`);
      this.glUploadPairs++;
      const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
      this.glUploadTimes.push(now - t0);
      if (this.glUploadTimes.length > VEC_CAP) this.glUploadTimes.shift();
    } catch (e) {
      this.glUploadFail++;
      if (!this.glUploadErrorFirst) this.glUploadErrorFirst = String((e && e.message) || e);
    }
  }

  async ensureNoxrWebGpu() {
    // Pre-transport warm init for the isolated WebGPU upload arm (adapter/
    // device + persistent 2x1792^2 targets/pipeline/sampler + warm submit).
    // Throws fail-closed Error('webgpu unsupported: ...') on platforms
    // without WebGPU/importExternalTexture; start() records the diagnostic.
    if (this.wgpuReady && this.wgpuProbe) return;
    if (this.mode !== "noxr") throw new Error("webgpu unsupported: noxr mode only");
    if (!this.noxrWebGpuActive)
      throw new Error(`webgpu unsupported: ${this.wgpuUnsupportedReason || "arm inactive"}`);
    const generation = this.gen;
    const probe = new WgpuLiveProbe();
    await probe.init();
    if (generation !== this.gen) {
      probe.destroy();
      throw new Error("WebGPU initialization interrupted");
    }
    this.wgpuProbe = probe;
    this.wgpuAdapter = probe.adapterLabel;
    this.wgpuInitMs = probe.initMs;
    this.wgpuUnsupportedReason = null;
    this.wgpuReady = true;
  }

  present2DWebGpuUploadOnly(pair) {
    // Upload-only probe for exact 1792x1792/90 HEVC matched pairs on Quest:
    // isolated optional WebGPU alternative to the WebGL2 texImage2D arm.
    // Imports BOTH live eye frames via importExternalTexture and draws both
    // with identity texture_external sampling in ONE command encoder to
    // persistent offscreen render targets, in the SAME JS task while both
    // VideoFrames are live (caller closes them afterwards). Counts ONLY on
    // successful submit return, else fail clearly (counter + first error, no
    // throw so the scored present2D path below still runs). No per-frame
    // pipeline/big-texture alloc, no display, no pixel/texture readback, no
    // copyTo, no sync/fence wait; latency is synchronous issue time only
    // (performance.now around the single submit), bounded VEC_CAP vector for
    // p95. Never touches XR compositor/session; no zero-copy or parity
    // claims (import may copy internally; shader color not gated).
    if (this.mode !== "noxr" || !this.noxrWebGpuActive || !this.running) return;
    const t0 = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    try {
      if (!this.wgpuReady || !this.wgpuProbe)
        throw new Error(this.wgpuUnsupportedReason || "no-XR WebGPU unavailable");
      this.wgpuProbe.submitPair(pair.L, pair.R);
      this.wgpuPairs++;
      const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
      this.wgpuTimes.push(now - t0);
      if (this.wgpuTimes.length > VEC_CAP) this.wgpuTimes.shift();
      // Sync async-only diagnostics (property reads, never awaited/blocking).
      this.wgpuValidationErrors = this.wgpuProbe.validationErrors;
      this.wgpuLost = this.wgpuProbe.lostCount;
    } catch (e) {
      this.wgpuFail++;
      if (!this.wgpuErrorFirst) this.wgpuErrorFirst = String((e && e.message) || e);
    }
  }

  present2D(pair) {
    // Scored no-XR present: draw the EXACT pair (closure still owned by retainPair).
    // Explicit scorer window: noxrHz (pair rate over trailing window) is the
    // fixture score — NOT native XR timing (no compositor/decoder/radio here).
    for (const [eye, f] of [
      [0, pair.L],
      [1, pair.R],
    ]) {
      const c = this.noxrCanvas?.[eye];
      if (c) {
        try {
          const ctx = c.getContext("2d");
          if (f._topDown) {
            ctx.drawImage(f, 0, 0, c.width, c.height);
          } else {
            ctx.save();
            ctx.translate(0, c.height);
            ctx.scale(1, -1);
            ctx.drawImage(f, 0, 0, c.width, c.height);
            ctx.restore();
          }
        } catch {
          /* noop */
        }
        this["_shown" + eye] = f._poseSeq;
      }
    }
  }

  xrRafHz() {
    return this.rafTimes.hz();
  }

  metricsSummary() {
    const q = (a, p) => {
      if (!a.length) return 0;
      const s = [...a].sort((x, y) => x - y);
      return s[Math.min(s.length - 1, Math.floor(p * s.length))];
    };
    const drawHz = this.drawTimes.hz();
    const nowMs = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    return {
      paired: this.pairedCount,
      submitted: this.submittedPairs,
      freshUploads: this.freshUploads,
      preservedQueuedPairs: this.preservedQueuedPairs, // >60ms fronts kept by shouldKeepQueuedPair/Triple
      queueOverflowDrops: this.queueOverflowDrops | 0, // retainPair oldest-pending evictions when slots full
      pacedRepeats: this.pacedRepeats,
      stillBurstDraws: this.stillBurstDraws,
      queueAgeShedDrops: this.queueAgeShedDrops | 0, // stale or motion-incompatible draw fronts
      standingQueueDrops: this.standingQueueDrops, // pairs skipped because the queue never drained
      reprojectDraws: this.reprojectDraws,
      appDrawHz: drawHz, // actual app draw cadence, distinct from RAF
      decodedL: this.decodedCount[0],
      decodedR: this.decodedCount[1],
      // Per-eye stereo-stall telemetry (scalars only, no image/mic data).
      // eyeDecodedAgeMs: ms since the latest decoded OUTPUT per eye on the
      // local clock (0 = none yet this session). Presented IDs are the last
      // source pair submitted to the app draw path per eye — NOT a
      // compositor/display vsync claim.
      eyeDecodedAgeMs: [
        eyeDecodedAgeMs(this.eyeDecodedAtMs[0], nowMs),
        eyeDecodedAgeMs(this.eyeDecodedAtMs[1], nowMs),
      ],
      eyeDecodedPoseSeq: [this.eyeDecodedPoseSeq[0], this.eyeDecodedPoseSeq[1]],
      eyeDecodedSampleMs: [this.eyeDecodedSampleMs[0], this.eyeDecodedSampleMs[1]],
      eyePresentedPoseSeq: [this.eyePresentedPoseSeq[0], this.eyePresentedPoseSeq[1]],
      eyePresentedSampleMs: [this.eyePresentedSampleMs[0], this.eyePresentedSampleMs[1]],
      orphanOutputs: this.orphanOutputs,
      reconfigures: this.reconfigs,
      decodeWorker: !!this.decodeWorker, // Ratchet #40: dedicated worker active (false = main-thread fallback)
      decodeWorkerFailed: this._workerFailed,
      laterEyeGapP95Ms: q(this.laterEyeGaps, 0.95),
      ingressStallsOver30ms: this.ingressStalls,
      rttP95Ms: q(this.rtts, 0.95),
      rttN: this.rtts.length,
      rttAttempted: this.rttAttempted,
      rttSkipped: this.rttSkipped,
      rttSent: this.rttSent,
      rttRejected: this.rttRejected,
      rttEchoes: this.rttEchoes,
      rttEvicted: this.rttEvicted,
      micSent: this.micSent, // admitted mic datagrams (in-order, backpressure-immune)
      micRejected: this.micRejected,
      micDropped: this.micDropped, // local mic drops (in-flight cap / no transport)
      micInflight: this._micInflight, // current pending mic writes (bounded MIC_INFLIGHT_CAP)
      fastSubmitIndex: this.fastSubmitIndex,
      rttReady: this.rttReady,
      rttReadyWaited: this.rttReadyWaited,
      rttReadyTimedOut: this.rttReadyTimedOut,
      rttReadyWaitMaxMs: this.rttReadyWaitMaxMs,
      pendingPingN: this.pingAt.size,
      inflight: this.inflight,
      needKey: this.asm.needKey,
      needKeySince: this.asm.needKeySince,
      droppedDep: this.asm.droppedDep,
      expiredDrops: this.asm.expiredDrops,
      mismatchRefused: this.asm.mismatchRefused,
      supersededClosed: this.asm.slots[0].superseded + this.asm.slots[1].superseded,
      drawErrors: this.drawErrors,
      decoderErrors: this.decoderErrors,
      drawErrorFirst: this.drawErrorFirst,
      outOfRange: this.outOfRange,
      xrRafHz: this.xrRafHz(), // exact-90 readback on device; 0 until XR RAF runs
      noxrHz: this.noxrHz, // fixture scorer window only, never native timing
      noxrGlUpload: this.noxrGlUpload, // exact opt-in flag (?noxrGlUpload=1); false = untouched default
      glUploadPairs: this.glUploadPairs, // verified upload-only pairs (one getError each)
      glUploadFail: this.glUploadFail,
      glUploadErrorFirst: this.glUploadErrorFirst,
      glUploadN: this.glUploadTimes.length,
      glUploadP95Ms: q(this.glUploadTimes, 0.95), // synchronous issue only, not decode/copy/VSYNC
      glRenderer: this.glRenderer, // adapter string census only, not a hardware claim
      glVendor: this.glVendor,
      noxrWebGpu: this.noxrWebGpu, // exact opt-in flag (?noxrWebGpu=1); false = untouched default
      noxrWebGpuActive: !!this.noxrWebGpuActive, // noxr-only AND GL flag absent (never stacked)
      wgpuPairs: this.wgpuPairs, // verified upload-only pairs (one submit each)
      wgpuFail: this.wgpuFail,
      wgpuErrorFirst: this.wgpuErrorFirst,
      wgpuN: this.wgpuTimes.length,
      wgpuP95Ms: q(this.wgpuTimes, 0.95), // synchronous issue only, not decode/copy/VSYNC
      wgpuReady: this.wgpuReady,
      wgpuAdapter: this.wgpuAdapter, // adapter census string only, not a hardware claim
      wgpuInitMs: this.wgpuInitMs,
      wgpuValidationErrors: this.wgpuProbe ? this.wgpuProbe.validationErrors : this.wgpuValidationErrors,
      wgpuLost: this.wgpuProbe ? this.wgpuProbe.lostCount : this.wgpuLost,
      wgpuUnsupportedReason: this.wgpuUnsupportedReason,
      ringRows: this.ring.n,
      submitRows: this.submitRing.n,
      layerWidth: this.layerWidth,
      layerHeight: this.layerHeight,
      layerScaleFactor: this.layerScaleFactor,
      sharpen: this.sharpen,
      texWidth: this.texDims[0][0],
      texHeight: this.texDims[0][1],
      locomotor: this.locomotor
        ? {
            x: Number(this.locomotor.rigX.toFixed(2)),
            z: Number(this.locomotor.rigZ.toFixed(2)),
            yawDeg: Math.round((this.locomotor.rigYaw * 180) / Math.PI),
            turnMode: this.locomotor.turnMode,
            floorLocked: this.locomotor.floorLocked,
          }
        : null,
      audio: this.audio ? this.audio.summary() : null,
      hapticsPlayed: this.hapticsPlayed,
      feedbackSent: this.feedbackSent,
    };
  }

  // Export ONLY after stop: fixed numeric rows, no per-frame I/O in hot path.
  exportRing() {
    if (this.running) throw new Error("export only after stop");
    return JSON.stringify({
      ...this.ring.export(),
      receiptBasis: "complete-au-fin",
      timeOriginMs: performance.timeOrigin,
      submits: this.submitRing.export(),
      metrics: this.metricsSummary(),
    });
  }

  async stop(reason = "stopped") {
    // Intentional stop: latch BEFORE the first await. The XR 'end' listener
    // and any in-flight transport closed handler check this latch so stop()
    // is never re-entered and the generation never double-bumps.
    this._stopping = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._transportGen++; // stale transport.closed handler from this run
    if (!this.running && this.gen !== 0 && !this.xrSession && !this.transport) return;
    this.gen++;
    this.running = false;
    if (this.hudTimer) {
      clearInterval(this.hudTimer);
      this.hudTimer = null;
    }
    try {
      await this.audio?.stop();
    } catch {
      /* noop */
    }
    const s = this.xrSession;
    this.xrSession = null;
    try {
      await s?.end();
    } catch {
      /* noop */
    }
    ignoreStreamOp(() => this.uniReader?.cancel?.());
    ignoreStreamOp(() => this.uniReader?.releaseLock?.());
    ignoreStreamOp(() => this.dgReader?.cancel?.());
    ignoreStreamOp(() => this.dgReader?.releaseLock?.());
    ignoreStreamOp(() => this.dgWriter?.releaseLock?.());
    this.uniReader = this.dgReader = this.dgWriter = null;
    for (const d of this.decoders)
      try {
        d?.close();
      } catch {
        /* noop */
      }
    this.decoders = [null, null];
    // Ratchet #40: reset + terminate the decode worker cleanly (a later
    // start() lazily creates a fresh worker under the new generation).
    try {
      this.decodeWorker?.postMessage({ type: "reset" });
    } catch {
      /* noop */
    }
    try {
      this.decodeWorker?.terminate();
    } catch {
      /* noop */
    }
    this.decodeWorker = null;
    this._workerGen = -1;
    this._workerRingIdx.clear();
    this.pendingDecode[0].clear();
    this.pendingDecode[1].clear();
    this.keyHvcc[0].clear();
    this.keyHvcc[1].clear();
    this.pingAt.clear();
    this._resetMicInflight(); // stale mic write settles must not touch the rebound transport
    try {
      this.transport?.close();
    } catch {
      /* noop */
    }
    this.transport = null;
    try {
      if (this.gl) {
        if (this.xrFBO) {
          this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
          this.gl.deleteFramebuffer(this.xrFBO);
        }
        if (this.hudTex) this.gl.deleteTexture(this.hudTex);
        if (this.hudQuad) this.gl.deleteBuffer(this.hudQuad);
        if (this.hudProg) this.gl.deleteProgram(this.hudProg);
        if (this.rtexRing)
          for (const slot of this.rtexRing)
            for (const tx of slot) {
              try {
                this.gl.deleteTexture(tx);
              } catch {
                /* noop */
              }
            }
        else if (this.rtex)
          for (const tx of this.rtex) {
            try {
              this.gl.deleteTexture(tx);
            } catch {
              /* noop */
            }
          }
        if (this.rvao && typeof this.gl.deleteVertexArray === "function") {
          try {
            this.gl.bindVertexArray(null);
            this.gl.deleteVertexArray(this.rvao);
          } catch {
            /* noop */
          }
        }
        if (this.rquad) {
          try {
            this.gl.deleteBuffer(this.rquad);
          } catch {
            /* noop */
          }
        }
        if (this.rprog) {
          try {
            this.gl.deleteProgram(this.rprog);
          } catch {
            /* noop */
          }
        }
      }
    } catch {
      /* noop */
    }
    this.xrFBO = null;
    this._boundXrColorTex = null; // session stop: no texture is attached any more
    this.hudTex = null;
    this.hudQuad = null;
    this.hudProg = null;
    this.hudLoc = null;
    this.rtex = null;
    this.rtexRing = null;
    this.rquad = null;
    this.rprog = null;
    this.rloc = null;
    this.rvao = null;
    this.activeTexSlot = 0;
    // Ring textures deleted above (generic loop covers all 4 slots);
    // reset per-slot bookkeeping so no stale allocation dims survive.
    this.texAllocatedRing = eyeSlots(() => [
      [0, 0],
      [0, 0],
    ]);
    this.texAllocated = this.texAllocatedRing[0];
    this.texTopDownRing = eyeSlots(() => [false, false]);
    this.texTopDown = this.texTopDownRing[0];
    this.glReady = false;
    // Upload-only arm cleanup (generation-guarded via stop's gen++ above):
    if (this.noxrGlUpload && this.glUploadReady) {
      try {
        this.gl?.getExtension?.("WEBGL_lose_context")?.loseContext();
      } catch {
        /* noop */
      }
      this.gl = null;
      this.glUploadReady = false;
    }
    // WebGPU upload-only arm teardown (generation-guarded via stop's gen++
    // above): destroy the device so a later generation never submits with a
    // stale device; never touches XR/GL session state. Default runs (flag
    // off / never ready) take no action here.
    if (this.wgpuProbe) {
      try {
        this.wgpuProbe.destroy();
      } catch {
        /* noop */
      }
      this.wgpuProbe = null;
    }
    this.wgpuReady = false;
    this.cachedPair = null;
    // Final closure audit: retained queue + slots closed exactly once.
    this.closePairQueue();
    for (const sl of this.asm.slots) {
      if (typeof sl.closeAll === "function") sl.closeAll();
      else {
        const f = sl.take();
        if (f) {
          try {
            f.close();
          } catch {
            /* noop */
          }
        }
      }
    }
    // Phase 8: notify once, after teardown is complete, so the UI can re-arm
    // Start / Resume VR. A concurrent second stop() call never double-fires.
    if (!this._stoppedNotified) {
      this._stoppedNotified = true;
      try {
        this.onStopped?.(reason);
      } catch {
        /* UI callback must never break teardown */
      }
    }
  }
}
