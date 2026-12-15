# Clinical Exam Demo (Colyseus + Voice + WebXR)

Self-contained demo: a Colyseus exam room drives a 12-bone procedural
patient (WebGL2/WebXR) through intro → history → vitals → summary.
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
preset questions, Simulate Patient Speech, Advance Phase). In VR,
trigger (select) = prompt, squeeze = advance.

## Voice bridge

`npm run bridge` (default mode) streams
`GET ${OPENCLOUDXR_BASE_URL:-http://127.0.0.1:8080}/api/mic/stream?rate=16000`
with `Authorization: Bearer $OPENCLOUDXR_TOKEN`, VAD-segments speech
(20 ms frames, RMS > 0.02, 400 ms hang, 300 ms minimum), and replies via
the exam server. On 401/refused it logs once and keeps running.

Optional pluggable pieces (all degrade gracefully):

- `SPEECH_CPP_BIN` / `MULTIMODAL_CPP_BIN` / `whisper-cli` on PATH — STT,
  spawned as `[bin, -f, utt.wav]` with an 8 s timeout
  (`STT_ARGS_JSON` overrides the arg template, `{wav}` placeholder).
- `LLAMA_MODEL` + `/opt/homebrew/bin/llama-cli` — one-shot local LLM
  patient replies; any error falls back to `clips/clinical-script.json`.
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

## Files

`server.mjs` Colyseus room + HTTP hooks + static host ·
`responder.mjs` + `clips/clinical-script.json` scripted patient ·
`vad.mjs` energy VAD · `voice-bridge.mjs` mic/stdin bridge ·
`public/index.html` WebXR client · `test/demo.test.mjs` offline tests.
