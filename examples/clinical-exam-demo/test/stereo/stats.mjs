export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const s = sorted;
  const rank = (p / 100) * (s.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return s[lo];
  const frac = rank - lo;
  return s[lo] + (s[hi] - s[lo]) * frac;
}

export function summarize(values) {
  const xs = (Array.isArray(values) ? values : [])
    .filter((v) => Number.isFinite(v));
  if (!xs.length) {
    return { n: 0, mean: null, min: null, max: null, p50: null, p95: null, stddev: null };
  }
  const sorted = [...xs].sort((a, b) => a - b);
  const n = sorted.length;
  const sum = sorted.reduce((a, b) => a + b, 0);
  const mean = sum / n;
  let variance = 0;
  for (const v of sorted) variance += (v - mean) * (v - mean);
  variance /= n;
  return {
    n,
    mean,
    min: sorted[0],
    max: sorted[n - 1],
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    stddev: Math.sqrt(variance),
  };
}
