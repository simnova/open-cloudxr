// dashboard-helpers.mjs -- pure, DOM-free presentation helpers for the
// clinician dashboard badges. Extracted so `node --test` can cover them.

// formatUptime renders whole seconds as MM:SS (or H:MM:SS past an hour).
export function formatUptime(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// authBadgeText summarizes TLS trust + credential source from /api/status.
export function authBadgeText(status) {
  const tls = status && status.caTrusted ? 'CA TLS' : 'Self-signed';
  const mode = (status && status.authMode) || 'none';
  return `${tls} + ${mode === 'none' ? 'open' : mode}`;
}

// wifiBadge maps wifiHealth to badge text + tone class ('good' | 'warn').
export function wifiBadge(status) {
  const congested = !!status && status.wifiHealth === 'congested';
  return congested
    ? { text: 'Wi-Fi: Congested', level: 'warn' }
    : { text: 'Wi-Fi: Healthy', level: 'good' };
}

// Object inputs only: junk status values degrade to "unknown" below
// instead of throwing (same defensive posture as wifiBadge/authBadgeText).
function badgeStatus(status) {
  return status && typeof status === 'object' ? status : {};
}

// Health strings are case/whitespace/separator-insensitive, so server
// values like 'LINK_DOWN', 'waiting-for-keyframe' and ' Healthy ' agree.
function normalizeHealth(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s_-]+/g, '') : '';
}

// healthSummaryOf returns the nested Go healthSummary object only when
// it is a non-array object; any other shape (older server, junk) yields
// null so the badges keep their pre-healthSummary behavior.
function healthSummaryOf(s) {
  const hs = s.healthSummary;
  return hs && typeof hs === 'object' && !Array.isArray(hs) ? hs : null;
}

