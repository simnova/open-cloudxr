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
while (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1);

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

const UNTRUSTED_CERT_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_GET_ISSUER_CERT",
  "CERT_UNTRUSTED",
]);

function sanitizeMessage(value) {
  let text = String(value ?? "").split(/\r?\n/, 1)[0];
  if (token) {
    text = text.split(token).join("[redacted]");
  }
  return text;
}

function collectCauseChain(err) {
  const chain = [];
  let current = err;
  for (let depth = 0; current && depth < 5; depth++) {
    chain.push(current);
    if (typeof current !== "object") break;
    current = current.cause;
  }
  return chain;
}

function formatErrorDetail(err) {
  const msg = sanitizeMessage(err?.message ?? err) || "unknown error";
  let detail = msg;
  const chain = collectCauseChain(err);
  const codes = chain
    .map((entry) => entry?.code)
    .filter((code) => typeof code === "string" && code.length > 0);
  const code = codes[0];
  const distinctCause = chain.find(
    (entry, index) =>
      index > 0 &&
      entry &&
      typeof entry.message === "string" &&
      entry.message !== msg,
  );
  const causeText = distinctCause
    ? sanitizeMessage(distinctCause.message)
    : "";
  const isUntrustedCert =
    codes.some((candidate) => UNTRUSTED_CERT_CODES.has(candidate)) ||
    /SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|CERT_UNTRUSTED/.test(
      codes.join(" "),
    ) ||
    /self-signed certificate|unable to verify.*certificate|certificate.*untrusted/i.test(
      `${msg} ${causeText}`,
    );
  // For certificate errors Node appends its own remediation advice after a
  // semicolon in the cause message; keep only the factual part before it so
  // the sole hint printed is the clinic-CA one below.
  const causeDetail = isUntrustedCert ? causeText.split(";")[0].trim() : causeText;
  if (code) {
    detail += causeDetail ? ` (${code}: ${causeDetail})` : ` (${code})`;
  } else if (causeDetail) {
    detail += ` (${causeDetail})`;
  }
  if (isUntrustedCert) {
    detail +=
      "; hint: set NODE_EXTRA_CA_CERTS=<clinic-config>/ca.crt so Node trusts the clinic CA";
  }
  return detail;
}

const controller = new AbortController();
let interrupted = false;
let serverEndedByServer = false;
let streamConnected = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    interrupted = true;
    controller.abort();
  });
}

// stdout (raw PCM for whisper/ffmpeg) can vanish or stall independently of
// the mic stream: record its errors instead of letting Node crash on an
// unhandled 'error' event, and abort the fetch so reads stop promptly.
let stdoutError = null;
let stdoutEpipe = false;
let stdoutClosed = false;
let abandonStdout = false;

// A reader that has gone away. Writing to a closed pipe gives EPIPE. When stdout
// is a socket, as it is under Node's child_process, macOS can give ENOTCONN and
// Linux ECONNRESET.
const READER_GONE = new Set(["EPIPE", "ENOTCONN", "ECONNRESET"]);

function recordStdoutError(err) {
  if (!err) return;
  if (READER_GONE.has(err.code)) {
    stdoutEpipe = true;
  } else if (!stdoutError) {
    stdoutError = err;
  }
  controller.abort();
}
process.stdout.on("error", recordStdoutError);
process.stdout.on("close", () => {
  if (!rawOut) return;
  stdoutClosed = true;
  controller.abort();
});

// Resolves on drain, but also on stdout error/close, abort (SIGINT/SIGTERM
// or any other controller.abort()) and the --duration deadline, so a
// stalled consumer can never hang the client.
function waitForStdoutDrain(deadlineAt) {
  return new Promise((resolve) => {
    if (
      stdoutError ||
      stdoutEpipe ||
      stdoutClosed ||
      controller.signal.aborted ||
      (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt)
    ) {
      resolve();
      return;
    }
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.stdout.off("drain", finish);
      process.stdout.off("error", finish);
      process.stdout.off("close", finish);
      controller.signal.removeEventListener("abort", finish);
      resolve();
    };
    process.stdout.on("drain", finish);
    process.stdout.on("error", finish);
    process.stdout.on("close", finish);
    controller.signal.addEventListener("abort", finish, { once: true });
    if (Number.isFinite(deadlineAt)) {
      timer = setTimeout(finish, Math.max(0, deadlineAt - Date.now()));
    }
  });
}

