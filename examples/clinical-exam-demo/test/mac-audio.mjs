// test/mac-audio.mjs — offline final mux ("finish") for a Mac movie capture.
//
// finishMovie(dir, clips, durationMs) runs exactly one ffmpeg invocation
// (via execFile with an argv array, never through a shell) that:
//   * copies both HEVC video tracks from <dir>/video.mkv losslessly
//     (zero-based VFR timestamps pass through, hvc1 tag, the Left track
//     is the only default video track, Left/Right titles),
//   * mixes the clip WAVs with absolute adelay offsets at stereo 48 kHz
//     (amix normalize=0, so non-overlapping clips keep full level),
//     each clip padded/trimmed and the mix padded/trimmed to exactly
//     durationMs,
//   * encodes that mix as AAC 192k stereo,
//   * writes capture.mp4 (faststart) to a temporary sibling file and
//     publishes it with a hard link, so an existing capture.mp4 is
//     never overwritten and readers never see a partial file.
// <dir>/video.mkv is only read: on any failure it stays in place and
// every temporary file created here is removed. On success the byte
// length of capture.mp4 is returned.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MAX_FINISH_CLIPS = 20;
const MAX_FFMPEG_STDERR_CHARS = 2000;

function assertDurationMs(durationMs) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    throw new TypeError('durationMs must be a finite number > 0');
  }
  return durationMs;
}

function assertStartMs(ms, durationMs, label) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    throw new TypeError(`${label} must be a finite number >= 0`);
  }
  if (ms >= durationMs) {
    throw new RangeError(`${label} (${ms}) is out of range for durationMs ${durationMs}`);
  }
  return ms;
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

// Seconds text for ffmpeg duration options: 5000 -> "5", 2500 -> "2.5".
function formatSeconds(durationMs) {
  let text = (durationMs / 1000).toFixed(6);
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '');
  return text;
}

// adelay takes integer milliseconds; round fractional starts to the
// nearest millisecond (sub-millisecond offsets are inaudible here).
function formatDelayMs(ms) {
  return String(Math.round(ms));
}

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

// Strict PCM WAV probe: RIFF/WAVE with a fmt chunk for integer PCM
// (format 1) or float PCM (format 3, as written by some recorders),
// 1-8 channels, and a non-empty data chunk fully inside the buffer.
// Returns format details plus the clip duration in milliseconds.
export function parsePcmWav(buffer, label = 'wav') {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError(`${label} must be a Buffer containing a PCM WAV`);
  }
  if (buffer.length < 44) {
    throw new TypeError(`${label} is too short to be a PCM WAV`);
  }
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new TypeError(`${label} is not a RIFF/WAVE file`);
  }
  let fmt = null;
  let dataLength = null;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > buffer.length) {
      throw new TypeError(`${label} has a truncated ${id} chunk`);
    }
    if (id === 'fmt ') {
      if (size < 16) throw new TypeError(`${label} has an invalid fmt chunk`);
      let audioFormat = buffer.readUInt16LE(body);
      if (audioFormat === 0xfffe) {
        // WAVE_FORMAT_EXTENSIBLE: the real format tag is the first
        // 16-bit field of the SubFormat GUID at fmt+24.
        if (size < 40) throw new TypeError(`${label} has an invalid extensible fmt chunk`);
        audioFormat = buffer.readUInt16LE(body + 24);
      }
      fmt = {
        audioFormat,
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      dataLength = size;
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!fmt) throw new TypeError(`${label} is missing a fmt chunk`);
  if (dataLength === null) throw new TypeError(`${label} is missing a data chunk`);
  if (fmt.audioFormat !== 1 && fmt.audioFormat !== 3) {
    throw new TypeError(`${label} is not PCM WAV (audio format ${fmt.audioFormat})`);
  }
  if (!(fmt.channels >= 1 && fmt.channels <= 8)) {
    throw new TypeError(`${label} has an invalid channel count (${fmt.channels})`);
  }
  if (!(fmt.sampleRate > 0)) {
    throw new TypeError(`${label} has an invalid sample rate (${fmt.sampleRate})`);
  }
  const validBits = fmt.audioFormat === 1 ? [8, 16, 24, 32] : [32, 64];
  if (!validBits.includes(fmt.bitsPerSample)) {
    throw new TypeError(`${label} has an unsupported bits-per-sample (${fmt.bitsPerSample})`);
  }
  if (!(dataLength > 0)) {
    throw new TypeError(`${label} has an empty data chunk`);
  }
  const bytesPerFrame = fmt.channels * (fmt.bitsPerSample / 8);
  if (dataLength < bytesPerFrame) {
    throw new TypeError(`${label} has an empty data chunk`);
  }
  const frames = Math.floor(dataLength / bytesPerFrame);
  return {
    ...fmt,
    dataLength,
    durationMs: (frames / fmt.sampleRate) * 1000,
  };
}

