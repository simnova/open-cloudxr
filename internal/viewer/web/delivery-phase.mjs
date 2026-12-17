// delivery-phase.mjs — detects recurring ~0.5 s pre-upload stalls and
// predicts the next stall end. Feed observe(performance.now()) once per
// stereo pre-upload; until(now) is a ms-to-next-predicted-end probe
// (0..period, cyclic) or Infinity while unlocked. A gap-end event is a
// pre-upload gap >60 ms; true ends recur every 480..560 ms (±6 ms noise),
// with occasional skips, one spurious/early outlier, and false gaps that
// must not lock. Locking needs >=3 coherent ends fitted (loose then tight)
// to a period derived only from observed intervals; the lock expires
// 1.2 s after the last valid end. Fixed ring buffer, no per-frame
// allocation (the fit runs only on gap ends).

const GAP_MS = 60;
const MIN_PERIOD_MS = 480;
const MAX_PERIOD_MS = 560;
const EXPIRY_MS = 1200;
const LOCK_TOL_MS = 25;
const LOOSE_TOL_MS = 36;
const TIGHT_TOL_MS = 15;
const FRESH_MS = 2600;
const RING = 8;

function clampPeriod(periodMs) {
  if (periodMs < MIN_PERIOD_MS) return MIN_PERIOD_MS;
  if (periodMs > MAX_PERIOD_MS) return MAX_PERIOD_MS;
  return periodMs;
}

export class DeliveryPhase {
  constructor() {
    this._events = new Float64Array(RING);
    this.reset();
  }

  reset() {
    this._lastMs = 0;
    this._hasLast = false;
    this._locked = false;
    this._periodMs = 0;
    this._anchorMs = 0; // smoothed predicted time of the last valid slot
    this._lastValidMs = 0;
    this._eventHead = 0;
    this._eventCount = 0;
  }

  observe(nowMs) {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return;
    if (this._hasLast && nowMs < this._lastMs) {
      // Backwards clock: discard all learned state, restart from here.
      this.reset();
      this._lastMs = nowMs;
      this._hasLast = true;
      return;
    }
    const gapMs = this._hasLast ? nowMs - this._lastMs : 0;
    this._lastMs = nowMs;
    this._hasLast = true;
    if (this._locked && nowMs - this._lastValidMs > EXPIRY_MS) this._clearLock();
    if (gapMs <= GAP_MS) return;
    if (this._locked) {
      this._acceptLocked(nowMs);
    } else {
      this._pushEvent(nowMs);
      this._acquire(nowMs);
    }
  }

  until(nowMs) {
    if (nowMs === undefined) nowMs = this._hasLast ? this._lastMs : NaN;
    if (!this._locked || typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
      return Infinity;
    }
    if (nowMs - this._lastValidMs > EXPIRY_MS) {
      this._clearLock();
      return Infinity;
    }
    const periodMs = this._periodMs;
    let phaseMs = (nowMs - this._anchorMs) % periodMs;
    if (phaseMs < 0) phaseMs += periodMs;
    const outMs = periodMs - phaseMs;
    return outMs >= periodMs ? 0 : outMs;
  }

  _clearLock() {
    this._locked = false;
    this._periodMs = 0;
    this._anchorMs = 0;
    this._lastValidMs = 0;
    this._eventHead = 0;
    this._eventCount = 0;
  }

  _pushEvent(tMs) {
    if (this._eventCount < RING) {
      this._events[(this._eventHead + this._eventCount) % RING] = tMs;
      this._eventCount++;
    } else {
      this._events[this._eventHead] = tMs;
      this._eventHead = (this._eventHead + 1) % RING;
    }
  }

  _eventAt(i) {
    return this._events[(this._eventHead + i) % RING];
  }

  _acceptLocked(tMs) {
    const steps = Math.round((tMs - this._anchorMs) / this._periodMs);
    if (steps < 1) return;
    const predictedMs = this._anchorMs + steps * this._periodMs;
    const residualMs = tMs - predictedMs;
    // Spurious / early outliers keep the lock and phase untouched;
    // a skipped cycle (steps === 2) is still accepted.
    if (residualMs > LOCK_TOL_MS || residualMs < -LOCK_TOL_MS) return;
    const impliedMs = clampPeriod((tMs - this._anchorMs) / steps);
    this._periodMs += (impliedMs - this._periodMs) * 0.5;
    this._anchorMs = predictedMs + residualMs * 0.5;
    this._lastValidMs = tMs;
  }

