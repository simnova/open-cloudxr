# Clinical Exam Demo (Colyseus + Voice + WebXR)

Self-contained demo: a Colyseus exam room drives two 12-bone procedural
humanoids — the patient (seated on the exam table) and the nurse
(standing bedside to the right, bright clinical coat) — through
intro → history → vitals → summary. The examinee (the person wearing
the Quest 3 headset) can speak, and both humanoids answer in character
via a local OpenAI-compatible LLM endpoint (thinking strictly off,
hidden-truth guardrail) or the scripted responder fallback.
No Go files touched; everything lives in this directory.

## Quickstart

```sh
cd examples/clinical-exam-demo
npm install
npm run vendor   # copy colyseus.js browser bundle into public/vendor/
npm start        # http://127.0.0.1:2567/  (PORT env to override)
npm run bridge -- --demo-stdin   # type clinician lines, patient replies
# in Quest Browser (via the OpenCloudXR host):
opencloudxr serve --url http://127.0.0.1:2567/
npm test         # offline: VAD, responder, anims, server hooks
```

Desktop: drag to orbit, use the buttons (Simulate Clinician Speech with
preset questions, Simulate Patient/Nurse Speech, Advance Phase), or tap
**Talk (Mic)** and speak. In VR, trigger (select) toggles listening,
squeeze = advance.

## Examinee speaks (Quest 3 headset + desktop)

- Browser **Talk (Mic)** toggle / push-to-talk uses the Web Speech API
  (`window.SpeechRecognition || window.webkitSpeechRecognition`) so the
  headset wearer can talk directly — no whisper binary required. The
  utterance goes over Colyseus `examinee_utterance` (or
  `POST /hook/utterance` `{role:"examinee"|"clinician", text}`; the two
  roles are identical). The server routes it (`routeActor` in
  `llm-actor.mjs`): vitals/ECG/chart/labs/orders → nurse;
  symptoms/history/pain/meds → patient.
- The room broadcasts `examinee_utterance` and queues the actor reply;
  `voice-bridge.mjs` drains it via `GET /hook/pending-tts`, synthesizes
  speech, and posts `/hook/speak {actor, text, anim, wavBase64, ttftMs,
  tokPerSec}` — only the speaking humanoid lip-syncs to
  `/tts/current.wav?v=<ttsVersion>`.
- VR bindings: controller **selectstart** toggles listening (or falls
  back to `prompt()` when SpeechRecognition is unavailable in the
  browser), **squeezestart** advances the phase.
- **Head-gaze targeting** (`gaze.mjs`, mirrored inline in the page): the
  client computes head position/forward every frame (XR `viewerPose` in
  VR, orbit eye/target on desktop), picks the patient/nurse inside a
  0.85-dot gaze cone, and sends `gaze {gazeActor}` (~5 Hz, on change;
  HUD shows `Gaze: Patient/Nurse/—`). Utterance payloads also carry
  `gazeActor`, so `routeActor` resolves ambiguous follow-ups ("how
  long…?") to whoever the examinee is looking at (explicit names and
  strong vitals/symptom keywords still win). Both humanoids then make
  hierarchical eye-to-eye gaze (`applyLookAt` in `public/index.html`,
  every frame, zero allocation): a speaking actor — or one the examinee
  is looking at — locks onto the examinee's eyes (`_headPos`); when the
  other humanoid is speaking, the listener turns body+head+pupils to the
  speaker's eyes instead; otherwise both keep gentle examinee awareness
  (0.35 gain). The yaw is distributed spine/chest first (patient 18% to
  ±22°, standing nurse 28% to ±38°, Y-only, so shoulders turn too), then
  neck/head carry the remainder (clamped ±35° yaw / ±18° pitch), and any
  residual shifts the iris/pupil discs on white sclera spheres (clamped
  ±18° yaw / ±12° pitch) — pupils centred means the head turn locked on.
- **Viseme lip-sync** (`visemes.mjs`, OVR codes): `POST /hook/speak`
  auto-generates phoneme-timestamped visemes from text + WAV RMS (quiet
  regions snap to `sil`) and serves the track at
  `GET /tts/visemes.json?v=<ttsVersion>` (`{ttsVersion, actor,
  durationSec, visemes}`; 404 before the first speak). External engines
  (speech.cpp / Rhubarb / Piper) can instead POST
  `/hook/speak {visemes: [{t, v, open?, wide?, round?}]}` — values are
  validated/clamped and the track is preserved for the mouth bar.
- ExamState keeps the backward-compatible fields (`examPhase`,
  `actorState`, `currentAnim`, `transcript`, `activeLine`, `lipAmps`,
  `ttsVersion` — mirroring the active actor) and adds `activeActor`
  (`patient`|`nurse`), per-actor `patientAnim`/`patientState` +
  `nurseAnim`/`nurseState`, and `lastLlmStats {provider, model, ttftMs,
  tokPerSec}` (also exposed in `GET /health`; the HUD shows live
  local-llama latency when active).

## Local LLM actor dialogue (thinking strictly off)

Set the base URL (server and/or bridge process). Unset/unreachable →
clean fallback to `clips/clinical-script.json` with zero crash.

```sh
# Option A: llama.cpp server (Qwen3-4B-Q4_K_M, qwen3-8b, ...)
llama-server -m Qwen3-4B-Q4_K_M.gguf --port 8081 --host 127.0.0.1
export OPENCLINXR_LOCAL_LLAMA_BASE_URL=http://127.0.0.1:8081
export OPENCLINXR_LOCAL_LLAMA_MODEL=qwen3-8b

# Option B: mlx-lm server (Qwen3.6-35B-A3B 4-bit)
python -m mlx_lm.server \
  --model mlx-community/Qwen3.6-35B-A3B-4bit --port 8081 --host 127.0.0.1
export OPENCLINXR_LOCAL_LLAMA_BASE_URL=http://127.0.0.1:8081/v1
export OPENCLINXR_LOCAL_LLAMA_MODEL=mlx-community/Qwen3.6-35B-A3B-4bit
```