// Pure validation of the finishMovie arguments (no filesystem access).
// dir must be absolute; clips must hold 1..20 entries, each with a
// finite start in [0, durationMs) relative to the video start and a
// Buffer holding a non-empty PCM WAV.
export function validateFinishMovieArgs(dir, clips, durationMs) {
  assertNonEmptyString(dir, 'dir');
  if (!path.isAbsolute(dir)) {
    throw new TypeError('dir must be an absolute path');
  }
  assertDurationMs(durationMs);
  if (!Array.isArray(clips)) {
    throw new TypeError('clips must be a non-empty array');
  }
  if (clips.length === 0) {
    throw new RangeError('clips must be non-empty');
  }
  if (clips.length > MAX_FINISH_CLIPS) {
    throw new RangeError(`clips must contain at most ${MAX_FINISH_CLIPS} clips`);
  }
  const validatedClips = clips.map((clip, index) => {
    const label = `clips[${index}]`;
    if (!clip || typeof clip !== 'object' || Array.isArray(clip)) {
      throw new TypeError(`${label} must be an object with ms and wav`);
    }
    if (clip.ms === undefined) {
      throw new TypeError(`${label}.ms is required`);
    }
    assertStartMs(clip.ms, durationMs, `${label}.ms`);
    if (clip.wav === undefined || clip.wav === null) {
      throw new TypeError(`${label}.wav is required`);
    }
    const wavInfo = parsePcmWav(clip.wav, `${label}.wav`);
    return { ms: clip.ms, wav: clip.wav, wavInfo };
  });
  return { dir, durationMs, clips: validatedClips };
}

// The -filter_complex graph for the audio mix: every clip is resampled
// to stereo 48 kHz, delayed by its absolute start, and padded/trimmed
// to the movie duration; the delayed clips are summed with
// normalize=0 (full level when clips do not overlap) and the result is
// padded/trimmed to the movie duration again on the [aout] label.
export function buildFilterGraph(startsMs, durationMs) {
  assertDurationMs(durationMs);
  if (!Array.isArray(startsMs) || startsMs.length === 0) {
    throw new TypeError('startsMs must be a non-empty array');
  }
  if (startsMs.length > MAX_FINISH_CLIPS) {
    throw new RangeError(`clips must contain at most ${MAX_FINISH_CLIPS} clips`);
  }
  startsMs.forEach((ms, index) => assertStartMs(ms, durationMs, `startsMs[${index}]`));
  const sec = formatSeconds(durationMs);
  const parts = startsMs.map((ms, index) => {
    const delay = formatDelayMs(ms);
    return (
      `[${index + 1}:a]aresample=48000,` +
      `aformat=sample_fmts=fltp:channel_layouts=stereo,` +
      `adelay=delays=${delay}|${delay},` +
      `apad=whole_dur=${sec},atrim=end=${sec},asetpts=PTS-STARTPTS[a${index}]`
    );
  });
  const tail = `apad=whole_dur=${sec},atrim=end=${sec},asetpts=PTS-STARTPTS[aout]`;
  if (startsMs.length === 1) {
    parts.push(`[a0]${tail}`);
  } else {
    const labels = startsMs.map((_, index) => `[a${index}]`).join('');
    parts.push(
      `${labels}amix=inputs=${startsMs.length}:normalize=0:` +
        `duration=longest:dropout_transition=0,${tail}`,
    );
  }
  return parts.join(';');
}

// Pure ffmpeg argv builder (no execution, no shell). Input 0 is the
// .mkv with the two HEVC tracks; inputs 1..N are the clip WAVs in
// startsMs order; the single output is the temporary .mp4 that
// finishMovie publishes atomically. Video is stream-copied.
export function buildFfmpegArgs(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('buildFfmpegArgs requires an options object');
  }
  const { videoPath, wavPaths, startsMs, durationMs, outputPath } = options;
  assertNonEmptyString(videoPath, 'videoPath');
  assertNonEmptyString(outputPath, 'outputPath');
  assertDurationMs(durationMs);
  if (!Array.isArray(wavPaths) || wavPaths.length === 0) {
    throw new TypeError('wavPaths must be a non-empty array');
  }
  if (wavPaths.length > MAX_FINISH_CLIPS) {
    throw new RangeError(`clips must contain at most ${MAX_FINISH_CLIPS} clips`);
  }
  wavPaths.forEach((wavPath, index) => assertNonEmptyString(wavPath, `wavPaths[${index}]`));
  if (!Array.isArray(startsMs)) {
    throw new TypeError('startsMs must be an array matching wavPaths');
  }
  if (startsMs.length !== wavPaths.length) {
    throw new TypeError('wavPaths and startsMs must have the same length');
  }
  const graph = buildFilterGraph(startsMs, durationMs);
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'error',
    '-n',
    '-i', videoPath,
  ];
  for (const wavPath of wavPaths) args.push('-i', wavPath);
  args.push(
    '-filter_complex', graph,
    '-map', '0:v:0',
    '-map', '0:v:1',
    '-map', '[aout]',
    '-c:v', 'copy',
    '-fps_mode', 'passthrough',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-ac', '2',
    '-tag:v:0', 'hvc1',
    '-tag:v:1', 'hvc1',
    '-metadata:s:v:0', 'handler_name=Left',
    '-metadata:s:v:1', 'handler_name=Right',
    '-disposition:v:0', 'default',
    '-disposition:v:1', 'none',
    '-movflags', '+faststart',
    outputPath,
  );
  return args;
}

