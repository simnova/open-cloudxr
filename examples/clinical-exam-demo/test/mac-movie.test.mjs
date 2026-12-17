// Offline tests for collectStereo/hostPage (mac-movie.mjs) and parseCli recording modes; fake writer, no disk/network.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collectStereo, hostPage} from './mac-movie.mjs';
import {parseCli} from './quest-voice-e2e.mjs';

const pkt = ({eye = 0, id = 1, ms = 1000, key = false, epoch = 7, hvcc = 'H', au = 'A'} = {}) => {
  const b = Buffer.alloc(28 + hvcc.length + au.length);
  b[0] = 2; b[1] = eye; b[2] = key ? 1 : 0;
  b.writeUInt16LE(hvcc.length, 4); b.writeBigUInt64LE(BigInt(id), 8); b.writeDoubleLE(ms, 16); b.writeUInt32LE(epoch, 24);
  b.write(hvcc, 28); b.write(au, 28 + hvcc.length); return b;
};
const emit = (p, id, ms, key = false, epoch = 7, order = [0, 1]) => {
  for (const eye of order) p.push(pkt({eye, id, ms, key, epoch, hvcc: eye ? 'RH' : 'LH', au: eye ? 'RA' : 'LA'}));
};
const setup = (recover) => { const calls = [], pairs = collectStereo({pair: (ms, l, r) => calls.push({ms, l, r})}, recover); return {calls, pairs}; };
const seen = (calls) => calls.map(({ms, l, r}) => [ms, l.key, r.key, l.hvcc.toString(), r.hvcc.toString(), l.au.toString(), r.au.toString()]);
const started = (ms = 1000, epoch = 7, recover) => { const s = setup(recover); emit(s.pairs, 1, ms, true, epoch); return s; };

test('pairs left/right in either eye order', () => {
  const {calls, pairs} = setup();
  emit(pairs, 1, 1000, true, 7, [1, 0]);
  emit(pairs, 2, 1016, false, 7, [0, 1]);
  assert.deepEqual(seen(calls), [
    [0, true, true, 'LH', 'RH', 'LA', 'RA'],
    [16, false, false, 'LH', 'RH', 'LA', 'RA'],
  ]);
  assert.equal(pairs.frames, 2); assert.equal(pairs.start, 1000); assert.equal(pairs.duration, 16);
});

test('startup ignores delta and mixed pairs until both eyes are key', () => {
  const {calls, pairs} = setup();
  emit(pairs, 1, 900);
  pairs.push(pkt({eye: 0, id: 2, ms: 950, key: true})); pairs.push(pkt({eye: 1, id: 2, ms: 950}));
  assert.equal(calls.length, 0); assert.equal(pairs.frames, 0); assert.equal(pairs.start, undefined);
  emit(pairs, 3, 1000, true);
  assert.deepEqual(calls.map((c) => c.ms), [0]); assert.equal(pairs.start, 1000);
});

test('timestamps round relative to first both-key pair', () => {
  const {calls, pairs} = setup();
  emit(pairs, 1, 1000.4, true); emit(pairs, 2, 1017); emit(pairs, 3, 1033.2);
  assert.deepEqual(calls.map((c) => c.ms), [0, 17, 33]);
  assert.equal(pairs.duration, 33); assert.equal(pairs.start, 1000.4);
});

test('invalid packets/payloads rejected', () => {
  const v = pkt(); v[0] = 1; const e = pkt(); e[1] = 2; const o = pkt(); o.writeUInt16LE(99, 4);
  for (const [b, re] of [
    [pkt().subarray(0, 28), /Invalid movie packet/], [v, /Invalid movie packet/], [e, /Invalid movie packet/],
    [o, /Invalid movie payload/], [pkt({au: ''}), /Invalid movie payload/],
    [pkt({ms: -1}), /Invalid movie payload/], [pkt({ms: NaN}), /Invalid movie payload/], [pkt({ms: Infinity}), /Invalid movie payload/],
  ]) assert.throws(() => setup().pairs.push(b), re);
});

test('duplicate eye and inconsistent clock/epoch in a pair rejected', () => {
  let s = setup(); s.pairs.push(pkt({eye: 0, id: 1, key: true}));
  assert.throws(() => s.pairs.push(pkt({eye: 0, id: 1, key: true})), /Inconsistent movie pair/);
  s = setup(); s.pairs.push(pkt({eye: 0, id: 1, key: true}));
  assert.throws(() => s.pairs.push(pkt({eye: 1, id: 1, ms: 1001, key: true})), /Inconsistent movie pair/);
  s = setup(); s.pairs.push(pkt({eye: 0, id: 1, key: true, epoch: 7}));
  assert.throws(() => s.pairs.push(pkt({eye: 1, id: 1, key: true, epoch: 8})), /Inconsistent movie pair/);
  s = started();
  assert.throws(() => emit(s.pairs, 2, 1016, false, 8), /Missing or reordered movie frame/);
  assert.equal(s.calls.length, 1);
});

