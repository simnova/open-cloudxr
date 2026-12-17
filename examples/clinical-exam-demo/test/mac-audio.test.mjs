// test/mac-audio.test.mjs — pure-argument tests for mac-audio.mjs.
// No ffmpeg runs here: the argv/filter-graph builders are checked
// directly, and finishMovie is only exercised on paths that reject
// before any invocation (real-media verification is the coordinator's).
// Run: node --test test/mac-audio.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_FINISH_CLIPS,
  buildFilterGraph,
  buildFfmpegArgs,
  finishMovie,
  parsePcmWav,
  validateFinishMovieArgs,
} from './mac-audio.mjs';

// ---- fixtures ---------------------------------------------------------------
function makeWav({
  sampleRate = 22050,
  channels = 1,
  bitsPerSample = 16,
  audioFormat = 1,
  frames = 2205,
} = {}) {
  const bytesPerFrame = channels * (bitsPerSample / 8);
  const dataLength = frames * bytesPerFrame;
  const buf = Buffer.alloc(44 + dataLength);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLength, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(audioFormat, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * bytesPerFrame, 28);
  buf.writeUInt16LE(bytesPerFrame, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLength, 40);
  return buf;
}

const ABS_DIR = '/tmp/mac-audio-fixture';
const validClip = (ms = 0) => ({ ms, wav: makeWav() });

function buildFor(startsMs, durationMs = 5000) {
  return buildFfmpegArgs({
    videoPath: '/capture/video.mkv',
    wavPaths: startsMs.map((_, i) => `/capture/clip-${i}.wav`),
    startsMs,
    durationMs,
    outputPath: '/capture/.capture.tmp.mp4',
  });
}

function optionValues(args, flag) {
  const values = [];
  args.forEach((value, index) => {
    if (value === flag) values.push(args[index + 1]);
  });
  return values;
}

