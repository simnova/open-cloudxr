// test/mac-mkv.mjs — dependency-free minimal Matroska writer for two
// parallel native HEVC video tracks (left/right, not side-by-side).
// One cluster per stereo pair, variable frame rate, no B-frame handling
// (callers supply access units in presentation order). FFmpeg remuxes
// the result offline; this writer only has to be a well-formed .mkv
// with an hvcC CodecPrivate per track and length-prefixed blocks.
import fs from 'node:fs';

const SEGMENT = '18538067';

function sizeBytes(n) {
  n = BigInt(n);
  for (let w = 1; w <= 8; w++) {
    if (n <= (1n << BigInt(7 * w)) - 2n) { // all-ones value is "unknown size"
      let v = n | (1n << BigInt(7 * w));
      const b = Buffer.alloc(w);
      for (let i = w - 1; i >= 0; i--) { b[i] = Number(v & 0xffn); v >>= 8n; }
      return b;
    }
  }
  throw new RangeError('element too large');
}

function el(idHex, payload) {
  return Buffer.concat([Buffer.from(idHex, 'hex'), sizeBytes(payload.length), payload]);
}

function uintBytes(v) {
  v = BigInt(v);
  if (v === 0n) return Buffer.from([0]);
  let h = v.toString(16);
  if (h.length % 2) h = '0' + h;
  return Buffer.from(h, 'hex');
}

const uintEl = (id, v) => el(id, uintBytes(v));
const strEl = (id, s) => el(id, Buffer.from(s, 'utf8'));

// HEVCDecoderConfigurationRecord: 23-byte header, then parameter-set
// arrays. Returns the NAL length size used by the access units.
function parseHvcc(buf, label) {
  if (buf.length < 23 || buf[0] !== 1) {
    throw new Error(`${label} hvcc is not an HEVC decoder configuration record`);
  }
  const lengthSize = (buf[21] & 3) + 1;
  const counts = new Map();
  let off = 23;
  for (let i = 0; i < buf[22]; i++) {
    if (off + 3 > buf.length) throw new Error(`${label} hvcc parameter-set array is truncated`);
    const type = buf[off] & 0x3f;
    const n = buf.readUInt16BE(off + 1);
    off += 3;
    counts.set(type, (counts.get(type) || 0) + n);
    for (let j = 0; j < n; j++) {
      if (off + 2 > buf.length) throw new Error(`${label} hvcc parameter set is truncated`);
      const len = buf.readUInt16BE(off);
      off += 2;
      if (len === 0 || off + len > buf.length) throw new Error(`${label} hvcc parameter set overruns record`);
      off += len;
    }
  }
  if (off !== buf.length) throw new Error(`${label} hvcc has trailing bytes`);
  for (const t of [32, 33, 34]) {
    if (!counts.get(t)) throw new Error(`${label} hvcc is missing a ${t === 32 ? 'VPS' : t === 33 ? 'SPS' : 'PPS'}`);
  }
  return lengthSize;
}

function validateAu(buf, lengthSize, label, key) {
  let off = 0;
  let nals = 0;
  let hasIrap = false;
  while (off < buf.length) {
    if (off + lengthSize > buf.length) throw new Error(`${label} au has a truncated length prefix`);
    const len = buf.readUIntBE(off, lengthSize);
    off += lengthSize;
    if (len === 0 || off + len > buf.length) throw new Error(`${label} au NAL length is out of bounds`);
    const nalType = (buf[off] >> 1) & 0x3f;
    if (nalType >= 16 && nalType <= 21) hasIrap = true;
    off += len;
    nals++;
  }
  if (nals === 0) throw new Error(`${label} au has no NAL units`);
  if (key && !hasIrap) throw new Error(`${label} keyframe au has no IRAP HEVC NAL unit (types 16..21)`);
}

function asBuffer(v) {
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  return null;
}

// Validates one eye before anything is written. `stored` is null on the
// first pair for that eye, otherwise {hvcc, lengthSize} from pair one.
function validateEye(eye, label, stored) {
  if (!eye || typeof eye !== 'object') throw new TypeError(`${label} frame must be an object`);
  if (typeof eye.key !== 'boolean') throw new TypeError(`${label} frame key must be a boolean`);
  const au = asBuffer(eye.au);
  if (!au || au.length === 0) throw new TypeError(`${label} frame au must be a non-empty Buffer`);
  const hvcc = eye.hvcc == null ? Buffer.alloc(0) : asBuffer(eye.hvcc);
  if (!hvcc) throw new TypeError(`${label} frame hvcc must be a Buffer`);
  if (!stored) {
    if (!eye.key) throw new Error(`${label} first frame must be a keyframe`);
    if (hvcc.length === 0) throw new Error(`${label} first frame must carry hvcc`);
    const lengthSize = parseHvcc(hvcc, label);
    validateAu(au, lengthSize, label, eye.key);
    return { key: eye.key, au, hvcc: Buffer.from(hvcc), lengthSize };
  }
  if (hvcc.length > 0 && !hvcc.equals(stored.hvcc)) {
    throw new Error(`${label} hvcc changed after the first frame`);
  }
  validateAu(au, stored.lengthSize, label, eye.key);
  return { key: eye.key, au };
}

