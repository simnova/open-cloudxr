// test/mac-mkv.test.mjs — offline tests for the stereo HEVC Matroska
// writer in mac-mkv.mjs, using fake (structurally valid) hvcC records
// and length-prefixed access units. A minimal EBML reader below checks
// the container layout the way a demuxer would: segment size patched
// at finish, two native HEVC tracks with per-eye CodecPrivate, one
// cluster per pair at the caller's VFR timestamps, keyframe flags.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStereoWriter } from './mac-mkv.mjs';

// ---- fake HEVC frames -------------------------------------------------------
function fakeHvcc(marker = 0xa0) {
  const b = Buffer.alloc(23);
  b[0] = 1; // configurationVersion
  b[1] = 2; // profile_space/tier/profile_idc
  b[2] = 0x60;
  b[12] = 120; // general_level_idc
  b[13] = 0xf0; b[15] = 0xfc; b[16] = 0xf1; b[17] = 0xf8; b[18] = 0xf8;
  b[21] = 0x0f; // numTemporalLayers=1, temporalIdNested=1, lengthSizeMinusOne=3
  b[22] = 3;
  const parts = [b];
  for (const type of [32, 33, 34]) { // VPS, SPS, PPS
    const nal = Buffer.from([(type << 1) & 0xff, 1, type, marker]);
    const h = Buffer.alloc(5);
    h[0] = 0x80 | type;
    h.writeUInt16BE(1, 1);
    h.writeUInt16BE(nal.length, 3);
    parts.push(h, nal);
  }
  return Buffer.concat(parts);
}

const nal = (type, body) => Buffer.concat([Buffer.from([(type << 1) & 0x7f, 1]), Buffer.from(body)]);
const fakeAu = (...nals) => Buffer.concat(nals.map((n) => {
  const h = Buffer.alloc(4);
  h.writeUInt32BE(n.length);
  return Buffer.concat([h, n]);
}));
const keyAu = (m) => fakeAu(nal(32, [m]), nal(33, [m + 1]), nal(34, [m + 2]), nal(19, [1, 2, 3, m]));
const deltaAu = (m) => fakeAu(nal(1, [9, m]), nal(1, [8, m]));
const keyEye = (marker, m) => ({ key: true, hvcc: fakeHvcc(marker), au: keyAu(m) });
const deltaEye = (m) => ({ key: false, hvcc: Buffer.alloc(0), au: deltaAu(m) });

// ---- minimal EBML reader ----------------------------------------------------
function readId(buf, off) {
  let len = 1;
  let mask = 0x80;
  while (!(buf[off] & mask)) { len++; mask >>= 1; }
  return { id: buf.subarray(off, off + len).toString('hex').toUpperCase(), len };
}

function readSize(buf, off) {
  let len = 1;
  let mask = 0x80;
  while (!(buf[off] & mask)) { len++; mask >>= 1; }
  let value = buf[off] & (mask - 1);
  for (let i = 1; i < len; i++) value = value * 256 + buf[off + i];
  const unknown = value === 2 ** (7 * len) - 1;
  return { len, value: unknown ? Infinity : value, unknown };
}

function children(buf, start, end) {
  const out = [];
  let off = start;
  while (off < end) {
    const { id, len: idLen } = readId(buf, off);
    const size = readSize(buf, off + idLen);
    const payload = off + idLen + size.len;
    const payloadEnd = size.unknown ? end : payload + size.value;
    out.push({ id, start: off, payload, end: payloadEnd, unknown: size.unknown });
    off = payloadEnd;
  }
  return out;
}

const byId = (list, id) => list.find((e) => e.id === id);
function uintAt(buf, e) {
  let v = 0;
  for (let i = e.payload; i < e.end; i++) v = v * 256 + buf[i];
  return v;
}
const strAt = (buf, e) => buf.subarray(e.payload, e.end).toString('utf8');
const bytesAt = (buf, e) => buf.subarray(e.payload, e.end);

