import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeFrameHeader } from '../web/q72-wire.mjs';
import { consumeEyeStream } from '../web/q72-viewer.mjs';

function identMat4() {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

function buildRecord({ poseSeq, prevEncoded, eye = 0, isKey = false, hvcc = null, au }) {
  const hdr = encodeFrameHeader({
    poseSeq,
    prevEncoded,
    eye,
    isKey,
    topDown: true,
    sampleMs: poseSeq * 11.11,
    width: 1792,
    height: 1792,
    hvccLen: hvcc ? hvcc.length : 0,
    auLen: au.length,
    epoch: 1,
    camToWorld: identMat4(),
    proj: identMat4(),
  });
  const out = new Uint8Array(hdr.length + (hvcc ? hvcc.length : 0) + au.length);
  let off = 0;
  out.set(hdr, off); off += hdr.length;
  if (hvcc) { out.set(hvcc, off); off += hvcc.length; }
  out.set(au, off);
  return out;
}

function streamFromChunks(chunks) {
  let idx = 0;
  return new ReadableStream({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]);
      } else {
        controller.close();
      }
    },
  });
}

function sliceRandomly(bytes, pattern) {
  const chunks = [];
  let off = 0;
  let pi = 0;
  while (off < bytes.length) {
    const n = pattern[pi++ % pattern.length];
    chunks.push(bytes.subarray(off, Math.min(bytes.length, off + n)));
    off += n;
  }
  return chunks;
}

test('consumeEyeStream reads multi-frame persistent Q72S stream across arbitrary chunk boundaries', async () => {
  const hvcc = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
  const records = [
    buildRecord({ poseSeq: 1, prevEncoded: 0, eye: 0, isKey: true, hvcc, au: new Uint8Array([10, 11, 12, 13, 14]) }),
    buildRecord({ poseSeq: 2, prevEncoded: 1, eye: 0, isKey: false, au: new Uint8Array([20, 21, 22]) }),
    buildRecord({ poseSeq: 3, prevEncoded: 2, eye: 0, isKey: false, au: new Uint8Array([30, 31, 32, 33, 34, 35, 36]) }),
  ];
  const magic = new Uint8Array([0x51, 0x37, 0x32, 0x53]); // 'Q72S'
  const totalLen = magic.length + records.reduce((s, r) => s + r.length, 0);
  const wire = new Uint8Array(totalLen);
  let off = 0;
  wire.set(magic, off); off += magic.length;
  for (const r of records) { wire.set(r, off); off += r.length; }

  // Feed in pathological prime-sized chunks (splits magic, headers, hvcc, and AUs mid-field).
  const chunks = sliceRandomly(wire, [1, 2, 7, 13, 53, 3, 19]);
  const got = [];
  const res = await consumeEyeStream(streamFromChunks(chunks), (h, gotHvcc, gotAu) => {
    got.push({ h, hvcc: gotHvcc, au: gotAu });
  });

  assert.equal(res.mode, 'Q72S');
  assert.equal(res.count, 3);
  assert.equal(got.length, 3);
  assert.equal(got[0].h.poseSeq, 1);
  assert.equal(got[0].h.isKey, true);
  assert.deepEqual(Array.from(got[0].hvcc), Array.from(hvcc));
  assert.deepEqual(Array.from(got[0].au), [10, 11, 12, 13, 14]);
  assert.equal(got[1].h.poseSeq, 2);
  assert.equal(got[1].hvcc, null);
  assert.deepEqual(Array.from(got[1].au), [20, 21, 22]);
  assert.equal(got[2].h.poseSeq, 3);
  assert.deepEqual(Array.from(got[2].au), [30, 31, 32, 33, 34, 35, 36]);
});

test('consumeEyeStream remains backwards-compatible with legacy single-frame Q72F stream', async () => {
  const rec = buildRecord({ poseSeq: 9, prevEncoded: 8, eye: 1, isKey: false, au: new Uint8Array([99, 98, 97, 96]) });
  const got = [];
  const res = await consumeEyeStream(streamFromChunks(sliceRandomly(rec, [2, 5, 11, 64])), (h, hvcc, au) => {
    got.push({ h, hvcc, au });
  });
  assert.equal(res.mode, 'Q72F');
  assert.equal(res.count, 1);
  assert.equal(got.length, 1);
  assert.equal(got[0].h.poseSeq, 9);
  assert.equal(got[0].h.eye, 1);
  assert.deepEqual(Array.from(got[0].au), [99, 98, 97, 96]);
});

test('consumeEyeStream rejects truncated mid-record Q72S stream with clear error', async () => {
  const rec = buildRecord({ poseSeq: 5, prevEncoded: 4, eye: 0, isKey: false, au: new Uint8Array(64) });
  const truncated = new Uint8Array(4 + rec.length - 10);
  truncated.set([0x51, 0x37, 0x32, 0x53], 0);
  truncated.set(rec.subarray(0, rec.length - 10), 4);
  await assert.rejects(
    consumeEyeStream(streamFromChunks([truncated]), () => {}),
    /stream FIN early/,
  );
});
