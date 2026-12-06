// Pure-JS zero-dependency ISO/IEC 18004 QR Code SVG generator.
// Byte mode (0100), Error Correction Level L, Versions 1..10 (up to 271 UTF-8 bytes).

// Version table for ECC Level L: [totalCodewords, dataCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignCenters]
const VERSIONS = [
  null,
  [26, 19, 7, 1, 19, 0, 0, []],
  [44, 34, 10, 1, 34, 0, 0, [6, 18]],
  [70, 55, 15, 1, 55, 0, 0, [6, 22]],
  [100, 80, 20, 1, 80, 0, 0, [6, 26]],
  [134, 108, 26, 1, 108, 0, 0, [6, 30]],
  [172, 136, 18, 2, 68, 0, 0, [6, 34]],
  [196, 156, 20, 2, 78, 0, 0, [6, 22, 38]],
  [242, 194, 24, 2, 97, 0, 0, [6, 24, 42]],
  [292, 232, 30, 2, 116, 0, 0, [6, 26, 46]],
  [346, 274, 18, 2, 68, 2, 69, [6, 28, 50]],
];

// GF(256) exp/log tables with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecLen) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecLen; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeECC(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

export function formatInfoBitsL(mask) {
  // ECC Level L = 01, 5-bit payload = (0b01 << 3) | (mask & 7)
  const data = (0b01 << 3) | (mask & 7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

export function versionInfoBits(ver) {
  let rem = ver << 12;
  for (let i = 17; i >= 12; i--) {
    if (rem & (1 << i)) rem ^= 0x1f25 << (i - 12);
  }
  return (ver << 12) | rem;
}

function pickVersion(byteLen) {
  for (let v = 1; v < VERSIONS.length; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const dataBits = VERSIONS[v][1] * 8;
    if (4 + countBits + byteLen * 8 <= dataBits) return v;
  }
  throw new Error(`qr: payload too long (${byteLen} bytes, max 271)`);
}

function encodeCodewords(bytes, ver) {
  const [, dataCW, ecLen, g1B, g1D, g2B, g2D] = VERSIONS[ver];
  const bits = [];
  const pushBits = (val, n) => {
    for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = dataCW * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const raw = new Uint8Array(dataCW);
  let p = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    raw[p++] = v;
  }
  let padFlip = 0;
  while (p < dataCW) {
    raw[p++] = padFlip ? 0x11 : 0xec;
    padFlip ^= 1;
  }

  // Split into RS blocks & interleave data + ECC
  const dataBlocks = [];
  const ecBlocks = [];
  let off = 0;
  for (let i = 0; i < g1B; i++) {
    const blk = raw.subarray(off, off + g1D);
    off += g1D;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeECC(blk, ecLen));
  }
  for (let i = 0; i < g2B; i++) {
    const blk = raw.subarray(off, off + g2D);
    off += g2D;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeECC(blk, ecLen));
  }

  const out = [];
  const maxDataLen = Math.max(g1D, g2D);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const ec of ecBlocks) out.push(ec[i]);
  }
  return Uint8Array.from(out);
}