function parseMkv(buf) {
  const top = children(buf, 0, buf.length);
  assert.equal(top[0].id, '1A45DFA3');
  const seg = top[1];
  assert.equal(seg.id, '18538067');
  const segChildren = children(buf, seg.payload, seg.end);
  const info = children(buf, byId(segChildren, '1549A966').payload, byId(segChildren, '1549A966').end);
  const trackEls = children(buf, byId(segChildren, '1654AE6B').payload, byId(segChildren, '1654AE6B').end);
  const tracks = trackEls.map((te) => {
    const f = children(buf, te.payload, te.end);
    const video = children(buf, byId(f, 'E0').payload, byId(f, 'E0').end);
    return {
      number: uintAt(buf, byId(f, 'D7')),
      type: uintAt(buf, byId(f, '83')),
      flagDefault: uintAt(buf, byId(f, '88')),
      name: strAt(buf, byId(f, '536E')),
      codecId: strAt(buf, byId(f, '86')),
      hvcc: Buffer.from(bytesAt(buf, byId(f, '63A2'))),
      width: uintAt(buf, byId(video, 'B0')),
      height: uintAt(buf, byId(video, 'BA')),
    };
  });
  const clusters = segChildren.filter((e) => e.id === '1F43B675').map((c) => {
    const f = children(buf, c.payload, c.end);
    return {
      timestamp: uintAt(buf, byId(f, 'E7')),
      blocks: f.filter((e) => e.id === 'A3').map((b) => ({
        track: buf[b.payload] & 0x7f,
        rel: buf.readInt16BE(b.payload + 1),
        key: (buf[b.payload + 3] & 0x80) !== 0,
        flags: buf[b.payload + 3],
        data: Buffer.from(buf.subarray(b.payload + 4, b.end)),
      })),
    };
  });
  return { seg, timestampScale: uintAt(buf, byId(info, '2AD7B1')), tracks, clusters };
}

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-mkv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'stereo.mkv');
}

// ---- container layout -------------------------------------------------------
test('writes two native HEVC tracks, one VFR cluster per pair, segment size patched', (t) => {
  const file = tmpFile(t);
  const w = createStereoWriter(file, 640, 480);
  assert.equal(w.pair(0, keyEye(0xa0, 1), keyEye(0xb0, 2)), 1);
  // Left delta with empty hvcc; right keyframe repeating its first hvcc.
  assert.equal(w.pair(47, deltaEye(3), keyEye(0xb0, 4)), 2);
  assert.equal(w.pair(1000, deltaEye(5), deltaEye(6)), 3);
  assert.equal(fs.existsSync(file), true);
  assert.equal(w.finish(), 3);
  assert.equal(w.finish(), 3); // idempotent

  const buf = fs.readFileSync(file);
  const { seg, timestampScale, tracks, clusters } = parseMkv(buf);
  assert.equal(seg.unknown, false);
  assert.equal(seg.end, buf.length);
  assert.equal(timestampScale, 1000000);

  assert.equal(tracks.length, 2);
  assert.deepEqual(tracks.map((x) => x.number), [1, 2]);
  assert.deepEqual(tracks.map((x) => x.type), [1, 1]); // video, not side-by-side
  assert.deepEqual(tracks.map((x) => x.codecId), ['V_MPEGH/ISO/HEVC', 'V_MPEGH/ISO/HEVC']);
  assert.deepEqual(tracks.map((x) => x.name), ['left', 'right']);
  assert.deepEqual(tracks.map((x) => [x.width, x.height]), [[640, 480], [640, 480]]);
  assert.ok(tracks[0].hvcc.equals(fakeHvcc(0xa0)));
  assert.ok(tracks[1].hvcc.equals(fakeHvcc(0xb0)));

  assert.deepEqual(clusters.map((c) => c.timestamp), [0, 47, 1000]); // VFR preserved
  const wantKeys = [[true, true], [false, true], [false, false]];
  const wantAu = [
    [keyAu(1), keyAu(2)],
    [deltaAu(3), keyAu(4)],
    [deltaAu(5), deltaAu(6)],
  ];
  clusters.forEach((c, i) => {
    assert.equal(c.blocks.length, 2);
    assert.deepEqual(c.blocks.map((b) => b.track), [1, 2]);
    assert.deepEqual(c.blocks.map((b) => b.rel), [0, 0]);
    assert.deepEqual(c.blocks.map((b) => b.key), wantKeys[i]);
    assert.deepEqual(c.blocks.map((b) => b.flags), wantKeys[i].map((k) => (k ? 0x80 : 0x00)));
    assert.ok(c.blocks[0].data.equals(wantAu[i][0]));
    assert.ok(c.blocks[1].data.equals(wantAu[i][1]));
  });
});

