#!/usr/bin/env node
// mic-stream-client.mjs -- Track 2 example consumer for
// GET /api/mic/stream (see internal/transport/mic_stream.go).
//
// Zero dependencies (Node >= 18 global fetch): connects to the Quest 3
// microphone PCM stream at 16 kHz mono PCM16LE, sends
// Authorization: Bearer $OPENCLOUDXR_TOKEN, and either
//   * reports live RMS / peak levels on stderr (default), or
//   * pipes raw s16le PCM to stdout with --raw for Whisper / Deepgram /
//     ffmpeg (binary lands on stdout, all diagnostics stay on stderr).
//
// Examples:
//   OPENCLOUDXR_TOKEN=... node examples/mic-stream-client.mjs
//   OPENCLOUDXR_TOKEN=... node examples/mic-stream-client.mjs --raw \
//     | ffmpeg -f s16le -ar 16000 -ac 1 -i - -ar 16000 out.wav
//   node examples/mic-stream-client.mjs --raw --url=http://127.0.0.1:8080 \
//     | whisper --model tiny --language en -f - --output_format txt -
//   OPENCLOUDXR_BASE_URL=https://192.168.1.10:8080 \
//     OPENCLOUDXR_TOKEN=... node examples/mic-stream-client.mjs --duration=30
//
// Flags: --raw | --rate=16000|48000 | --url=BASE | --duration=SECONDS (0 = forever)
// Env:   OPENCLOUDXR_TOKEN, OPENCLOUDXR_BASE_URL (default http://127.0.0.1:8080)
// Ctrl-C stops cleanly. When the clinician mutes the mic (POST /api/mic),
// the server keeps the socket open and sends all-zero silence; unmuting
// resumes live PCM on the next chunk. No reconnect logic is needed for mute.

let baseUrl = process.env.OPENCLOUDXR_BASE_URL ?? "http://127.0.0.1:8080";
let rate = 16000;
let rawOut = false;
let durationSec = 0;

for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === "--raw") {
    rawOut = true;
  } else if (arg === "--help" || arg === "-h") {
    console.error(
      "usage: mic-stream-client.mjs [--raw] [--rate=16000|48000] [--url=BASE] [--duration=SECONDS]",
    );
    process.exit(0);
  } else if (arg.startsWith("--rate=")) {
    rate = Number(arg.slice("--rate=".length));
  } else if (arg.startsWith("--url=")) {
    baseUrl = arg.slice("--url=".length);
  } else if (arg.startsWith("--duration=")) {
    durationSec = Number(arg.slice("--duration=".length));
  } else {
    console.error(`unknown argument: ${arg} (try --help)`);
    process.exit(2);
  }
}
if (rate !== 16000 && rate !== 48000) {
  console.error(`--rate must be 16000 or 48000, got ${rate}`);
  process.exit(2);
}
if (!Number.isFinite(durationSec) || durationSec < 0) {
  console.error(`--duration must be a non-negative number of seconds, got ${durationSec}`);
  process.exit(2);
}
baseUrl = baseUrl.replace(/\/+$/, "");

// The mic stream carries live clinical audio, so only loopback and private LAN
// hosts are allowed; the final URL is rebuilt from the validated origin plus a
// fixed pathname so user input can never select an arbitrary remote target.
function isLoopbackOrPrivateHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
    return true;
  }
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

const token = process.env.OPENCLOUDXR_TOKEN ?? "";
const headers = { Accept: "audio/L16" };
if (token) {
  headers.Authorization = `Bearer ${token}`;
} else {
  console.error(
    "warning: OPENCLOUDXR_TOKEN is not set; connecting without auth " +
      "(only works when the server runs in open dev mode)",
  );
}

const controller = new AbortController();
let interrupted = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    interrupted = true;
    controller.abort();
  });
}

async function main() {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`--url must use http: or https:, got ${parsed.protocol}`);
  }
  if (!parsed.hostname) {
    throw new Error("--url must include a non-empty hostname");
  }
  if (!isLoopbackOrPrivateHost(parsed.hostname)) {
    throw new Error(
      `--url host must be loopback or a private LAN address, got ${parsed.hostname}`,
    );
  }
  const url = `${parsed.origin}/api/mic/stream?rate=${rate}`;
  const resp = await fetch(url, { headers, signal: controller.signal });
  if (!resp.ok || !resp.body) {
    // The server returns a bodyless 401 for bad/missing credentials, so
    // there is never audio (or an error document) to consume here.
    console.error(`mic stream failed: HTTP ${resp.status} from ${url}`);
    process.exitCode = 1;
    return;
  }
  const expectedType = `audio/L16; rate=${rate}; channels=1`;
  const gotType = resp.headers.get("content-type") ?? "";
  if (gotType !== expectedType) {
    console.error(
      `warning: Content-Type ${JSON.stringify(gotType)}, expected ${JSON.stringify(expectedType)}`,
    );
  }
  console.error(`connected to ${url} (${gotType}); Ctrl-C to stop`);

  const reader = resp.body.getReader();
  const startedAt = Date.now();
  let pending = Buffer.alloc(0); // odd trailing byte carried across reads
  let totalSamples = 0;

  // Live level window (reported at most ~2x/sec, on stderr only).
  let winCount = 0;
  let winSumSq = 0;
  let winPeak = 0;
  let lastReport = Date.now();

  for (;;) {
    // Race each read against the --duration deadline so a silent stream
    // (e.g. no headset audio yet) still stops on time instead of blocking
    // in read() forever.
    let result;
    if (durationSec > 0) {
      const remainingMs = durationSec * 1000 - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        controller.abort();
        break;
      }
      let timer;
      result = await Promise.race([
        reader.read(),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timeout: true }), remainingMs);
        }),
      ]);
      clearTimeout(timer);
      if (result.timeout) {
        controller.abort();
        break;
      }
    } else {
      result = await reader.read();
    }
    const { done, value } = result;
    if (done) break;
    if (!value || value.byteLength === 0) continue;

    // Re-align to whole int16 samples: TCP/fetch may split a sample.
    pending =
      pending.byteLength === 0
        ? Buffer.from(value)
        : Buffer.concat([pending, Buffer.from(value)]);
    const evenLen = pending.byteLength - (pending.byteLength % 2);
    if (evenLen === 0) continue;
    const data = pending.subarray(0, evenLen);
    pending =
      evenLen < pending.byteLength
        ? Buffer.from(pending.subarray(evenLen))
        : Buffer.alloc(0);

    if (rawOut) {
      process.stdout.write(data); // raw s16le for whisper/ffmpeg/Deepgram
    } else {
      for (let off = 0; off + 1 < data.byteLength; off += 2) {
        const s = data.readInt16LE(off);
        const a = Math.abs(s);
        winSumSq += s * s;
        if (a > winPeak) winPeak = a;
        winCount++;
        totalSamples++;
      }
    }

    if (!rawOut && winCount > 0 && Date.now() - lastReport >= 500) {
      const rms = Math.sqrt(winSumSq / winCount) / 32768;
      const db = rms > 0 ? (20 * Math.log10(rms)).toFixed(1) : "-inf";
      console.error(
        `[mic] rate=${rate} rms=${rms.toFixed(4)} (${db} dBFS) ` +
          `peak=${(winPeak / 32768).toFixed(4)} samples=${totalSamples}`,
      );
      winCount = 0;
      winSumSq = 0;
      winPeak = 0;
      lastReport = Date.now();
    }
  }
}

try {
  await main();
} catch (err) {
  if (!interrupted) {
    console.error(`mic stream error: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}
if (interrupted) {
  console.error("stopped");
  process.exitCode = 130;
}
