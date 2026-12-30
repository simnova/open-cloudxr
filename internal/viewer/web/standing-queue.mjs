// Finds pairs that wait in the queue without ever being needed. A burst after a
// late delivery drains by itself when the scene is slower than the display. When both
// run at the same rate it never does, and every picture stays late by the queue's
// length. The smallest length seen over a window is the part no late pair used.
const WINDOW_MS = 500;

export class StandingQueue {
  constructor() {
    this.reset();
  }

  reset() {
    this._since = Number.NaN;
    this._min = Infinity;
  }

  /** Call once per draw with the pairs ready to draw; returns how many of the oldest to skip. */
  excess(length, nowMs) {
    if (!(nowMs - this._since <= WINDOW_MS)) {
      const extra = nowMs - this._since < 2 * WINDOW_MS ? this._min - 1 : 0;
      this._since = nowMs;
      this._min = Infinity;
      if (extra > 0) return Math.min(extra, length - 1);
    }
    this._min = Math.min(this._min, length);
    return 0;
  }
}