test('finish before any pair throws and leaves the writer abortable', (t) => {
  const file = tmpFile(t);
  const w = createStereoWriter(file, 320, 240);
  assert.throws(() => w.finish(), /no pairs/);
  w.abort();
  assert.equal(fs.existsSync(file), false);
});

// ---- validation -------------------------------------------------------------
test('rejects bad first pairs without poisoning the writer', (t) => {
  const file = tmpFile(t);
  const w = createStereoWriter(file, 320, 240);
  assert.throws(() => w.pair(0, deltaEye(1), keyEye(0xb0, 2)), /left first frame must be a keyframe/);
  assert.throws(
    () => w.pair(0, keyEye(0xa0, 1), { key: true, hvcc: Buffer.alloc(0), au: keyAu(2) }),
    /right first frame must carry hvcc/,
  );
  const truncated = Buffer.from(fakeHvcc(0xa0).subarray(0, fakeHvcc(0xa0).length - 1));
  assert.throws(
    () => w.pair(0, { key: true, hvcc: truncated, au: keyAu(1) }, keyEye(0xb0, 2)),
    /hvcc/,
  );
  // None of the failures wrote or stored anything: a good first pair works.
  assert.equal(w.pair(0, keyEye(0xa0, 1), keyEye(0xb0, 2)), 1);
  w.abort();
});

test('rejects non-increasing or non-integer timestamps', (t) => {
  const file = tmpFile(t);
  const w = createStereoWriter(file, 320, 240);
  assert.throws(() => w.pair(5, keyEye(0xa0, 1), keyEye(0xb0, 2)), /first pair must have ms=0/);
  w.pair(0, keyEye(0xa0, 1), keyEye(0xb0, 2));
  assert.throws(() => w.pair(0, deltaEye(3), deltaEye(4)), /strictly increase/);
  assert.throws(() => w.pair(33.5, deltaEye(3), deltaEye(4)), /integer/);
  assert.throws(() => w.pair(-1, deltaEye(3), deltaEye(4)), /integer/);
  assert.equal(w.pair(33, deltaEye(3), deltaEye(4)), 2);
  assert.equal(w.finish(), 2);
});

test('enforces per-eye hvcc stability and well-formed access units', (t) => {
  const file = tmpFile(t);
  const w = createStereoWriter(file, 320, 240);
  w.pair(0, keyEye(0xa0, 1), keyEye(0xb0, 2));
  assert.throws(() => w.pair(33, keyEye(0xa9, 3), deltaEye(4)), /left hvcc changed/);
  assert.throws(() => w.pair(33, deltaEye(3), keyEye(0xb9, 4)), /right hvcc changed/);
  const overrun = Buffer.from([0, 0, 0, 9, 1]); // length prefix claims 9 more bytes
  assert.throws(
    () => w.pair(33, { key: false, hvcc: Buffer.alloc(0), au: overrun }, deltaEye(4)),
    /au/,
  );
  assert.throws(
    () => w.pair(33, { key: false, hvcc: Buffer.alloc(0), au: Buffer.alloc(0) }, deltaEye(4)),
    /au must be a non-empty Buffer/,
  );
  // Repeating the original hvcc on a later keyframe is accepted.
  assert.equal(w.pair(33, keyEye(0xa0, 3), deltaEye(4)), 2);
  assert.equal(w.finish(), 2);
});

