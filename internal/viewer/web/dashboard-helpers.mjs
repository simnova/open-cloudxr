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

// ltrBadge maps LTR health to badge text + tone ('good' | 'warn' | 'bad').
// Primary input is the server-computed ltrHealth string (mirroring
// wifiHealth); ltrEnabled/ltrUsable booleans are the fallback. Unlike
// wifiBadge -- whose server always emits a hysteresis-backed healthy
// default -- there is no healthy default to assume for opt-in LTR, so
// unknown/missing health is amber 'Unknown', never a false green.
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
    return { text: 'LTR: Off', level: 'warn' };
  }
  if (['unavailable', 'unsupported'].includes(health)) {
    return { text: 'LTR: Unavailable', level: 'bad' };
  }
  if (['failed', 'failure', 'error', 'down', 'broken', 'lost', 'critical'].includes(health)) {
    return { text: 'LTR: Failed', level: 'bad' };
  }
  // Healthy requires an uncontradicted true: an explicit false on either
  // boolean (disabled opt-in, or capability no longer usable) wins.
  const explicitlyOff = s.ltrEnabled === false || s.ltrUsable === false;
  if ((s.ltrEnabled === true || s.ltrUsable === true) && !explicitlyOff) {
    return { text: 'LTR: Healthy', level: 'good' };
  }
  if (explicitlyOff) {
    return { text: 'LTR: Off', level: 'warn' };
  }
  return { text: 'LTR: Unknown', level: 'warn' };
}

// streamHealthBadge maps stream health to badge text + tone
// ('good' | 'warn' | 'bad'). Primary input is the server-computed
// streamHealth string (mirroring wifiHealth/ltrHealth); when it is
// absent or unrecognized, corroborating signals already present in
// /api/status (connected, controllerState, eyeWaitingKey) are used.
// Unknown health is amber 'Unknown', never a false green (see ltrBadge).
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
  if (controllerState === 'linkdown' || s.connected === false) {
    return { text: 'Stream: Down', level: 'bad' };
  }
  const waitingForKeyframe = Array.isArray(s.eyeWaitingKey) && s.eyeWaitingKey.some((v) => v === true);
  if (controllerState === 'warmup' || controllerState === 'bootprobe' || controllerState === 'recovery' || waitingForKeyframe) {
    return { text: 'Stream: Waiting', level: 'warn' };
  }
  return { text: 'Stream: Unknown', level: 'warn' };
}