  _acquire(nowMs) {
    const freshFromMs = nowMs - FRESH_MS;
    const n = this._eventCount;
    let bestCount = 2;
    let bestScore = Infinity;
    let bestPeriodMs = 0;
    let bestAnchorMs = 0;
    let bestLastValidMs = 0;
    for (let i = 0; i < n; i++) {
      const ei = this._eventAt(i);
      if (ei < freshFromMs) continue;
      for (let j = i + 1; j < n; j++) {
        const ej = this._eventAt(j);
        if (ej < freshFromMs) continue;
        const dtMs = ej - ei;
        if (dtMs <= 0) continue;
        for (let k = 1; k <= 2; k++) {
          const p0 = dtMs / k; // k=2 spans one skipped cycle
          if (p0 < MIN_PERIOD_MS || p0 > MAX_PERIOD_MS) continue;
          let pCount = 0, firstSlot = 0, lastSlot = 0, firstT = 0, lastT = 0;
          let countedSlot = -1e9;
          for (let m = 0; m < n; m++) {
            const e = this._eventAt(m);
            if (e < freshFromMs) continue;
            const slot = Math.round((e - ei) / p0);
            if (slot <= countedSlot) continue;
            const residualMs = e - (ei + slot * p0);
            if (residualMs > LOOSE_TOL_MS || residualMs < -LOOSE_TOL_MS) continue;
            if (pCount === 0) { firstSlot = slot; firstT = e; }
            lastSlot = slot; lastT = e; pCount++; countedSlot = slot;
          }
          if (pCount < 3 || lastSlot - firstSlot < 2) continue;
          const p1 = clampPeriod((lastT - firstT) / (lastSlot - firstSlot));
          const origin1 = firstT - firstSlot * p1;
          let tCount = 0, tFirstSlot = 0, tLastSlot = 0, tFirstT = 0, tLastT = 0;
          let sumAbsMs = 0;
          countedSlot = -1e9;
          for (let m = 0; m < n; m++) {
            const e = this._eventAt(m);
            if (e < freshFromMs) continue;
            const slot = Math.round((e - origin1) / p1);
            if (slot <= countedSlot) continue;
            const residualMs = e - (origin1 + slot * p1);
            if (residualMs > TIGHT_TOL_MS || residualMs < -TIGHT_TOL_MS) continue;
            if (tCount === 0) { tFirstSlot = slot; tFirstT = e; }
            tLastSlot = slot; tLastT = e; tCount++; countedSlot = slot;
            sumAbsMs += residualMs < 0 ? -residualMs : residualMs;
          }
          if (tCount < 3 || tLastSlot - tFirstSlot < 2) continue;
          const p2 = clampPeriod((tLastT - tFirstT) / (tLastSlot - tFirstSlot));
          const origin2 = tFirstT - tFirstSlot * p2;
          let resSumMs = 0, resCount = 0;
          countedSlot = -1e9;
          for (let m = 0; m < n; m++) {
            const e = this._eventAt(m);
            if (e < freshFromMs) continue;
            const slot = Math.round((e - origin2) / p2);
            if (slot <= countedSlot || slot < tFirstSlot || slot > tLastSlot) continue;
            const residualMs = e - (origin2 + slot * p2);
            if (residualMs > 20 || residualMs < -20) continue;
            resSumMs += residualMs; resCount++; countedSlot = slot;
          }
          const anchorMs = origin2 + tLastSlot * p2 + (resCount ? resSumMs / resCount : 0);
          if (tCount > bestCount || (tCount === bestCount && sumAbsMs < bestScore)) {
            bestCount = tCount;
            bestScore = sumAbsMs;
            bestPeriodMs = p2;
            bestAnchorMs = anchorMs;
            bestLastValidMs = tLastT;
          }
        }
      }
    }
    if (bestCount >= 3) {
      this._locked = true;
      this._periodMs = bestPeriodMs;
      this._anchorMs = bestAnchorMs;
      this._lastValidMs = bestLastValidMs;
    }
  }
}

export default DeliveryPhase;