function maskCond(mask, r, c) {
  switch (mask) {
    case 0: return ((r + c) & 1) === 0;
    case 1: return (r & 1) === 0;
    case 2: return (c % 3) === 0;
    case 3: return ((r + c) % 3) === 0;
    case 4: return (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
    case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
    case 6: return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
    case 7: return ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0;
    default: return false;
  }
}

function penaltyScore(grid, n) {
  let score = 0;
  // Rule 1: 5+ consecutive same-color modules in rows & cols
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r * n + c] === grid[r * n + c - 1]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r * n + c] === grid[(r - 1) * n + c]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r * n + c];
      if (v === grid[r * n + c + 1] && v === grid[(r + 1) * n + c] && v === grid[(r + 1) * n + c + 1]) {
        score += 3;
      }
    }
  }
  // Rule 3: finder-like 1:1:3:1:1 patterns
  const matchPat = (arr, i) => {
    const a = arr[i], b = arr[i + 1], c = arr[i + 2], d = arr[i + 3], e = arr[i + 4], f = arr[i + 5], g = arr[i + 6];
    const h = arr[i + 7], j = arr[i + 8], k = arr[i + 9], l = arr[i + 10];
    return (a && !b && c && d && e && !f && g && !h && !j && !k && !l) ||
           (!a && !b && !c && !d && e && !f && g && h && j && !k && l);
  };
  const line = new Uint8Array(n);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) line[c] = grid[r * n + c];
    for (let c = 0; c <= n - 11; c++) if (matchPat(line, c)) score += 40;
  }
  for (let c = 0; c < n; c++) {
    for (let r = 0; r < n; r++) line[r] = grid[r * n + c];
    for (let r = 0; r <= n - 11; r++) if (matchPat(line, r)) score += 40;
  }
  // Rule 4: dark ratio balance
  let dark = 0;
  for (let i = 0; i < n * n; i++) if (grid[i]) dark++;
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function buildQRMatrix(text) {
  const bytes = new TextEncoder().encode(String(text));
  const ver = pickVersion(bytes.length);
  const n = ver * 4 + 17;
  const codewords = encodeCodewords(bytes, ver);

  const base = new Uint8Array(n * n);
  const isFunc = new Uint8Array(n * n);
  const setFunc = (r, c, val) => {
    if (r < 0 || r >= n || c < 0 || c >= n) return;
    base[r * n + c] = val ? 1 : 0;
    isFunc[r * n + c] = 1;
  };

  // Finder patterns + 1-module separators
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFunc(r, c, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, (i & 1) === 0);
    setFunc(i, 6, (i & 1) === 0);
  }

  // Alignment patterns
  const centers = VERSIONS[ver][7];
  for (const cr of centers) {
    for (const cc of centers) {
      if ((cr <= 8 && cc <= 8) || (cr <= 8 && cc >= n - 9) || (cr >= n - 9 && cc <= 8)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info areas + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { setFunc(8, i, 0); setFunc(i, 8, 0); }
  }
  for (let i = n - 8; i < n; i++) { setFunc(8, i, 0); setFunc(i, 8, 0); }
  setFunc(n - 8, 8, 1); // mandatory dark module

  // Version info (versions 7..10)
  if (ver >= 7) {
    const vBits = versionInfoBits(ver);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >>> i) & 1;
      const a = Math.floor(i / 3), b = n - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Zigzag place data+ECC bits (MSB first)
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip vertical timing column
    for (let step = 0; step < n; step++) {
      const r = upward ? (n - 1 - step) : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r * n + c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        base[r * n + c] = bit;
      }
    }
    upward = !upward;
  }

  const placeFormat = (grid, mask) => {
    const bits = formatInfoBitsL(mask);
    // Copy 1 (around top-left)
    const coords1 = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const bit = (bits >>> (14 - i)) & 1;
      const [r, c] = coords1[i];
      grid[r * n + c] = bit;
    }
    // Copy 2 (bottom-left + top-right)
    for (let i = 0; i < 7; i++) {
      grid[(n - 1 - i) * n + 8] = (bits >>> (14 - i)) & 1;
    }
    for (let i = 7; i < 15; i++) {
      grid[8 * n + (n - 15 + i)] = (bits >>> (14 - i)) & 1;
    }
  };

  // Pick optimal mask 0..7
  let bestGrid = null;
  let bestScore = Infinity;
  let bestMask = 0;
  for (let mask = 0; mask < 8; mask++) {
    const g = base.slice();
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!isFunc[r * n + c] && maskCond(mask, r, c)) {
          g[r * n + c] ^= 1;
        }
      }
    }
    placeFormat(g, mask);
    const sc = penaltyScore(g, n);
    if (sc < bestScore) {
      bestScore = sc;
      bestGrid = g;
      bestMask = mask;
    }
  }
  return { version: ver, size: n, mask: bestMask, modules: bestGrid };
}

export function renderQRSVG(text, opts = {}) {
  const quiet = opts.quiet ?? 4;
  const px = opts.size ?? 176;
  const { size, modules, version } = buildQRMatrix(text);
  const full = size + quiet * 2;
  let d = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r * size + c]) {
        d += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" role="img" aria-label="QR code v${version}"><rect width="${full}" height="${full}" fill="#ffffff"/><path d="${d}" fill="#0b0e14"/></svg>`;
}
