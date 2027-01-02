# Bedside rounds on Quest 3

Face Robert Hayes, the seated patient, or Maria Alvarez, the nurse beside
him. When speech starts, the Mac uses your head direction to select the
speaker, renders the room and both animated actors, transcribes locally,
generates an in-character reply, and returns synchronized audio and video
to Quest Browser.

This is a fictional training scenario. Use synthetic cases only. Generated
answers can be wrong. The original procedural demo remains at `/basic.html`.

[Watch two minutes of bedside rounds](docs/bedside-rounds.mp4) ·
[Run the recorded scenario](QUEST-TEST.md) · [Asset credits](assets/NOTICE.md)

## Quickstart (Apple Silicon Mac)

Use an Apple Silicon Mac with the Xcode command line tools and Homebrew.
Enable Developer Mode on Quest 3, connect a USB data cable, and accept the
USB debugging prompt inside the headset. Keep both devices on the same
trusted Wi-Fi network. Run these commands from the **repository root**.

```sh
make demo-setup    # one-time: tools, pinned models, bundled assets
make demo-doctor   # check the machine; prints the resolved profile
make demo          # foreground: whole stack + viewer, talk to the actors
```

Stop the interactive demo with Ctrl-C. Make may print `Error 130` for
this intentional interrupt. Each interactive launch opens a viewer tab.
Before recording, exit XR and close any extra demo tabs in Quest Browser
so at most one idle viewer remains. You can also record directly
after setup. Each take gets its own folder under
`examples/clinical-exam-demo/.evidence/` with `capture.mp4` and
`quest-voice-evidence.json`.

```sh
make demo-record
```

`make demo-record` plays the two-turn bedside-rounds scenario three times
(six synthetic turns) with `--record --repeat 3 --max-response-ms 2000`.
Pass extra runner options through `DEMO_ARGS`, always with a fresh absolute
output directory per take:

```sh
DEMO_ARGS='--out /absolute/freshdir' make demo-record
```

### What `make demo-setup` does

Prerequisites you install yourself first: an **arm64 Mac**, **Homebrew**,
and the **Xcode command line tools** (`xcode-select --install`).

Setup then installs anything missing automatically with Homebrew:
Node.js 22+ (with pnpm), Go 1.26, `uv` (which provides standalone Python
3.13 environments), `ffmpeg`, `adb`, `espeak-ng`, `llama.cpp`, and Chrome.
Set `DEMO_NO_BREW=1` to disable Homebrew installs (missing tools then fail
loudly instead of being installed).

Setup downloads **≈2.93 GB of pinned model files** (see
`demo-models.json`: the Qwen3 LLM, MLX Whisper, and Kokoro voices) plus
script/pnpm/Python dependencies, and copies the pinned assets in `assets/`
into the runtime locations: actor GLBs and `.cxrhair` grooms, equipment
GLBs, and the bundled strand-hair modules. Hashes are pinned in
`assets/sha256.json`; terms are in `assets/NOTICE.md`. **No OpenClinXR
checkout is needed.** The Quest test harness is bundled too
(`test/iwer_quest_host_inject.js` plus the `iwer` npm package); an external
`IWSDK_HARNESS_DIR` is an optional override only — see `QUEST-TEST.md`.

### Example run

On an M1 Max and a physical Quest 3 over Wi-Fi, a clean checkout ran six
synthetic questions with fresh speech synthesis. All six reached the
intended actor and returned local Qwen replies with aligned visemes.
The median delay from the end of the question to decoded audio on
Quest was **1.31 s**, with a maximum of **1.40 s**. The Quest drew
62.8 frames/s on average. The Mac recorded 65.2 frames/s at 2176 × 2176
per eye. Both eyes shared all 7,023 timestamps. There were zero draw
errors and five audio buffer underruns. These are measurements from one
run. Hardware, network conditions and the questions affect the result.

The linked preview shows the left eye at 800 × 800 and 30 fps with mixed
audio. The full recording keeps both original HEVC streams.

### Profiles

`DEMO_PROFILE` selects the render/stream profile; `make demo-doctor`
reports the resolved values for your Mac:

