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