async function withTempDir(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-audio-'));
  try {
    return await callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---- parsePcmWav --------------------------------------------------------------
test('parsePcmWav accepts mono and stereo PCM and reports duration', () => {
  const mono = parsePcmWav(makeWav({ frames: 2205, sampleRate: 22050 }));
  assert.equal(mono.channels, 1);
  assert.equal(mono.sampleRate, 22050);
  assert.equal(mono.bitsPerSample, 16);
  assert.equal(mono.durationMs, 100);

  const stereo = parsePcmWav(
    makeWav({ channels: 2, frames: 4800, sampleRate: 48000 }),
  );
  assert.equal(stereo.channels, 2);
  assert.equal(stereo.durationMs, 100);
});

test('parsePcmWav rejects non-Buffers, short/non-RIFF data, non-PCM, empty and truncated WAVs', () => {
  assert.throws(() => parsePcmWav('not a buffer'), /must be a Buffer/);
  assert.throws(() => parsePcmWav(new Uint8Array(makeWav())), /must be a Buffer/);
  assert.throws(() => parsePcmWav(Buffer.alloc(10)), /too short/);
  assert.throws(() => parsePcmWav(Buffer.alloc(64)), /not a RIFF\/WAVE/);
  assert.throws(() => parsePcmWav(makeWav({ audioFormat: 6 })), /not PCM WAV/);
  assert.throws(() => parsePcmWav(makeWav({ frames: 0 })), /empty data chunk/);
  const truncated = makeWav({ frames: 1000 }).subarray(0, 144);
  assert.throws(() => parsePcmWav(truncated), /truncated data chunk/);
});

// ---- validateFinishMovieArgs ----------------------------------------------------
test('validateFinishMovieArgs accepts valid clips and keeps their order', () => {
  const clips = [validClip(1500), validClip(0), validClip(4999)];
  const validated = validateFinishMovieArgs(ABS_DIR, clips, 5000);
  assert.equal(validated.dir, ABS_DIR);
  assert.equal(validated.durationMs, 5000);
  assert.deepEqual(validated.clips.map((clip) => clip.ms), [1500, 0, 4999]);
  assert.equal(validated.clips[0].wav, clips[0].wav);
  assert.equal(validated.clips[0].wavInfo.durationMs, 100);
});

test('validateFinishMovieArgs rejects bad dir and durationMs values', () => {
  assert.throws(() => validateFinishMovieArgs('', [validClip()], 1000), /dir must be a non-empty string/);
  assert.throws(() => validateFinishMovieArgs(42, [validClip()], 1000), /dir must be a non-empty string/);
  assert.throws(
    () => validateFinishMovieArgs('relative/dir', [validClip()], 1000),
    /dir must be an absolute path/,
  );
  for (const durationMs of [0, -1, NaN, Infinity, undefined, '1000']) {
    assert.throws(
      () => validateFinishMovieArgs(ABS_DIR, [validClip()], durationMs),
      /durationMs must be a finite number > 0/,
    );
  }
});

test('validateFinishMovieArgs rejects empty, oversized and non-array clips', () => {
  assert.throws(() => validateFinishMovieArgs(ABS_DIR, null, 1000), /clips must be a non-empty array/);
  assert.throws(() => validateFinishMovieArgs(ABS_DIR, [], 1000), /clips must be non-empty/);
  const tooMany = Array.from({ length: MAX_FINISH_CLIPS + 1 }, () => validClip(0));
  assert.throws(
    () => validateFinishMovieArgs(ABS_DIR, tooMany, 1000),
    new RegExp(`at most ${MAX_FINISH_CLIPS} clips`),
  );
  const exactlyMax = Array.from({ length: MAX_FINISH_CLIPS }, () => validClip(0));
  assert.equal(validateFinishMovieArgs(ABS_DIR, exactlyMax, 1000).clips.length, MAX_FINISH_CLIPS);
});

test('validateFinishMovieArgs rejects missing, invalid and out-of-range starts', () => {
  const wav = makeWav();
  const badClips = [
    null,
    42,
    {},
    { wav },
    { ms: -1, wav },
    { ms: NaN, wav },
    { ms: Infinity, wav },
    { ms: '100', wav },
  ];
  for (const clip of badClips) {
    assert.throws(() => validateFinishMovieArgs(ABS_DIR, [clip], 1000), /clips\[0\]/);
  }
  assert.throws(
    () => validateFinishMovieArgs(ABS_DIR, [{ ms: 1000, wav }], 1000),
    /out of range for durationMs 1000/,
  );
  assert.throws(
    () => validateFinishMovieArgs(ABS_DIR, [{ ms: 5000, wav }], 1000),
    /out of range for durationMs 1000/,
  );
  // The last valid start is just inside the movie.
  assert.equal(validateFinishMovieArgs(ABS_DIR, [{ ms: 999, wav }], 1000).clips[0].ms, 999);
});

test('validateFinishMovieArgs rejects missing or invalid clip WAVs', () => {
  assert.throws(
    () => validateFinishMovieArgs(ABS_DIR, [{ ms: 0 }], 1000),
    /clips\[0\]\.wav is required/,
  );
  assert.throws(
    () => validateFinishMovieArgs(ABS_DIR, [{ ms: 0, wav: null }], 1000),
    /clips\[0\]\.wav is required/,
  );
  assert.throws(
    () => validateFinishMovieArgs(ABS_DIR, [{ ms: 0, wav: 'pcm-ish' }], 1000),
    /must be a Buffer/,
  );
  assert.throws(
    () => validateFinishMovieArgs(ABS_DIR, [{ ms: 0, wav: makeWav({ audioFormat: 7 }) }], 1000),
    /not PCM WAV/,
  );
  assert.throws(
    () => validateFinishMovieArgs(ABS_DIR, [{ ms: 0, wav: makeWav({ frames: 0 }) }], 1000),
    /empty data chunk/,
  );
});

// ---- buildFilterGraph ------------------------------------------------------------
test('buildFilterGraph delays each clip by its absolute ms and pads/trims to duration', () => {
  const graph = buildFilterGraph([3000, 0, 3000], 10000);
  // Absolute (not cumulative): the second clip still starts at 0 and
  // the third repeats 3000 rather than accumulating to 6000.
  assert.equal(graph.split('adelay=delays=3000|3000').length - 1, 2);
  assert.ok(graph.includes('adelay=delays=3000|3000'));
  assert.ok(graph.includes('adelay=delays=0|0'));
  assert.ok(graph.indexOf('adelay=delays=3000|3000') < graph.indexOf('adelay=delays=0|0'));
  assert.equal(graph.split('adelay=').length - 1, 3);
  assert.ok(graph.includes('aresample=48000'));
  assert.ok(graph.includes('aformat=sample_fmts=fltp:channel_layouts=stereo'));
  assert.ok(graph.includes('apad=whole_dur=10'));
  assert.ok(graph.includes('atrim=end=10'));
  assert.ok(graph.includes('[a0][a1][a2]amix=inputs=3:normalize=0'));
  assert.ok(graph.includes('[aout]'));
});

test('buildFilterGraph uses no amix for a single clip and rounds fractional starts to ms', () => {
  const graph = buildFilterGraph([1500.4], 2500);
  assert.ok(!graph.includes('amix='));
  assert.ok(graph.includes('adelay=delays=1500|1500'));
  assert.ok(graph.includes('apad=whole_dur=2.5'));
  assert.ok(graph.includes('atrim=end=2.5'));
});

test('buildFilterGraph accepts 20 clips and rejects 21 or out-of-range starts', () => {
  const starts = Array.from({ length: MAX_FINISH_CLIPS }, (_, i) => i * 100);
  const graph = buildFilterGraph(starts, 100000);
  assert.equal(graph.split('adelay=').length - 1, MAX_FINISH_CLIPS);
  assert.ok(graph.includes(`amix=inputs=${MAX_FINISH_CLIPS}:normalize=0`));
  assert.ok(graph.includes('adelay=delays=1900|1900'));
  assert.throws(
    () => buildFilterGraph([...starts, 2000], 100000),
    new RegExp(`at most ${MAX_FINISH_CLIPS} clips`),
  );
  assert.throws(() => buildFilterGraph([1000], 1000), /out of range/);
  assert.throws(() => buildFilterGraph([], 1000), /startsMs must be a non-empty array/);
});

// ---- buildFfmpegArgs ----------------------------------------------------------------
test('buildFfmpegArgs remuxes both HEVC tracks losslessly into faststart hvc1 AAC', () => {
  const args = buildFor([0, 1500], 5000);
  assert.equal(args[args.length - 1], '/capture/.capture.tmp.mp4');
  assert.deepEqual(optionValues(args, '-i'), [
    '/capture/video.mkv',
    '/capture/clip-0.wav',
    '/capture/clip-1.wav',
  ]);
  // Never overwrite an existing output at the ffmpeg level either.
  assert.ok(args.includes('-n'));
  assert.ok(!args.includes('-y'));

  assert.deepEqual(optionValues(args, '-map'), ['0:v:0', '0:v:1', '[aout]']);
  assert.deepEqual(optionValues(args, '-c:v'), ['copy']);
  assert.ok(!args.includes('libx264'));
  assert.ok(!args.includes('libx265'));
  // A stream "hevc" encoder value would transcode; only the copy codec is set.
  assert.ok(!optionValues(args, '-c:v').includes('hevc'));
  assert.deepEqual(optionValues(args, '-fps_mode'), ['passthrough']);

  assert.deepEqual(optionValues(args, '-c:a'), ['aac']);
  assert.deepEqual(optionValues(args, '-b:a'), ['192k']);
  assert.deepEqual(optionValues(args, '-ar'), ['48000']);
  assert.deepEqual(optionValues(args, '-ac'), ['2']);

  assert.deepEqual(optionValues(args, '-tag:v:0'), ['hvc1']);
  assert.deepEqual(optionValues(args, '-tag:v:1'), ['hvc1']);
  assert.deepEqual(optionValues(args, '-movflags'), ['+faststart']);
  assert.deepEqual(optionValues(args, '-metadata:s:v:0'), ['handler_name=Left']);
  assert.deepEqual(optionValues(args, '-metadata:s:v:1'), ['handler_name=Right']);
  assert.deepEqual(optionValues(args, '-disposition:v:0'), ['default']);
  assert.deepEqual(optionValues(args, '-disposition:v:1'), ['none']);

  const graph = optionValues(args, '-filter_complex')[0];
  assert.ok(graph.includes('[1:a]aresample=48000'));
  assert.ok(graph.includes('[2:a]aresample=48000'));
  assert.ok(graph.includes('adelay=delays=0|0'));
  assert.ok(graph.includes('adelay=delays=1500|1500'));
  assert.ok(graph.includes('amix=inputs=2:normalize=0'));
});

test('buildFfmpegArgs rejects mismatched counts, bad paths and out-of-range starts', () => {
  assert.throws(
    () => buildFfmpegArgs({
      videoPath: '/v.mkv', wavPaths: ['/a.wav'], startsMs: [0, 1],
      durationMs: 1000, outputPath: '/out.mp4',
    }),
    /same length/,
  );
  assert.throws(
    () => buildFfmpegArgs({
      videoPath: '/v.mkv', wavPaths: [], startsMs: [],
      durationMs: 1000, outputPath: '/out.mp4',
    }),
    /wavPaths must be a non-empty array/,
  );
  assert.throws(
    () => buildFfmpegArgs({
      wavPaths: ['/a.wav'], startsMs: [0], durationMs: 1000, outputPath: '/out.mp4',
    }),
    /videoPath must be a non-empty string/,
  );
  assert.throws(
    () => buildFfmpegArgs({
      videoPath: '/v.mkv', wavPaths: ['/a.wav'], startsMs: [0],
      durationMs: 1000, outputPath: '',
    }),
    /outputPath must be a non-empty string/,
  );
  assert.throws(() => buildFor([1000], 1000), /out of range/);
});

// ---- finishMovie pre-executor rejections -------------------------------------------------
test('finishMovie rejects pure-argument failures before any filesystem or ffmpeg work', async () => {
  await assert.rejects(
    finishMovie('relative/dir', [validClip()], 1000),
    /dir must be an absolute path/,
  );
  await assert.rejects(finishMovie(ABS_DIR, [], 1000), /clips must be non-empty/);
  await assert.rejects(
    finishMovie(ABS_DIR, [validClip(1000)], 1000),
    /out of range for durationMs 1000/,
  );
  await assert.rejects(finishMovie(ABS_DIR, [{ ms: 0 }], 1000), /wav is required/);
});

test('finishMovie rejects a missing dir or video.mkv and leaves no files behind', async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(
      finishMovie(dir, [validClip()], 1000),
      /video\.mkv not found/,
    );
    await assert.rejects(
      finishMovie(path.join(dir, 'nope'), [validClip()], 1000),
      /dir is not accessible/,
    );
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

test('finishMovie refuses to overwrite capture.mp4 and keeps video.mkv untouched', async () => {
  await withTempDir(async (dir) => {
    fs.writeFileSync(path.join(dir, 'video.mkv'), 'fake-mkv');
    fs.writeFileSync(path.join(dir, 'capture.mp4'), 'already-here');
    await assert.rejects(
      finishMovie(dir, [validClip()], 1000),
      /capture\.mp4 already exists.*refusing to overwrite/,
    );
    assert.equal(fs.readFileSync(path.join(dir, 'video.mkv'), 'utf8'), 'fake-mkv');
    assert.equal(fs.readFileSync(path.join(dir, 'capture.mp4'), 'utf8'), 'already-here');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['capture.mp4', 'video.mkv']);
  });
});

// ---- no-shell tripwire -----------------------------------------------------------------------
test('implementation runs ffmpeg via an argv array without a shell', () => {
  const source = fs.readFileSync(new URL('./mac-audio.mjs', import.meta.url), 'utf8');
  assert.match(source, /execFile/);
  assert.match(source, /shell:\s*false/);
  assert.ok(!source.includes('shell: true'));
  assert.ok(Array.isArray(buildFor([0], 1000)));
});
