# QUEST-TEST.md — Reproducible instrumented physical-Quest voice test

Runner: `examples/clinical-exam-demo/test/quest-voice-e2e.mjs`, plus
offline proof tests in `test/quest-proof.test.mjs`. True mic path only —
no HTTP speech shortcuts.

## What it proves

Synthetic fixtures play through a page-injected `MediaStreamDestination` in
the physical Quest's Browser tab → Q72M mulaw uplink → host VAD/Whisper →
gaze-routed LLM → TTS → real Q72A decoded audio measured in-page (tapped
worklet frames plus post-worklet analyser), plus fresh aligned visemes,
nonzero WAV, and `drawErrors: 0`.

Simulated input, real transport: the runner supplies WAV files or macOS
`say` output, but it travels the real headset mic uplink and audio
downlink — never `POST /hook/utterance`, `/hook/speak`, or `/hook/advance`.
Repeats and soak (`--repeat` / `--long` / `--idle`) are no-wearer
stability: the headset stays put while the runner aims gaze synthetically.

## Normal path (repo root)

```sh
make demo-record
# extra runner options, with a FRESH ABSOLUTE output dir per take:
DEMO_ARGS='--out /absolute/freshdir' make demo-record
```

`make demo-record` is foreground: it starts the whole stack and the Quest
viewer, then runs the bedside-rounds scenario (2 turns) with
`--record --repeat 3 --max-response-ms 2000` — six synthetic turns — and
stops everything it started when finished or interrupted. It needs a
pinned setup first (`make demo-setup`; check with `make demo-doctor`).

The harness is bundled: `test/iwer_quest_host_inject.js` and the `iwer`
npm package. Setting `IWSDK_HARNESS_DIR` to an external directory
containing `node_modules/iwer/build/iwer.min.js` plus
`iwer_quest_host_inject.js` is an **optional override for external
development only** — the normal path needs no external harness.

## Manual invocation (advanced)

For driving an already-running stack yourself (e.g. `make demo` in another
terminal), or custom scenarios:

```sh
cd examples/clinical-exam-demo
node test/quest-voice-e2e.mjs [--out <dir>] [--pairs smoke|extended|clinical] \
  [--repeat N] [--long] [--idle <seconds>] [--scenario <path/to/scenario.json>]
node test/quest-voice-e2e.mjs --scenario scenarios/bedside-rounds/scenario.json --check  # offline validation, no headset
node --check test/quest-voice-e2e.mjs   # offline syntax check (no services)
node --test test/quest-proof.test.mjs   # offline proof tests (no headset/services)
```

Prerequisites the runner does **not** set up: the full stack already up
(exam `:2567`, host `:8080`, voice bridge, STT, TTS, local LLM) plus the
viewer; a physical Quest whose Browser holds the viewer tab at exactly
`http://127.0.0.1:8080/`, exposed over a loopback CDP endpoint
(`CDP_URL`, default `http://127.0.0.1:19222/json`; e.g.
`adb forward tcp:19222 localabstract:chrome_devtools_remote` — remove the
forward afterwards if you created it). The runner picks the **single**
matching tab, injects the host driver plus synthetic-mic prelude, aims
head gaze at patient/nurse, and plays fixture audio through the synthetic
stream. It never touches ADB, headset services, permissions, or a physical
microphone.

Key environment variables (full table in older revisions of this file;
loopback only throughout):

