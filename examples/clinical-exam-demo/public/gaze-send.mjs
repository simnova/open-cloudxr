// Gaze-report throttling for the basic exam page (basic.html).
//
// The server expires gaze reports older than GAZE_TTL_MS (15 s), so a
// learner who keeps looking at one actor must keep reporting that target:
// resend the current target about once a second even when it has not
// changed, like bedside.mjs does. A changed target (or an immersive flip
// when a VR session starts/ends) goes out promptly, subject to the 200 ms
// minimum between sends. `send(payload)` delivers one report and returns
// false when it could not (e.g. no room joined yet); a failed send leaves
// the state untouched so the next poll retries.
export const GAZE_SEND_MIN_INTERVAL_MS = 200;
export const GAZE_SEND_RESEND_INTERVAL_MS = 1000;

export function createGazeSender(
  send,
  { minIntervalMs = GAZE_SEND_MIN_INTERVAL_MS, resendIntervalMs = GAZE_SEND_RESEND_INTERVAL_MS } = {},
) {
  let lastSentGaze = null;
  let lastSentImmersive = null;
  let lastSendMs = null;
  return {
    // Forget the last report so the next poll sends immediately (used when
    // the page (re)joins the room).
    reset() {
      lastSentGaze = null;
      lastSentImmersive = null;
      lastSendMs = null;
    },
    // Poll once per frame with the current target; returns true iff a
    // report was delivered by this call.
    update(gazeActor, immersive, nowMs) {
      if (!Number.isFinite(nowMs)) return false;
      const target = gazeActor || "";
      const isImmersive = Boolean(immersive);
      if (lastSendMs !== null) {
        const elapsedMs = nowMs - lastSendMs;
        if (elapsedMs < minIntervalMs) return false;
        const changed = target !== lastSentGaze || isImmersive !== lastSentImmersive;
        if (!changed && elapsedMs < resendIntervalMs) return false;
      }
      if (send({ gazeActor: target, immersive: isImmersive }) === false) return false;
      lastSentGaze = target;
      lastSentImmersive = isImmersive;
      lastSendMs = nowMs;
      return true;
    },
  };
}