// healthCounter reads a Go uint64 counter defensively: only a finite
// positive number counts, everything else (missing, strings, NaN) is 0
// so junk can never manufacture a false green.
function healthCounter(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

// Prototype-safe own-property check. The ES2022 hasOwn static throws on
// Safari <15.4, which would land in poll()'s catch-all and freeze the
// dashboard; this equivalent works everywhere and, unlike `in`, does
// not consult the prototype chain ('constructor', '__proto__', ...).
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// Clinician-friendly labels for the fixed Go HealthReason* codes
// (internal/transport/health_summary.go). Codes not in this map -- which
// only a hand-built or hostile summary could carry -- are never echoed
// back; they fall back to the generic safe label below instead.
export const HEALTH_REASON_LABELS = Object.freeze({
  wifi_congested: 'Wi-Fi congested',
  wifi_unknown: 'Wi-Fi status unknown',
  frame_drop_degraded: 'Frame drops degraded',
  frame_drop_critical: 'Frame drops critical',
  ltr_fallback_degraded: 'LTR fallback degraded',
  ltr_fallback_critical: 'LTR fallback critical',
  ltr_recovery_unacknowledged: 'LTR recovery unacknowledged',
});

const HEALTH_UNKNOWN_REASON_LABEL = 'Transport warning';

// formatHealthTierBadge maps the nested Go healthSummary (Cycle 2B) to a
// display-ready tier badge: { tier, label, tone, reasons, summaryText }.
// Tier is normalized like Go's formatHealthTier (trim/lowercase, and
// separator-insensitive via normalizeHealth) but an absent/unrecognized
// tier is 'unknown'/'muted', never a false green -- mirroring ltrBadge.
// reasons are clinician labels (see HEALTH_REASON_LABELS) in server
// order, de-duplicated; unknown codes collapse to one generic
// 'Transport warning' so arbitrary untrusted strings are never echoed.
// A disconnected status (connected === false) gates the pill to the
// muted 'Health: Offline' state, mirroring streamHealthBadge: Go
// computes a 'healthy' tier from zero lifetime counters even with no
// headset, and that must never render green next to 'Stream: Down'.
// Reason labels (if any) are still surfaced in the summary text.
export function formatHealthTierBadge(status) {
  const s = badgeStatus(status);
  const summary = healthSummaryOf(s);
  const rawTier = summary ? normalizeHealth(summary.tier) : '';
  const tier =
    rawTier === 'healthy' || rawTier === 'degraded' || rawTier === 'critical' ? rawTier : 'unknown';
  const label =
    tier === 'healthy'
      ? 'Health: Healthy'
      : tier === 'degraded'
        ? 'Health: Degraded'
        : tier === 'critical'
          ? 'Health: Critical'
          : 'Health: Unknown';
  const tone = tier === 'healthy' ? 'ok' : tier === 'degraded' ? 'warn' : tier === 'critical' ? 'bad' : 'muted';
  const reasons = [];
  if (summary && Array.isArray(summary.reasons)) {
    for (const reason of summary.reasons) {
      if (typeof reason !== 'string') continue;
      const code = reason.trim().toLowerCase();
      if (!code) continue;
      const text = hasOwn(HEALTH_REASON_LABELS, code)
        ? HEALTH_REASON_LABELS[code]
        : HEALTH_UNKNOWN_REASON_LABEL;
      if (!reasons.includes(text)) reasons.push(text);
    }
  }
  if (s.connected === false) {
    const offlineDetail = reasons.length ? reasons.join('; ') : 'no headset connected';
    return {
      tier: 'unknown',
      label: 'Health: Offline',
      tone: 'muted',
      reasons,
      summaryText: `Health: Offline — ${offlineDetail}`,
    };
  }
  const detail = reasons.length
    ? reasons.join('; ')
    : tier === 'healthy'
      ? 'no transport warnings'
      : tier === 'degraded'
        ? 'transport warning'
        : tier === 'critical'
          ? 'critical transport warning'
          : 'transport health unknown';
  return { tier, label, tone, reasons, summaryText: `${label} — ${detail}` };
}

// healthReasonSet collects the summary's reason codes normalized the way
// Go's normalizeHealthReason does (trim + lowercase); non-string entries
// and a missing/non-array reasons field simply yield an empty set.
function healthReasonSet(summary) {
  const reasons = new Set();
  if (Array.isArray(summary.reasons)) {
    for (const reason of summary.reasons) {
      if (typeof reason === 'string') reasons.add(reason.trim().toLowerCase());
    }
  }
  return reasons;
}

// ltrBadge maps LTR health to badge text + tone
// ('good' | 'warn' | 'bad' | 'muted'). Primary input is the
// server-computed ltrHealth string (mirroring wifiHealth). When that is
// absent/unrecognized, the real ltrEnabled/ltrUsable booleans emitted in
// StatusSnapshot decide the disabled state first -- an explicit false
// (opt-in disabled, or capability no longer usable) renders muted
// 'LTR: Off' ahead of the nested Go healthSummary (Cycle 2B), whose
// lifetime counters may be stale from before LTR was turned off. The
// healthSummary reason codes and counters are consulted next -- its LTR
// reason codes and counters are live evidence, richer than the
// ltrEnabled/ltrUsable boolean fallback, which itself falls back to
// amber 'Unknown'. Unlike wifiBadge -- whose server always emits a
// hysteresis-backed healthy default -- there is no healthy default to
// assume for opt-in LTR, so unknown/missing health is amber 'Unknown',
// never a false green.
export function ltrBadge(status) {
  const s = badgeStatus(status);
  const health = normalizeHealth(s.ltrHealth);
  if (['healthy', 'ok', 'good', 'active', 'usable', 'ready', 'enabled', 'on', 'live'].includes(health)) {
    return { text: 'LTR: Healthy', level: 'good' };
  }
  if (['degraded', 'congested', 'impaired', 'stale', 'stalled', 'waiting', 'recovering', 'refreshing'].includes(health)) {
    return { text: 'LTR: Degraded', level: 'warn' };
  }
  if (['disabled', 'off', 'none'].includes(health)) {
    return { text: 'LTR: Off', level: 'muted' };
  }
  if (['unavailable', 'unsupported'].includes(health)) {
    return { text: 'LTR: Unavailable', level: 'bad' };
  }
  if (['failed', 'failure', 'error', 'down', 'broken', 'lost', 'critical'].includes(health)) {
    return { text: 'LTR: Failed', level: 'bad' };
  }
  // Real StatusSnapshot booleans: disabled/not-usable is a deliberate
  // operator state, not a fault -- muted 'Off', never amber 'Unknown',
  // and it outranks stale lifetime healthSummary counters above.
  const explicitlyOff = s.ltrEnabled === false || s.ltrUsable === false;
  if (explicitlyOff) {
    return { text: 'LTR: Off', level: 'muted' };
  }
  // Nested healthSummary: reason codes first (Go already vetted the
  // rates), then acknowledged activity. Zero counters return nothing
  // here, falling through to the boolean fallback/'Unknown' below so
  // idle LTR (Go's healthy zero summary) never false-greens.
  const summary = healthSummaryOf(s);
  if (summary) {
    const reasons = healthReasonSet(summary);
    if (reasons.has('ltr_fallback_critical')) {
      return { text: 'LTR: Failed', level: 'bad' };
    }
    if (reasons.has('ltr_fallback_degraded') || reasons.has('ltr_recovery_unacknowledged')) {
      return { text: 'LTR: Degraded', level: 'warn' };
    }
    const recovery = healthCounter(summary.ltrRecovery);
    const ack = healthCounter(summary.ltrAck);
    // Active recovery is green only with both halves of the evidence:
    // a recovery was actually requested (recovery > 0) and the viewer
    // acknowledged it (ack > 0). Ack-only traffic (recovery === 0,
    // ack > 0) must never false-green. Go's below-threshold fallback
    // shapes (e.g. 19/19/6 at a 24% rate, healthy with no LTR reasons)
    // still satisfy this and stay green.
    if (recovery > 0 && ack > 0) {
      return { text: 'LTR: Healthy', level: 'good' };
    }
  }
  // Enabled/usable readiness with no contradicting summary verdict is
  // healthy (idle but capable); explicitlyOff was handled above.
  if (s.ltrEnabled === true || s.ltrUsable === true) {
    return { text: 'LTR: Healthy', level: 'good' };
  }
  return { text: 'LTR: Unknown', level: 'warn' };
}

// streamHealthBadge maps stream health to badge text + tone
// ('good' | 'warn' | 'bad'). Primary input is the server-computed
// streamHealth string (mirroring wifiHealth/ltrHealth); when it is
// absent or unrecognized, corroborating signals already present in
// /api/status (connected, controllerState, eyeWaitingKey) are used,
// and only then the nested Go healthSummary tier (Cycle 2B). The
// disconnected/waiting signals deliberately outrank a 'healthy' tier:
// Go computes a healthy tier from zero counters even while no headset
// is connected, so the tier alone must never false-green a down or
// still-warming-up stream. Unknown health is amber 'Unknown', never
// a false green (see ltrBadge).
export function streamHealthBadge(status) {
  const s = badgeStatus(status);
  const health = normalizeHealth(s.streamHealth);
  if (['healthy', 'ok', 'good', 'active', 'live', 'streaming'].includes(health)) {
    return { text: 'Stream: Healthy', level: 'good' };
  }
  if (['degraded', 'congested', 'impaired', 'lagging', 'slow'].includes(health)) {
    return { text: 'Stream: Degraded', level: 'warn' };
  }
  if (['waiting', 'waitingforkeyframe', 'warmup', 'bootprobe', 'connecting', 'reconnecting', 'recovering', 'buffering'].includes(health)) {
    return { text: 'Stream: Waiting', level: 'warn' };
  }
  if (['down', 'failed', 'failure', 'error', 'disconnected', 'offline', 'stalled', 'dead', 'lost', 'broken', 'unreachable', 'critical', 'unavailable'].includes(health)) {
    return { text: 'Stream: Down', level: 'bad' };
  }
  const controllerState = normalizeHealth(s.controllerState);
  const summary = healthSummaryOf(s);
  const tier = summary ? normalizeHealth(summary.tier) : '';
  // Down is the worst signal and wins over waiting/tier alike (a
  // critical tier must not be downgraded to amber by a keyframe wait).
  if (controllerState === 'linkdown' || s.connected === false || tier === 'critical') {
    return { text: 'Stream: Down', level: 'bad' };
  }
  const waitingForKeyframe = Array.isArray(s.eyeWaitingKey) && s.eyeWaitingKey.some((v) => v === true);
  if (controllerState === 'warmup' || controllerState === 'bootprobe' || controllerState === 'recovery' || waitingForKeyframe) {
    return { text: 'Stream: Waiting', level: 'warn' };
  }
  if (tier === 'degraded') {
    return { text: 'Stream: Degraded', level: 'warn' };
  }
  if (tier === 'healthy') {
    return { text: 'Stream: Healthy', level: 'good' };
  }
  return { text: 'Stream: Unknown', level: 'warn' };
}

// --- Diagnostics export ---------------------------------------------------
// buildDiagnosticsExport assembles the clinician dashboard's Export JSON
// payload. The staleness fields are the point of the export: a file taken
// after the server/session died must not look like a live reading, so
// statusLive is true only when the caller says the latest completed poll
// succeeded AND a snapshot was actually received (status + receipt time),
// and statusReceivedAt records when that snapshot arrived. The last
// snapshot is still exported when stale -- it is the diagnostic evidence.
// fpsHistory60s keeps the legacy array-of-numbers shape, limited to
// samples from the last 60 s before exportedAt; the same window is also
// emitted as fpsHistory60sTimestamped ({ at, fps } per sample) so an
// outage gap is visible in time, not just missing samples. Secret-looking
// status keys and ?token= values in pairing URLs are stripped/redacted:
// neither a session token nor a pairing code belongs in a diagnostics
// file (the server already omits the raw token from /api/status, this is
// belt-and-braces for any snapshot shape).
export const FPS_HISTORY_WINDOW_MS = 60000;

const EXPORT_SECRET_KEYS = new Set([
  'token', 'accesstoken', 'authtoken', 'sessiontoken',
  'paircode', 'pairingcode', 'pairingtoken',
]);

function exportTimeMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function sanitizeStatusForExport(status) {
  if (!status || typeof status !== 'object') return null;
  const clean = Array.isArray(status) ? [...status] : { ...status };
  if (!Array.isArray(clean)) {
    for (const key of Object.keys(clean)) {
      if (EXPORT_SECRET_KEYS.has(key.toLowerCase())) delete clean[key];
    }
    if (Array.isArray(clean.pairingURLs)) {
      clean.pairingURLs = clean.pairingURLs.map((u) =>
        typeof u === 'string' ? u.replace(/([?&]token=)[^&#]*/gi, '$1REDACTED') : u);
    }
  }
  return clean;
}

function fpsSampleTimeMs(sample) {
  if (!sample || typeof sample !== 'object') return null;
  for (const key of ['atMs', 'timestampMs']) {
    if (typeof sample[key] === 'number' && Number.isFinite(sample[key])) return sample[key];
  }
  for (const key of ['at', 'timestamp']) {
    const ms = exportTimeMs(sample[key]);
    if (ms !== null) return ms;
  }
  return null;
}

function fpsSampleValue(sample) {
  if (!sample || typeof sample !== 'object') return null;
  const value = typeof sample.fps === 'number' ? sample.fps : sample.value;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function buildDiagnosticsExport(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const exportedAtMs = exportTimeMs(opts.exportedAt) ?? Date.now();
  const receivedMs = exportTimeMs(opts.statusReceivedAt);
  const status = sanitizeStatusForExport(opts.status);
  const statusReceivedAt = receivedMs !== null ? new Date(receivedMs).toISOString() : null;
  // Live requires a received snapshot: a stale-but-present snapshot keeps
  // its receipt time with statusLive false, and no snapshot at all can
  // never claim to be live.
  const statusLive = opts.statusLive === true && status !== null && statusReceivedAt !== null;
  const cutoff = exportedAtMs - FPS_HISTORY_WINDOW_MS;
  const rawSamples = Array.isArray(opts.fpsSamples) ? opts.fpsSamples : [];
  const samples = rawSamples
    .map((sample) => {
      const atMs = fpsSampleTimeMs(sample);
      const fps = fpsSampleValue(sample);
      return atMs !== null && fps !== null ? { atMs, fps } : null;
    })
    .filter((sample) => sample !== null && sample.atMs >= cutoff)
    .sort((a, b) => a.atMs - b.atMs);
  return {
    exportedAt: new Date(exportedAtMs).toISOString(),
    statusReceivedAt,
    statusLive,
    status,
    fpsHistory60s: samples.map((sample) => +sample.fps.toFixed(2)),
    fpsHistory60sTimestamped: samples.map((sample) => ({
      at: new Date(sample.atMs).toISOString(),
      fps: +sample.fps.toFixed(2),
    })),
  };
}

// formatMicStreamStatus maps the mic-stream fan-out counters
// (micStreamSubscribers / micStreamDroppedChunks from /api/status) to a
// compact pill: { text, level } with level 'muted' | 'ok' | 'warn'.
// Absent/zero subscribers (older servers, or no STT client attached) is
// the idle muted state; one subscriber is a singular STT client, more
// are plural -- both green 'ok' while streaming. Positive dropped-chunk
// counts append ' (1 drop)' / ' (N drops)' and warn regardless of
// subscriber count:
// slow STT consumers shedding chunks is a live-streaming problem worth
// surfacing even if the client has since disconnected. Junk
// (non-numeric, negative, NaN/Infinity) degrades to idle via
// healthCounter, never a false green.
export function formatMicStreamStatus(status) {
  const s = badgeStatus(status);
  const subscribers = Math.floor(healthCounter(s.micStreamSubscribers));
  const drops = Math.floor(healthCounter(s.micStreamDroppedChunks));
  let text;
  let level;
  if (subscribers === 0) {
    text = 'Idle';
    level = 'muted';
  } else if (subscribers === 1) {
    text = '1 STT client';
    level = 'ok';
  } else {
    text = `${subscribers} STT clients`;
    level = 'ok';
  }
  if (drops > 0) {
    text = drops === 1 ? `${text} (1 drop)` : `${text} (${drops} drops)`;
    level = 'warn';
  }
  return { text, level };
}