- Base URL accepts `http://127.0.0.1:8081`, `.../v1`, or the full
  `.../v1/chat/completions`; it normalizes to `<base>/v1/chat/completions`.
- Model: `$OPENCLINXR_LOCAL_LLAMA_MODEL || $LOCAL_LLM_MODEL || qwen3-8b`
  (identical wiring for llama.cpp GGUF and mlx-lm 4-bit models).
- Thinking OFF, three ways: request body sends
  `chat_template_kwargs: { enable_thinking: false }`, Qwen user turns get
  a trailing `/no_think`, and any stray `<think>...</think>` block is
  stripped from the streamed reply before it is spoken.
- Streaming SSE measures exact TTFT (first content token, ms) and tok/s
  (completion tokens / decode duration), surfaced as `lastLlmStats`.
- Hidden-truth guardrail (system prompts in `llm-actor.mjs`): the
  patient prompt carries the private ground truth (58yo, exertional
  substernal chest pressure radiating to left jaw, diaphoresis,
  lisinopril, penicillin allergy; possible NSTEMI/ACS) and the nurse
  prompt holds chart vitals (BP 138/86, HR 92, SpO2 97%, temp 36.8C,
  ECG only when ordered). Neither reveals diagnosis, hidden symptoms,
  allergies, or vitals/results unless explicitly asked/ordered; both
  answer in 1–2 spoken sentences (≤35 words) for immediate TTS and pick
  an animation tag from `[idle, breathe, nod, cough, point_chest, wave]`.
- macOS `/usr/bin/say` voices per actor: nurse `Samantha`, patient
  `Daniel` (override with `$OPENCLINXR_NURSE_VOICE` /
  `$OPENCLINXR_PATIENT_VOICE`; missing named voices fall back to the
  default voice).

## Voice bridge

`npm run bridge` (default mode) streams
`GET ${OPENCLOUDXR_BASE_URL:-http://127.0.0.1:8080}/api/mic/stream?rate=16000`
with `Authorization: Bearer $OPENCLOUDXR_TOKEN`, VAD-segments speech
(20 ms frames, RMS > 0.02, 400 ms hang, 300 ms minimum), and replies via
the exam server. On 401/refused it logs once and keeps running.

Optional pluggable pieces (all degrade gracefully):

- `SPEECH_CPP_BIN` / `MULTIMODAL_CPP_BIN` / `whisper-cli` on PATH — STT,
  spawned as `[bin, -f, utt.wav]` with an 8 s timeout
  (`STT_ARGS_JSON` overrides the arg template, `{wav}` placeholder);
  or `$STT_BASE_URL` → `POST <base>/v1/audio/transcriptions`
  (`$STT_MODEL` optional).
- `OPENCLINXR_LOCAL_LLAMA_BASE_URL` + model (see above) — streamed
  local-llama/mlx-lm actor dialogue via `llm-actor.mjs`; unreachable or
  unset falls back to `clips/clinical-script.json`. Legacy `LLAMA_MODEL`
  + `/opt/homebrew/bin/llama-cli` one-shot is only used when the exam
  server is unreachable and no HTTP endpoint is configured.
- `SPEECH_TTS_BIN` (`[bin, -o, out.wav, text]`, or `TTS_ENABLED=1` +
  `TTS_ARGS_JSON` with `{wav}`/`{text}` for speech.cpp-style bins);
  otherwise macOS `/usr/bin/say -o … --data-format=LEI16@22050`, else a
  generated tone WAV.

## Animations

Drop-in replacements: overwrite any `public/anims/{idle,breathe,nod,
cough,point_chest,wave}.json` with a clip in the same format
(`{name, fps: 30, bones: [12 names], frames: [{q: [[x,y,z,w] ×12]}]}`,
local unit quaternions, Y-up right-handed) — e.g. exported from
kimodo-mlx — and reload the page. No code changes needed.

### Kimodo-MLX clips + additive gaze layer

Integration path: export from Kimodo-MLX to `public/anims/<name>.json`
in the format above (same 12-bone order as `BONE_NAMES`), add the name
to `loadClips()` in `public/index.html` if it is a new clip, and reload.
The eye-to-eye gaze layer is clip-agnostic and never fights the clip:
`sampleClip` slerps clip quaternions into each bone's `localQuat`, then
`applyLookAt` post-multiplies a small finite yaw/pitch turn onto
spine/chest/neck/head (`clipQuat * turnQuat`, `quatNormalize`-guarded,
NaN samples recover to identity), and `drawHumanoid` offsets the
iris/pupil discs by the residual eye angle. Pre-baked clips and
Kimodo-MLX JSON therefore blend cleanly through the same code path.

## Files

`server.mjs` Colyseus room (multi-humanoid ExamState) + HTTP hooks +
static host · `llm-actor.mjs` local-llama/mlx-lm patient+nurse dialogue
(guardrail, thinking-off, TTFT/tok-s, scripted fallback) ·
`responder.mjs` + `clips/clinical-script.json` scripted lines ·
`vad.mjs` energy VAD · `gaze.mjs` head-gaze targeting · `visemes.mjs`
text/WAV + external phoneme-timestamp visemes · `voice-bridge.mjs` mic/stdin/browser bridge
(per-actor say voices, pending-TTS drain) ·
`public/index.html` WebXR client (patient + nurse, Talk (Mic)) ·
`test/demo.test.mjs` offline tests (incl. mocked SSE LLM server).
