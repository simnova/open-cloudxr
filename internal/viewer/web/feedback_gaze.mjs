// feedback_gaze.mjs — JS mirror of 48-byte feedback gaze trailer (bytes 36..47).
// 100% backward-compatible with OPENCLOUDXR-v1 feedback.mjs (bytes 0..35 untouched).

export const FEEDBACK_SIZE = 48;
export const FEEDBACK_VERSION = 1;

export const FOV_TIER_OFF = 0;
export const FOV_TIER_ADAPTIVE_FIXED = 1;
export const FOV_TIER_EYE_TRACKED = 2;

export const GAZE_FLAG_TRACKER_PRESENT = 1 << 0;
export const GAZE_FLAG_VALID = 1 << 1;
export const GAZE_FLAG_SACCADE = 1 << 2;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export function encodeGazeTrailer(pkt, g) {
  if (!(pkt instanceof Uint8Array) || pkt.length !== FEEDBACK_SIZE) {
    throw new Error(`feedback: datagram must be 48 bytes (got ${pkt?.length})`);
  }
  if (pkt[35] !== FEEDBACK_VERSION) {
    throw new Error(`feedback: version must be 1 (got ${pkt[35]})`);
  }
  const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
  const gx = Math.round((clamp(g.gazeU, 0, 1) - 0.5) * 20000);
  const gy = Math.round((clamp(g.gazeV, 0, 1) - 0.5) * 20000);
  const conf = Math.round(clamp(g.gazeConfidence, 0, 1) * 10000);
  const kx = Math.round(clamp(g.foveationK, 0, 1.5) * 1000);
  dv.setInt16(36, gx, true);
  dv.setInt16(38, gy, true);
  dv.setUint16(40, conf, true);
  dv.setUint16(42, kx, true);
  dv.setUint8(44, g.tier & 0xff);
  dv.setUint8(45, g.flags & 0xff);
  dv.setUint16(46, 0, true);
  return pkt;
}

export function decodeGazeTrailer(pkt) {
  if (!(pkt instanceof Uint8Array) || pkt.length !== FEEDBACK_SIZE) {
    throw new Error(`feedback: datagram must be 48 bytes (got ${pkt?.length})`);
  }
  if (pkt[35] !== FEEDBACK_VERSION) {
    throw new Error(`feedback: version must be 1 (got ${pkt[35]})`);
  }
  const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
  const gx = dv.getInt16(36, true);
  const gy = dv.getInt16(38, true);
  const conf = dv.getUint16(40, true);
  const kx = dv.getUint16(42, true);
  return {
    gazeU: clamp(0.5 + gx / 20000, 0, 1),
    gazeV: clamp(0.5 + gy / 20000, 0, 1),
    gazeConfidence: clamp(conf / 10000, 0, 1),
    foveationK: clamp(kx / 1000, 0, 1.5),
    tier: dv.getUint8(44),
    flags: dv.getUint8(45),
  };
}