// Returns false when the caller must stop: stdout is gone/errored, the
// fetch was aborted, or the deadline passed while waiting for drain.
async function writeRaw(data, deadlineAt) {
  if (
    stdoutError ||
    stdoutEpipe ||
    stdoutClosed ||
    controller.signal.aborted
  ) {
    return false;
  }
  let canContinue;
  try {
    canContinue = process.stdout.write(data, (err) => {
      if (err) recordStdoutError(err);
    });
  } catch (err) {
    recordStdoutError(err);
    return false;
  }
  if (!canContinue) {
    await waitForStdoutDrain(deadlineAt);
  }
  if (
    stdoutError ||
    stdoutEpipe ||
    stdoutClosed ||
    controller.signal.aborted ||
    (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt)
  ) {
    return false;
  }
  return true;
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
  streamConnected = true;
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
        abandonStdout = true;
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
        abandonStdout = true;
        controller.abort();
        break;
      }
    } else {
      result = await reader.read();
    }
    const { done, value } = result;
    if (done) {
      if (
        !interrupted &&
        !stdoutEpipe &&
        !stdoutError &&
        !stdoutClosed &&
        !controller.signal.aborted &&
        !(durationSec > 0 && Date.now() - startedAt >= durationSec * 1000)
      ) {
        serverEndedByServer = true;
      }
      break;
    }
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
      // raw s16le for whisper/ffmpeg/Deepgram; honour backpressure so a
      // slow consumer pauses reads instead of buffering without limit.
      const deadlineAt =
        durationSec > 0 ? startedAt + durationSec * 1000 : Infinity;
      const flowing = await writeRaw(data, deadlineAt);
      if (!flowing) {
        abandonStdout = true;
        if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
          controller.abort();
        }
        break;
      }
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
  // Aborts caused by Ctrl-C, the --duration deadline, or a stdout failure
  // are reported (or, for EPIPE, silently accepted) below, not here.
  if (!interrupted && !stdoutEpipe && !stdoutError && !stdoutClosed) {
    // A failure while reading an established stream (e.g. the server drops
    // the connection mid-body) also means the server ended the stream, even
    // though it did not arrive as a clean end-of-body.
    if (streamConnected && err?.name !== "AbortError") {
      console.error("mic stream ended by server");
    }
    console.error(`mic stream error: ${formatErrorDetail(err)}`);
    process.exitCode = 1;
  }
}
if (interrupted) {
  console.error("stopped");
  process.exitCode = 130;
} else if (stdoutError) {
  console.error(`mic stream error: ${formatErrorDetail(stdoutError)}`);
  process.exitCode = 1;
} else if (serverEndedByServer) {
  console.error("mic stream ended by server");
  process.exitCode = 1;
} else if (stdoutEpipe || stdoutClosed) {
  // Consumer (whisper/ffmpeg/head) went away; that is a clean stop.
  process.exitCode = 0;
}
if (
  rawOut &&
  process.stdout.writableLength > 0 &&
  (abandonStdout || interrupted || stdoutError || stdoutEpipe || stdoutClosed)
) {
  // Pending writes to a stalled consumer keep the event loop alive even
  // though main() has finished (and process.stdout.destroy() does not
  // cancel them), so a forced stop with writes still buffered must exit
  // explicitly. Flush stderr first (bounded, in case stderr is stalled
  // too) so diagnostics are not truncated by process.exit(). When stdout
  // has drained, the process exits naturally and flushes as before.
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(finish, 500);
    process.stderr.write("", () => {
      clearTimeout(timer);
      finish();
    });
  });
  process.exit(process.exitCode ?? 0);
}