test('out-of-order window: interleaved pairs pass, missing/oversized pending fails', () => {
  const s = started();
  s.pairs.push(pkt({eye: 1, id: 3, ms: 1020})); emit(s.pairs, 2, 1016); s.pairs.push(pkt({eye: 0, id: 3, ms: 1020}));
  assert.deepEqual(s.calls.map((c) => c.ms), [0, 16, 20]);
  const m = started(); m.pairs.push(pkt({eye: 0, id: 2, ms: 1016}));
  assert.throws(() => emit(m.pairs, 3, 1020), /Missing or reordered movie frame/);
  const w = started();
  assert.throws(() => { for (let id = 2; id <= 18; id++) w.pairs.push(pkt({eye: 0, id, ms: 900 + id * 16})); }, /Movie eyes fell out of sync/);
});

test('hostPage picks exactly one local renderer', () => {
  const origin = 'http://127.0.0.1:2567', port = 9222, dbg = 'ws://127.0.0.1:9222/devtools/page/A';
  const page = (url, type = 'page') => ({type, url, webSocketDebuggerUrl: dbg});
  const tabs = [page(origin + '/', 'service_worker'), page('http://127.0.0.1:9999/'), page(origin + '/other'), page(origin + '/?x=1')];
  assert.equal(hostPage(tabs, origin, port), dbg);
  assert.throws(() => hostPage([], origin, port), /exactly one local clinical renderer/);
  assert.throws(() => hostPage([page(origin + '/'), page(origin + '/?x=1')], origin, port), /exactly one local clinical renderer/);
});

test('hostPage rejects unsafe debugger URLs', () => {
  const origin = 'http://127.0.0.1:2567', tab = (u) => [{type: 'page', url: origin + '/', webSocketDebuggerUrl: u}];
  for (const u of ['wss://127.0.0.1:9222/devtools/page/A', 'ws://localhost:9222/devtools/page/A',
    'ws://127.0.0.1:1234/devtools/page/A', 'ws://127.0.0.1:9222/devtools/other/A', 'ws://evil.example:9222/devtools/page/A'])
    assert.throws(() => hostPage(tab(u), origin, 9222), /Unexpected renderer debugger/);
  assert.throws(() => hostPage(tab('not a url'), origin, 9222), TypeError);
});

test('parseCli: --record defaults to Mac, --record-quest explicit, modes exclusive', () => {
  const mac = parseCli(['--scenario', 's.json', '--record']); assert.deepEqual([mac.record, mac.questRecorder], [true, false]);
  const quest = parseCli(['--scenario', 's.json', '--record-quest']); assert.deepEqual([quest.record, quest.questRecorder], [true, true]);
  assert.throws(() => parseCli(['--scenario', 's.json', '--record', '--record-quest']), /Choose one recording mode/);
  assert.throws(() => parseCli(['--scenario', 's.json', '--record-quest', '--record']), /Choose one recording mode/);
});

test('the leading eye of a delta may arrive before the other eye of the first IDR', () => {
  const {calls, pairs} = setup();
  for (const eye of [0, 1]) {
    pairs.push(pkt({eye,key:true}));
    pairs.push(pkt({eye,id:2,ms:1015}));
  }
  assert.deepEqual(calls.map(frame => frame.ms), [0,15]);
});

test('recovery drops orphan and deltas until both-eye IDR, preserving original timestamps', () => {
  const requests = [];
  const s = started(1000, 7, async (info) => { requests.push(info); });
  emit(s.pairs, 2, 1016);
  s.pairs.push(pkt({eye: 0, id: 3, ms: 1032})); // orphan: right eye never arrives
  emit(s.pairs, 4, 1048); // complete newer pair reveals the older incomplete pending
  assert.deepEqual(requests.map((r) => [r.orphanMs, r.atMs]), [[1032, 1048]]);
  assert.deepEqual(s.calls.map((c) => c.ms), [0, 16]);
  assert.equal(s.pairs.recovering, true); assert.equal(s.pairs.recoveries, 1);
  assert.throws(() => s.pairs.assertFinished(), /Unresolved movie recovery/);
  emit(s.pairs, 5, 1064); // subsequent delta dropped (its HEVC chain references the loss)
  s.pairs.push(pkt({eye: 0, id: 6, ms: 1080, key: true})); s.pairs.push(pkt({eye: 1, id: 6, ms: 1080})); // mixed pair does not resync
  assert.deepEqual(s.calls.map((c) => c.ms), [0, 16]); assert.equal(requests.length, 1);
  emit(s.pairs, 7, 1096, true); // synchronized both-eye IDR resyncs
  assert.deepEqual(s.calls.map((c) => c.ms), [0, 16, 96]); // gap kept, clock never shifted
  assert.equal(s.pairs.start, 1000); assert.equal(s.pairs.duration, 96); assert.equal(s.pairs.frames, 3);
  assert.equal(s.pairs.recovering, false); assert.equal(s.pairs.maxLossGapMs, 80); // 1096 - last written 1016
  s.pairs.assertFinished();
  emit(s.pairs, 8, 1112);
  assert.equal(s.calls.at(-1).ms, 112);
});