| profile | per-eye raster | bitrate/eye | host pacing |
|---|---|---|---|
| `high` | 2176 | 15 Mbps | 72 Hz |
| `balanced` | 2048 | 15 Mbps | 72 Hz |
| `light` | 1792 | 15 Mbps | 72 Hz |

```sh
DEMO_PROFILE=high make demo        # or balanced | light
```

`auto` (the default) picks a profile from chip and RAM. Explicit
`CLINIC_RASTER` / `CLINIC_BITRATE` / `CLINIC_HOST_HZ` overrides win over
the profile. The Mac normally warps pictures before encoding them. `make demo-record`
turns that off, because the recorder keeps the encoder's pictures. If you record from a
stack you started yourself, start it with `CLINIC_FOVEATION=off`.

### In the headset

Connect the Quest by USB (the viewer is served over `adb reverse` on
localhost; media uses WebTransport to the Mac — keep the headset awake, on
the same LAN, and allow UDP 4433). Press **Enter XR / Connect**, grant
microphone access, look at whoever you are addressing until the marker
appears by their shoulder, then speak: ask Robert “Where does it hurt and
how bad is it?”, then turn to Maria for “What are his latest vital signs?”.
If it stays silent, check the marker, the microphone, and Wi-Fi. After
restarting the host, reopen the viewer to refresh its connection details.

### Between learners

The clinic keeps one encounter until you reset it. Before the next learner
starts, run this on the Mac:

```sh
curl -fsS -X POST http://127.0.0.1:2567/hook/reset
```

It clears the chart, ECG request, transcript, dialogue history, stored speech
and motion, and stops a reply that is still playing. Replies still being
generated for the previous learner are discarded. Open pages stay connected.
The reset itself logs and saves nothing. It does not delete recordings or
evidence files made with `make demo-record`.

Joining, leaving or losing the network never resets the encounter, so a
headset that reconnects continues where it was.

## How the demo is used

- **Desktop:** drag to orbit, type in the Ask box, optionally pin **Speak
  to** (empty = head direction). Enter VR when ready; squeeze advances
  the phase.
- **Headset:** look at whoever you are addressing and hold them briefly.
  The status line shows `gaze · voice-stage`, e.g. `patient · listening`.
- **Routing** (`routeActor` in `llm-actor.mjs`): explicit names/directives
  first (“Nurse, …”, trailing “… nurse”); then the gaze lock; then strong
  clinical-topic words (vitals/ECG/chart/labs/orders → nurse;
  symptoms/history/pain/meds → patient); then head gaze for ambiguous
  follow-ups; then last actor / `vitals` phase / patient default.
- **Speech in:** the headset mic arrives over the viewer connection; the
  bridge VAD-segments it, snapshots gaze at speech **onset** (a mid-
  utterance look-away cannot re-route), transcribes via STT, and posts to
  the room. With `CLINIC_REQUIRE_GAZE=1` (set by the supervisor), mic
  utterances without a real onset gaze snapshot are skipped before STT;
  typed text is never gated.
- **Speech out:** the bridge drains pending TTS, synthesizes speech, and
  posts it back; only the speaking humanoid lip-syncs. While a reply plays,
  mic input is inhibited (plus a tail, `BRIDGE_ECHO_TAIL_MS`), so the bridge
  never transcribes its own voice. The viewer taps only the page
  `AudioContext` — do not add a second system tap.
- **Expression:** each actor rests on the `affect` baseline in
  `clips/clinical-script.json`. While a line plays, the strongest cue whose
  phrases that actor affirms in it takes over; questions and denials never
  count. `case-affect.mjs` picks the cue and `public/actor-affect.mjs` maps it
  to face morphs. The expressions have had no clinical review.
- **Fallback:** if the LLM is unset/unreachable, scripted lines from
  `clips/clinical-script.json` answer instead. `replySource`
  (`llm`|`scripted`, in state and `/health`) always says which answered.
- **Privacy:** speech services stay on loopback, the host runs with
  `--no-trace`, and no audio is persisted by the services. The test harness
  writes its evidence (fixtures, transcripts, metrics, screenshots) to its
  output directory — inform participants before enabling microphones.

