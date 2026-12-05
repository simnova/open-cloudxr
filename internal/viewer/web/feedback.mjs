// feedback.mjs — Quest-side JS mirror of the OPENCLOUDXR-v1 48-byte
// little-endian feedback datagram (Grok R1 Section 3). Byte-identical wire
// encoding with Mac Go (feedback.go). No dependencies.
//
// Layout (48 bytes LE): u32 seq | u32 captureEpochPresented | u16 rttMs_x10 |
// u16 ageAtDrawMs_x10 | u16 decodeLagMs_x10 | u16 poseToSubmitMs_x10 |
// i16 yawRate_dps_x10 | i16 pitchRate_dps_x10 | u32 auBytesL | u32 auBytesR |
// u32 ltrAckToken | u8 lossFlags | u8 eyesPresented | u8 stillArtifactVote |
// u8 version(=1) | 12 reserved zero bytes.

export const FEEDBACK_SIZE = 48;
export const FEEDBACK_VERSION = 1;

export const LOSS_DECODER_ERROR = 1 << 0;
export const LOSS_GAP50 = 1 << 1;
export const LOSS_INCOMPLETE_AU = 1 << 2;
export const LOSS_BORDER_CLAMP = 1 << 3;

/**
 * Encode a feedback object into exactly 48 bytes (little-endian).
 * @param {object} fb fields: seq, captureEpochPresented, rttMsX10,
 *   ageAtDrawMsX10, decodeLagMsX10, poseToSubmitMsX10, yawRateDpsX10,
 *   pitchRateDpsX10, auBytesL, auBytesR, ltrAckToken, lossFlags,
 *   eyesPresented, stillArtifactVote, version
 * @returns {Uint8Array} 48 bytes
 */
export function encodeFeedback(fb) {
  if (fb.version !== FEEDBACK_VERSION) {
    throw new Error(`feedback: version != 1 (got ${fb.version})`);
  }
  const buf = new ArrayBuffer(FEEDBACK_SIZE);
  const dv = new DataView(buf);
  dv.setUint32(0, fb.seq >>> 0, true);
  dv.setUint32(4, fb.captureEpochPresented >>> 0, true);
  dv.setUint16(8, fb.rttMsX10, true);
  dv.setUint16(10, fb.ageAtDrawMsX10, true);
  dv.setUint16(12, fb.decodeLagMsX10, true);
  dv.setUint16(14, fb.poseToSubmitMsX10, true);
  dv.setInt16(16, fb.yawRateDpsX10, true);
  dv.setInt16(18, fb.pitchRateDpsX10, true);
  dv.setUint32(20, fb.auBytesL >>> 0, true);
  dv.setUint32(24, fb.auBytesR >>> 0, true);
  dv.setUint32(28, fb.ltrAckToken >>> 0, true);
  dv.setUint8(32, fb.lossFlags);
  dv.setUint8(33, fb.eyesPresented);
  dv.setUint8(34, fb.stillArtifactVote);
  dv.setUint8(35, fb.version);
  // bytes 36..47 stay zero (reserved)
  return new Uint8Array(buf);
}

/**
 * Decode exactly 48 bytes into a feedback object. Strict: length must be 48
 * and version must be 1. Reserved trailing bytes are ignored.
 * @param {Uint8Array} bytes
 * @returns {object}
 */
export function decodeFeedback(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== FEEDBACK_SIZE) {
    throw new Error(
      `feedback: datagram must be exactly 48 bytes (got ${bytes?.length})`,
    );
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint8(35);
  if (version !== FEEDBACK_VERSION) {
    throw new Error(`feedback: version != 1 (got ${version})`);
  }
  return {
    seq: dv.getUint32(0, true),
    captureEpochPresented: dv.getUint32(4, true),
    rttMsX10: dv.getUint16(8, true),
    ageAtDrawMsX10: dv.getUint16(10, true),
    decodeLagMsX10: dv.getUint16(12, true),
    poseToSubmitMsX10: dv.getUint16(14, true),
    yawRateDpsX10: dv.getInt16(16, true),
    pitchRateDpsX10: dv.getInt16(18, true),
    auBytesL: dv.getUint32(20, true),
    auBytesR: dv.getUint32(24, true),
    ltrAckToken: dv.getUint32(28, true),
    lossFlags: dv.getUint8(32),
    eyesPresented: dv.getUint8(33),
    stillArtifactVote: dv.getUint8(34),
    version,
  };
}