export const buildFinishMovieArgs = buildFfmpegArgs;

// Finish <dir>/video.mkv (two HEVC tracks, zero-based VFR) into
// <dir>/capture.mp4 with the clip WAVs mixed in at their absolute
// starts. Returns the byte length of capture.mp4. Throws (leaving
// video.mkv in place and no temporary files behind) on any invalid
// argument, a missing capture source, an existing capture.mp4, or an
// ffmpeg failure.
export async function finishMovie(dir, clips, durationMs) {
  const validated = validateFinishMovieArgs(dir, clips, durationMs);
  const videoPath = path.join(validated.dir, 'video.mkv');
  const finalPath = path.join(validated.dir, 'capture.mp4');

  let dirStat;
  try {
    dirStat = await stat(validated.dir);
  } catch (err) {
    throw new Error(`dir is not accessible: ${validated.dir} (${err.code || err.message})`);
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`dir is not a directory: ${validated.dir}`);
  }
  let videoStat;
  try {
    videoStat = await stat(videoPath);
  } catch (err) {
    throw new Error(`video.mkv not found in ${validated.dir} (${err.code || err.message})`);
  }
  if (!videoStat.isFile()) {
    throw new Error(`video.mkv is not a file: ${videoPath}`);
  }
  if (!(videoStat.size > 0)) {
    throw new Error(`video.mkv is empty: ${videoPath}`);
  }
  let finalExists;
  try {
    finalExists = await pathExists(finalPath);
  } catch (err) {
    throw new Error(`cannot inspect capture.mp4 in ${validated.dir} (${err.code || err.message})`);
  }
  if (finalExists) {
    throw new Error(`capture.mp4 already exists in ${validated.dir}; refusing to overwrite`);
  }

  const token = randomUUID();
  const clipPaths = validated.clips.map(
    (_, index) => path.join(validated.dir, `.mac-audio-${token}-clip-${index}.wav`),
  );
  const tmpOutputPath = path.join(validated.dir, `.capture-${token}.tmp.mp4`);
  const writtenClipPaths = [];
  let tmpOutputMayExist = false;
  try {
    if (await pathExists(tmpOutputPath)) {
      throw new Error(`temporary output already exists: ${tmpOutputPath}`);
    }
    // From here on a file at tmpOutputPath can only be the one this
    // invocation created, so the finally cleanup may remove it.
    tmpOutputMayExist = true;
    for (let index = 0; index < validated.clips.length; index++) {
      await writeFile(clipPaths[index], validated.clips[index].wav, { flag: 'wx' });
      writtenClipPaths.push(clipPaths[index]);
    }
    const args = buildFfmpegArgs({
      videoPath,
      wavPaths: clipPaths,
      startsMs: validated.clips.map((clip) => clip.ms),
      durationMs: validated.durationMs,
      outputPath: tmpOutputPath,
    });
    try {
      await execFileAsync('ffmpeg', args, {
        shell: false,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (err) {
      const detail = [err && err.stderr, err && err.stdout]
        .map((value) => String(value || '').trim())
        .filter(Boolean)
        .join('\n')
        .trim()
        .slice(-MAX_FFMPEG_STDERR_CHARS);
      const wrapped = new Error(
        `ffmpeg failed while creating capture.mp4${detail ? `: ${detail}` : ''}`,
      );
      wrapped.cause = err;
      throw wrapped;
    }
    let outputStat;
    try {
      outputStat = await stat(tmpOutputPath);
    } catch (err) {
      throw new Error(`ffmpeg did not produce a temporary output (${err.code || err.message})`);
    }
    if (!outputStat.isFile() || !(outputStat.size > 0)) {
      throw new Error('ffmpeg produced an empty capture.mp4; refusing to publish it');
    }
    // Atomic publish without overwrite: link(2) fails rather than
    // replacing an existing capture.mp4, and the complete faststart
    // file appears at the final name in a single step.
    try {
      await link(tmpOutputPath, finalPath);
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        throw new Error(
          `capture.mp4 already exists in ${validated.dir}; refusing to overwrite`,
        );
      }
      throw new Error(`failed to publish capture.mp4 atomically (${err.code || err.message})`);
    }
    return outputStat.size;
  } finally {
    const temporaryPaths = [...writtenClipPaths];
    if (tmpOutputMayExist) temporaryPaths.push(tmpOutputPath);
    await Promise.allSettled(temporaryPaths.map((temporaryPath) => unlink(temporaryPath)));
  }
}