test('rejects key-flagged frames with no IRAP HEVC NAL unit', (t) => {
  const file = tmpFile(t);
  const w = createStereoWriter(file, 320, 240);
  // Initial pair: either eye flagged key but carrying only non-IRAP slices.
  assert.throws(
    () => w.pair(0, { key: true, hvcc: fakeHvcc(0xa0), au: deltaAu(1) }, keyEye(0xb0, 2)),
    /left keyframe au has no IRAP HEVC NAL unit \(types 16\.\.21\)/,
  );
  assert.throws(
    () => w.pair(0, keyEye(0xa0, 1), { key: true, hvcc: fakeHvcc(0xb0), au: deltaAu(2) }),
    /right keyframe au has no IRAP HEVC NAL unit \(types 16\.\.21\)/,
  );
  // Neither failure wrote or stored anything: a good first pair works.
  assert.equal(w.pair(0, keyEye(0xa0, 1), keyEye(0xb0, 2)), 1);
  // Later keyframes: same rule for either eye.
  assert.throws(
    () => w.pair(33, { key: true, hvcc: Buffer.alloc(0), au: deltaAu(3) }, deltaEye(4)),
    /left keyframe au has no IRAP HEVC NAL unit \(types 16\.\.21\)/,
  );
  assert.throws(
    () => w.pair(33, deltaEye(3), { key: true, hvcc: Buffer.alloc(0), au: deltaAu(4) }),
    /right keyframe au has no IRAP HEVC NAL unit \(types 16\.\.21\)/,
  );
  // NAL types just outside the IRAP range do not satisfy the check.
  for (const type of [15, 22]) {
    assert.throws(
      () => w.pair(33, { key: true, hvcc: Buffer.alloc(0), au: fakeAu(nal(type, [1])) }, deltaEye(4)),
      /IRAP/,
    );
  }
  // Every IRAP type (16..21) is accepted on a later keyframe.
  for (let i = 0; i < 6; i++) {
    const type = 16 + i;
    assert.equal(
      w.pair(33 + i * 33, { key: true, hvcc: Buffer.alloc(0), au: fakeAu(nal(type, [1, type])) }, deltaEye(10 + i)),
      2 + i,
    );
  }
  assert.equal(w.finish(), 7);
});

// ---- file and lifecycle rules ----------------------------------------------
test('never overwrites an existing file; invalid dimensions create nothing', (t) => {
  const file = tmpFile(t);
  fs.writeFileSync(file, 'keep');
  assert.throws(() => createStereoWriter(file, 640, 480), /EEXIST/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');

  const other = path.join(path.dirname(file), 'never.mkv');
  assert.throws(() => createStereoWriter(other, 0, 480), /width/);
  assert.throws(() => createStereoWriter(other, 640.5, 480), /width/);
  assert.throws(() => createStereoWriter(other, 640, -1), /height/);
  assert.equal(fs.existsSync(other), false);
});

test('abort closes and removes only its own file; closed writers reject pairs', (t) => {
  const file = tmpFile(t);
  const w = createStereoWriter(file, 320, 240);
  w.pair(0, keyEye(0xa0, 1), keyEye(0xb0, 2));
  w.abort();
  assert.equal(fs.existsSync(file), false);
  w.abort(); // idempotent
  assert.throws(() => w.pair(33, deltaEye(3), deltaEye(4)), /aborted/);
  assert.throws(() => w.finish(), /aborted/);
});

test('abort after finish preserves the finished recording', (t) => {
  const file = tmpFile(t);
  const w = createStereoWriter(file, 320, 240);
  w.pair(0, keyEye(0xa0, 1), keyEye(0xb0, 2));
  assert.equal(w.finish(), 1);
  assert.throws(() => w.pair(33, deltaEye(3), deltaEye(4)), /finished/);
  w.abort();
  assert.equal(fs.existsSync(file), true);
  assert.equal(parseMkv(fs.readFileSync(file)).clusters.length, 1);
});