| var | default | notes |
|---|---|---|
| `IWSDK_HARNESS_DIR` | bundled `test/` harness | optional external override only |
| `CDP_URL` | `http://127.0.0.1:19222/json` | loopback only |
| `HOST_BASE` / `EXAM_DEMO_URL` | `http://127.0.0.1:8080` / `:2567` | must stay `127.0.0.1` |
| `EVIDENCE_DIR`\|`OUT_DIR` / `--out` | `<demo>/.evidence/quest-voice-e2e-*` | fresh dir per run recommended |
| `FIX_VOICE` | system voice | `say -v` voice for fixtures |
| `SKIP_FIXTURES=1` | off | reuse existing `fixture_*.wav` in out dir |
| `QUEST_E2E_PAIRS` / `--pairs` | `smoke` | see question sets below |
| `QUEST_E2E_REPEAT` / `--repeat` | `1` (`3` with `--long`) | 1..10 loops, no-wearer stability |
| `QUEST_E2E_IDLE_S` / `--idle` | `0` | post-run soak 0..600 s with viewer up |
| `QUEST_E2E_SNAPSHOTS` | on | `0` omits PNG snapshots (timing unchanged) |
| `QUEST_E2E_TIMEOUT_MS` | `240000` | global fail-closed cap |

No `ws` install needed: uses the project's existing `ws` if resolvable,
else Node ≥ 22 built-in `WebSocket`.

### Scenarios and question sets

A scenario JSON has a `title` and ordered `turns`; each turn needs a unique
lowercase `name`, a `target` of `patient` or `nurse`, the intended `text`,
and a relative mono 16 kHz WAV (0.25–20 s) under the scenario directory —
omit `wav` to synthesize with macOS `say`. Optional `expect` (required
reply phrases) and `pauseMs`. `text` is the scoring reference; only audio
enters the mic stream. Validate offline first with `--check`. Use synthetic
cases or approved test recordings only — local evidence can contain spoken
words, replies, the visible chart, and both sides of the audio.

- `smoke` (default): 2 neutral gaze-routed turns (“Hello, how are you
  feeling this morning?” → patient; “And you, …?” → nurse). No keywords, so
  only head gaze selects the actor.
- `extended`: the 2 above + 2 neutral variants.
- `clinical`: gaze-only clinical turns with expected-answer comparison —
  patient pressure question expects `6 of 10` + `pressure`; nurse vitals
  expects `138` + `86`.
- `scenarios/bedside-assessment`: the six questions in the website's video.
  The arm raise needs the optional `motion-mlx.py` service running and
  `MOTION_LOCAL_URL` pointing at it; without it the other replies still work.
- `--repeat N` / `--long`: loops the set (long defaults to 3); per-turn and
  aggregate timing/perf land in `evidence.perf`.
- `--idle S`: keeps the viewer up for `S` seconds after the turns, then
  snapshots soak metrics (`soakClean` asserts `drawErrors === 0`).

## Recording on the Mac (`--record`)

`--record` adds smooth simulated camera turns and a final look at the
monitor, and writes `capture.mp4` locally: two HEVC eye tracks at the
original per-eye resolution (left eye is default) plus a mixed audio track
(question fixtures + original reply WAVs, timed by the actor playback
clock). Frames come from the encoder before transport/reprojection; a
local socket copies compressed packets without a second encode. Track
real render timestamps, including variable pacing during inference; allow
disk space for the temporary `video.mkv` plus the MP4. Use a fresh output
directory per take, keep recordings to ten turns including repeats, and
check `movie.recoveries` / `movie.maxLossGapMs` before publishing (a
missing eye triggers a synchronized keyframe; recovery fails after 500 ms
or on a third incident). The latency gate still measures decoded audio on
the physical Quest. `movie.pans` / `movie.events` carry the Mac turn
timing; the bedside turns last 2 s and the final monitor turn 3.4 s.
Still PNGs default off for recordings (`QUEST_E2E_SNAPSHOTS=1` to enable).

For a single-eye browser preview after recording:

```sh
ffmpeg -i <outdir>/capture.mp4 -map 0:v:0 -map 0:a:0 \
  -vf scale=1440:1440:flags=lanczos -c:v libx264 -pix_fmt yuv420p -crf 17 \
  -fps_mode vfr -c:a copy -movflags +faststart <outdir>/preview.mp4
```

Diagnostic alternative: `--record-quest` uses the older headset-side
`capture.webm` (1280 × 670 side-by-side, up to 30 fps, decoded playout
audio; check `movie.mode` / `movie.probeError` for the six-fps fallback).