export function createStereoWriter(file, width, height) {
  if (typeof file !== 'string' || file.length === 0) {
    throw new TypeError('file must be a non-empty string path');
  }
  for (const [v, name] of [[width, 'width'], [height, 'height']]) {
    if (!Number.isInteger(v) || v <= 0 || v > 0xffffffff) {
      throw new RangeError(`${name} must be a positive integer`);
    }
  }
  const fd = fs.openSync(file, 'wx'); // never overwrite an existing file

  let state = 'open'; // 'open' | 'finished' | 'aborted'
  let failed = false;
  let started = false;
  let count = 0;
  let lastMs = null;
  let stored = null; // [left, right] codec state from the first pair
  let pos = 0;
  let segSizePos = 0;
  let segStart = 0;

  function writeAll(buf) {
    let o = 0;
    while (o < buf.length) {
      const n = fs.writeSync(fd, buf, o, buf.length - o, null);
      if (n <= 0) throw new Error('short write');
      o += n;
    }
    pos += buf.length;
  }

  function trackEntry(number, name, hvcc, flagDefault) {
    const video = el('E0', Buffer.concat([uintEl('B0', width), uintEl('BA', height)]));
    return el('AE', Buffer.concat([
      uintEl('D7', number), uintEl('73C5', number), uintEl('83', 1),
      uintEl('88', flagDefault), strEl('536E', name),
      strEl('86', 'V_MPEGH/ISO/HEVC'), el('63A2', hvcc), video,
    ]));
  }

  function writeHeader() {
    const ebml = el('1A45DFA3', Buffer.concat([
      uintEl('4286', 1), uintEl('42F7', 1), uintEl('42F2', 4), uintEl('42F3', 8),
      strEl('4282', 'matroska'), uintEl('4287', 4), uintEl('4285', 2),
    ]));
    const info = el('1549A966', Buffer.concat([
      uintEl('2AD7B1', 1000000), strEl('4D80', 'mac-mkv'), strEl('5741', 'mac-mkv'),
    ]));
    const tracks = el('1654AE6B', Buffer.concat([
      trackEntry(1, 'left', stored[0].hvcc, 1),
      trackEntry(2, 'right', stored[1].hvcc, 0),
    ]));
    segSizePos = pos + ebml.length + 4;
    segStart = segSizePos + 8;
    writeAll(Buffer.concat([
      ebml, Buffer.from(SEGMENT, 'hex'),
      Buffer.from([1, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), // unknown size, patched at finish
    ]));
    writeAll(info);
    writeAll(tracks);
  }

  function pair(ms, left, right) {
    if (state !== 'open') throw new Error(`writer is ${state}`);
    if (failed) throw new Error('writer failed; abort() it');
    if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0) {
      throw new TypeError('ms must be a non-negative integer elapsed time');
    }
    if (count === 0) {
      if (ms !== 0) throw new Error('first pair must have ms=0');
    } else if (ms <= lastMs) {
      throw new Error('ms must strictly increase between pairs');
    }
    const l = validateEye(left, 'left', stored && stored[0]);
    const r = validateEye(right, 'right', stored && stored[1]);
    try {
      if (!started) {
        stored = [
          { hvcc: l.hvcc, lengthSize: l.lengthSize },
          { hvcc: r.hvcc, lengthSize: r.lengthSize },
        ];
        writeHeader();
        started = true;
      }
      const block = (track, eye) => el('A3', Buffer.concat([
        Buffer.from([0x80 | track, 0, 0, eye.key ? 0x80 : 0x00]), eye.au,
      ]));
      writeAll(el('1F43B675', Buffer.concat([uintEl('E7', ms), block(1, l), block(2, r)])));
    } catch (err) {
      failed = true;
      throw err;
    }
    count++;
    lastMs = ms;
    return count;
  }

  function finish() {
    if (state === 'finished') return count;
    if (state !== 'open') throw new Error(`writer is ${state}`);
    if (failed) throw new Error('writer failed; abort() it');
    if (count === 0) throw new Error('cannot finish: no pairs written');
    try {
      const size = pos - segStart;
      if (BigInt(size) >= (1n << 56n) - 1n) throw new RangeError('recording too large');
      const b = Buffer.alloc(8);
      b[0] = 1;
      let v = BigInt(size);
      for (let i = 7; i >= 1; i--) { b[i] = Number(v & 0xffn); v >>= 8n; }
      let o = 0;
      while (o < 8) {
        const n = fs.writeSync(fd, b, o, 8 - o, segSizePos + o);
        if (n <= 0) throw new Error('short write');
        o += n;
      }
      fs.closeSync(fd);
    } catch (err) {
      failed = true;
      throw err;
    }
    state = 'finished';
    return count;
  }

  function abort() {
    if (state !== 'open') return; // idempotent; never deletes a finished file
    state = 'aborted';
    try { fs.closeSync(fd); } catch { /* still try to remove below */ }
    fs.rmSync(file, { force: true });
  }

  return { pair, finish, abort };
}