test('recovery trigger that is itself a both-eye IDR resyncs immediately', () => {
  const requests = [];
  const s = started(1000, 7, () => requests.push(1));
  emit(s.pairs, 2, 1016);
  s.pairs.push(pkt({eye: 0, id: 3, ms: 1032}));
  emit(s.pairs, 4, 1048, true);
  assert.deepEqual(s.calls.map((c) => c.ms), [0, 16, 48]);
  assert.equal(requests.length, 1); assert.equal(s.pairs.recoveries, 1);
  assert.equal(s.pairs.maxLossGapMs, 32); assert.equal(s.pairs.recovering, false);
});

test('a rejected keyframe request fails the recording', async () => {
  const s = started(1000, 7, async () => { throw Error('renderer disconnected'); });
  s.pairs.push(pkt({eye:0,id:2,ms:1016}));
  emit(s.pairs,3,1032);
  await Promise.resolve();
  assert.throws(() => s.pairs.assertFinished(), /renderer disconnected/);
});

test('recovery rejects epoch, malformed and reordered data', () => {
  const requests = [];
  const s = started(1000, 7, () => requests.push(1));
  emit(s.pairs, 2, 1016);
  assert.throws(() => emit(s.pairs, 3, 1032, false, 8), /epoch/);
  assert.equal(requests.length, 0);
  s.pairs.push(pkt({eye: 0, id: 3, ms: 1032}));
  emit(s.pairs, 4, 1048); // enters recovery
  assert.equal(requests.length, 1);
  assert.throws(() => s.pairs.push(pkt({eye: 2, id: 5, ms: 1064})), /Invalid movie packet/);
  assert.throws(() => emit(s.pairs, 5, 1000), /Missing or reordered movie frame/);
  assert.throws(() => s.pairs.push(pkt({eye: 0, id: 6, ms: 1064, epoch: 8})), /epoch/);
  assert.equal(requests.length, 1);
  assert.deepEqual(s.calls.map((c) => c.ms), [0, 16]);
  assert.equal(s.pairs.recovering, true);
});

test('recovery times out when no both-eye IDR arrives within 500ms of the loss', () => {
  const requests = [];
  const s = started(1000, 7, () => requests.push(1));
  emit(s.pairs, 2, 1016);
  s.pairs.push(pkt({eye: 0, id: 3, ms: 1032}));
  emit(s.pairs, 4, 1048);
  assert.throws(() => emit(s.pairs, 5, 1533), /recovery timeout/i); // 501ms after the orphan
  assert.equal(requests.length, 1);
  assert.deepEqual(s.calls.map((c) => c.ms), [0, 16]);
});

test('more than two recovery incidents are rejected', () => {
  const requests = [];
  const s = started(1000, 7, () => requests.push(1));
  let id = 1, ms = 1000;
  const incident = () => {
    s.pairs.push(pkt({eye: 0, id: ++id, ms: (ms += 16)}));
    emit(s.pairs, ++id, (ms += 16)); // trigger, dropped
    emit(s.pairs, ++id, (ms += 16), true); // resync IDR
  };
  incident(); incident();
  assert.deepEqual(s.calls.map((c) => c.ms), [0, 48, 96]);
  assert.equal(requests.length, 2); assert.equal(s.pairs.recoveries, 2);
  assert.equal(s.pairs.maxLossGapMs, 48);
  s.pairs.push(pkt({eye: 0, id: ++id, ms: (ms += 16)}));
  assert.throws(() => emit(s.pairs, ++id, (ms += 16)), /Too many movie recovery/);
  assert.equal(requests.length, 2); assert.equal(s.pairs.recoveries, 2);
  assert.deepEqual(s.calls.map((c) => c.ms), [0, 48, 96]);
});