Timing checks: launch with fresh synthesis (`SPEECH_CACHE=0`), then run
with `--repeat 3 --record --max-response-ms 2000`. The exclusive limit
applies to every observed end-of-question → decoded-playback interval; a
missing measurement fails. Inspect `responseSummary` (median, nearest-rank
p95, worst, count below limit) alongside the transcript/content/actor/
audio/viseme assertions. Low-latency behaviours (`CLINIC_LOW_LATENCY`,
`CLINIC_DRAFT`) are developer options — see README “Developer details”.

## Assertions (all must hold; fail-closed)

Per turn (counters reset before each):

- Q72M uplink grew (`micTx.after > micTx.before`, chunks grew,
  `micPeakRms > 0.05` — fixture actually played through the synthetic mic).
- Q72A decoded energy: `play.packets > 0`, `play.peak > 0.004`,
  `wavBytes > 8000`.
- Post-worklet analyser live **during** the response: `analyserMaxRms > 0.001`.
- LLM provenance + actor: `replySource === 'llm'`, `activeActor === target`,
  non-empty `activeLine`.
- Nurse voice: nurse lines must not match first-person **symptom** patterns
  (“I'm feeling …”, “my chest …”, “I take …medication…”); benign
  first-person (“I'm Maria”, “I have the chart”) passes — a failure is an
  LLM/prompt bug, not a test waiver.
- Visemes fresh/valid/aligned: non-empty, codes in the OVR set, `t`
  monotonic within duration, `track.ttsVersion === health`,
  `track.actor === target`.
- Render clean: `drawErrors === 0`, `appDrawHz > 0`; `ttsVersion` bumped.
- Gaze: `gazeBefore` and `gazeAtSpeak` both equal the target (two stable
  samples), and pose read-back `aimDot > 0.98`.
- Clinical mode only: reply contains the expected fragments.

Run-level (fail-closed even with zero turns — empty evidence never passes):

- `sufficientTurns`: `turns.length >= pairs × repeat`.
- Any SIGINT/SIGTERM or the global deadline records `evidence.interrupted`
  and forces `pass: false` (cleanup still runs).
- Restore: injected scripts are removed and the tab navigates back to the
  native viewer URL (mic on) **without clicking Start**; a failed restore
  records `restoredNative: false` and fails. The runner never calls
  `process.exit()` on this path.
- Soak (only with `--idle > 0`): `soakClean` (`drawErrors === 0`).

`replySource` absent (older demo server) forces the LLM assert false with a
`replySourceNote` instead of masking it.

## Fail-closed / safety

- Single exact viewer tab only: origin `http://127.0.0.1:8080` **and** path
  `/` (query allowed), type `page`, with a debugger URL. Zero or 2+ matches
  abort — a live user session is never hijacked. No `localhost` alias, LAN,
  or remote tab is ever driven.
- Synthetic mic only: the injected `getUserMedia` override returns the
  synthetic stream once armed and throws otherwise; it never calls the
  native implementation and never touches permissions, ADB, or any
  physical microphone. Missing override aborts before Start.
- No `POST /hook/*` anywhere (only `GET /health`, `/tts/visemes.json`,
  `/tts/current.wav`). Timeouts on every CDP send (10 s), page eval (15 s),
  HTTP (5–8 s), and turn wait (18.5 s), plus a global cap.

## Outputs (all in the out dir)

- `quest-voice-evidence.json` — fixture WAV **lengths** (never audio
  bytes), per-turn audio/metrics/visemes (`gazeBefore`, `gazeAtSpeak`,
  `aimDot`, underrun deltas before/pre-snapshot/at-next, `finalUnderruns`),
  `quietGap` when `--idle > 0`, per-turn + aggregate asserts, `pass`,
  `interrupted`, `restore`, `clinical` results, `soak`, `perf`.
- `fixture_<name>.wav` — `say`-rendered 16 kHz mono fixtures.
- `quest-voice-turn<N>_<actor>.png` — per-turn snapshots (omitted when
  `QUEST_E2E_SNAPSHOTS=0`; `screenshot` is then `null`).

## Diagnostic counters (read-only; no hardware claims)

- Host `GET /api/status` (`StatusSnapshot` in the transport server):
  `framesSent/dropped[2]` with by-cause splits
  (`Queue/AwaitKey/Admission/BadHeader/Net`, summing to `framesDropped`),
  `soloIDRRetries`, `sendQueueDepth`, `eyeWaitingKey`,
  `posesReceived/inputsReceived/feedbackPackets`,
  `audioDownPackets/audioMicPackets`,
  `audioMicVoicedPackets/audioMicBytesWritten/audioMicRms/micCodec`,
  `targetBitrateBps/controllerState/wifiHealth`, `hostFPS/hostGpuMsP50/P90`,
  `foveationTier/K`, `renderScalePct`.
- Viewer `#metrics`: `appDrawHz` (app-draw cadence, not compositor vsync),
  `paired/submitted`, `eyeDecodedAgeMs/PoseSeq/SampleMs`,
  `eyePresentedPoseSeq/SampleMs` (last app-draw submit, not display),
  `orphanOutputs/reconfigures/drawErrors`, `ingressStallsOver30ms`,
  `rttP95Ms`, `audio{bufferMs/underruns/overruns/trims/speakerRx/micTx}`.

Synthetic fixtures plus these counters show transport behaviour on your
machine; they are not native Quest timing or hardware validation. Image
quality follows the active `DEMO_PROFILE` raster (same raster on host and
viewer/runner); higher rasters sharpen text but cost headroom — check
decoded eye dimensions and the combined stereo layer against the expected
values for the requested raster, and judge optical clarity/comfort with a
wearer.

Latency/stall notes: `stalls` counts turns with `bufferMs > 200 ms`;
`underruns` is cumulative from startup, so a positive count alone cannot
show a reply sounded broken — use the per-turn before/pre-snapshot/at-next
deltas (the pre-snapshot→next delta isolates snapshot + cooldown cost;
`QUEST_E2E_SNAPSHOTS=0` tests that cost). `ttsLatencyMs` includes polling
delay; `postFixturePlaybackMs` is the observed first post-worklet analyser
edge after the scheduled fixture end (25 ms in-page sampler; null when
unavailable, never inferred from polling). Neither establishes the exact
time sound reached the listener. `nodeRssMB` is runner RSS; `heapUsed` is
page `performance.memory` if present. `--idle` soak `quietGap` is
informational only and never gates `pass`.

## Troubleshooting

| symptom | cause / fix |
|---|---|
| harness dir errors | bundled harness is the default; only set `IWSDK_HARNESS_DIR` to an external dir with `iwer.min.js` + inject script when intentionally overriding |
| `no 127.0.0.1:8080/ viewer tab` | open the viewer on exactly `http://127.0.0.1:8080/` (path `/`) |
| `2 ... viewer tabs (refusing to pick one)` | close extra viewer tabs so exactly one matches |
| `no synthetic media override` | prelude blocked; reload the tab, retry |
| `missing fixture … SKIP_FIXTURES` | `say` unavailable; pre-place wavs or unset `SKIP_FIXTURES` |
| `replySource missing` | older demo server; upgrade, result stays PARTIAL |
| nurse voice assert fails | model spoke a first-person symptom as the nurse; LLM/prompt fix, not a waiver |
| global timeout / PARTIAL | read `quest-voice-evidence.json` `perTurn` to see which leg failed |

## Optional external development only

Rebuilding the renderer/strands or swapping in actors from a separate
OpenClinXR checkout (`OPENCLINXR_RUNTIME_CHECKOUT`, `npm run strands`,
`window.__clinicHair` diagnostics, `?hair=cards`) is a developer-only path
and is **not** part of the normal bundled-asset demo — see `ACTORS.md` and
README “Developer details”. The supported runtime path uses the pinned
`assets/` copies installed by `make demo-setup`.
