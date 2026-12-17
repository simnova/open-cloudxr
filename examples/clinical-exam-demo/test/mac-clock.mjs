// Align Quest movie.time() to Mac host time since firstRenderMs. Samples are
// timed with Node's clock; each page's lowest-RTT sample is extrapolated to
// the Quest sample midpoint so sequential CDP calls compare at one instant.
export async function cameraOffset(host, quest, firstRenderMs, clock = () => performance.now()) {
  const now = typeof clock === 'function' ? clock : clock?.now;
  if (typeof now !== 'function') throw Error('Invalid Node clock');
  if (!Number.isFinite(firstRenderMs) || firstRenderMs < 0) throw Error('Invalid firstRenderMs');
  if (typeof host?.evalJS !== 'function' || typeof quest?.evalJS !== 'function')
    throw Error('Invalid CDP page');
  async function sample(page, expr) {
    let best;
    for (let i = 0; i < 4; i++) {
      const start = now(), value = await page.evalJS(expr), end = now(), rtt = end - start;
      if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(value) || value < 0 || rtt < 0)
        throw Error(`Invalid clock sample for ${expr}`);
      if (!best || rtt < best.rtt) best = {value, mid: start + rtt / 2, rtt};
    }
    return best;
  }
  const hostBest = await sample(host, 'performance.now()');
  const questBest = await sample(quest, 'window.__vpMovie.time()');
  const raw = hostBest.value + (questBest.mid - hostBest.mid) - firstRenderMs - questBest.value;
  if (!Number.isFinite(raw)) throw Error('Invalid camera offset');
  return {offsetMs: Math.round(raw), uncertaintyMs: Math.round((hostBest.rtt + questBest.rtt) / 2 + 1)};
}