## Diagnostics

After setup, use `make demo-check` from the repository root to verify
all nine staged assets, all seven model files, the installer and both
question recordings. This works offline without a headset.

- `make demo-doctor` — offline-first machine/profile check (starts no
  services, downloads nothing).
- [Quest recording guide](QUEST-TEST.md) — the instrumented Quest harness, its assertions, and
  the host/viewer diagnostic counters for stalls, underruns, and latency.
- [Cast guide](ACTORS.md) — what the actor assets are and where they come from.

## Developer details (optional, external development only)

None of this is needed for the quickstart above; it is for working on the
demo itself or with external checkouts.

Run pieces individually from this directory:

```sh
npm start                              # exam server, http://127.0.0.1:2567/
npm run bridge -- --demo-stdin         # type examinee lines, actors reply
npm run clinic                         # supervisor: LLM/STT/TTS :18791/:18794/:18793, exam :2567, host :8080, voice bridge
npm run quest                          # Quest Browser viewer (adb reverse)
node --test test/demo.test.mjs test/quest-viewer.test.mjs test/server-voice-gaze.test.mjs
python3 test/test_demo_models.py       # offline model installer checks
python3 test/test_stt_service.py       # shared STT HTTP/PCM validation, no model
node --test test/quest-proof.test.mjs  # static Quest-runner proof checks, no headset
```

Speech legs (all loopback): MLX Whisper STT (`STT-MLX.md`, port 18794;
CPU fallback in `STT.md`, port 18792) and Kokoro TTS (`SPEECH.md`). The
bridge is pointed with `STT_BASE_URL` / `SPEECH_LOCAL_URL`; without STT,
mic audio is ignored and typed/browser speech still works.

Useful overrides: `STT_MODEL` (e.g. the Small English Whisper model —
cache it before offline startup), `CLINIC_EARLY_STT=1` (transcribe during
trailing silence), `CLINIC_FAST_DIALOG=1` (stable per-actor prompt reuse),
`CLINIC_HOST_HZ=60|72|90` (host pacing; 90/omitted = pose-driven),
`CLINIC_LOW_LATENCY` / `CLINIC_DRAFT=0`, `SPEECH_CACHE=0` (time fresh
synthesis), `CLINIC_WARMUP=0` (skip supervisor priming), `STT_CLINICAL_VOCAB=0`
(disable the Whisper vocabulary hint). Higher per-eye rasters sharpen text
but cost GPU/transport headroom; reduce the raster if head turns become
uneven, and check actual layer dimensions in viewer metrics. The bedside
monitor uses mipmaps, larger labels, and thicker traces.

Optional external development only: regenerating actors/equipment/strands
from a separate OpenClinXR checkout (`prepare-actors.mjs`,
`prepare-equipment.mjs`, `prepare-strands.mjs`, selected via
`OPENCLINXR_RUNTIME_CHECKOUT` / `OPENCLINXR_HUMANOIDS_DIR`), and the
offscreen stereo-throughput comparison (`node test/stereo/serve-throughput.mjs`,
same page on Mac and Quest; excludes transport, speech, and inference).
The normal setup path needs none of this — see `ACTORS.md`.

## Files

`server.mjs` room + HTTP hooks + static host · `llm-actor.mjs` local-LLM
dialogue (thinking strictly off, hidden-truth guardrail, scripted fallback)
· `responder.mjs` + `clips/clinical-script.json` · `case-affect.mjs` +
`public/actor-affect.mjs` facial expression · `vad.mjs` · `gaze.mjs` ·
`visemes.mjs` · `voice-bridge.mjs` · `start-clinic.mjs` supervisor ·
`clinic-profile.mjs` · `demo-doctor.mjs` · `demo-launch.mjs` foreground
launcher · `quest-viewer.mjs` · `public/bedside.mjs` default scene ·
`public/room-sync.mjs` room state to playback ·
`public/basic.html` original procedural scene · `public/clinical-cast.mjs` +
`clinical-room.mjs` · `public/bedside-audio.mjs` · `test/` offline + harness
tests · `assets/` pinned runtime assets (see `assets/NOTICE.md`).
