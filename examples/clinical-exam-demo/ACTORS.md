# Clinical Exam Demo — GLB Actors

The patient and nurse are real clothed adult humanoids used offline by the
Three.js `GLTFLoader`. The default bedside scene (`/` → `public/bedside.mjs`)
**requires** these files — there is no procedural fallback; without them the
page reports “Room unavailable” and links to `/basic.html`.

## Runtime assets (normal path)

`make demo-setup` from the repository root copies the pinned runtime GLBs
from `assets/actors/` into place — no OpenClinXR checkout is needed:

- `mpfb-gown-ed-robert-hayes.glb` — Robert Hayes, the patient (4 animation
  clips)
- `mpfb-clinical-nurse-adult.glb` — Maria Alvarez, the nurse (2 animation
  clips)
- `mpfb-gown-ed-robert-hayes.cxrhair`, `mpfb-clinical-nurse-adult.cxrhair`
  — bundled strand-hair grooms, plus `strand-hair.json`

SHA-256 hashes for every pinned asset are in `assets/sha256.json`. Terms,
licences, and attribution for these assets are authoritative in
**`assets/NOTICE.md`** — check there before sharing recordings or exports.

## Rig / visemes

- glTF 2.0 binary, Y-up, one skin per actor; embedded clips above are kept
  (idle/conversation), with the gaze/anim layer driven additively on top.
- 15 named viseme morphs per body: `viseme_sil, viseme_aa, viseme_CH,
  viseme_DD, viseme_E, viseme_FF, viseme_I, viseme_kk, viseme_nn, viseme_O,
  viseme_PP, viseme_RR, viseme_SS, viseme_TH, viseme_U` (plus FACS
  mouth/eye/brow/nose targets), mapped from OVR codes in `viseme-map.json`
  (`sil→viseme_sil, PP→viseme_PP, FF→viseme_FF, TH→viseme_TH, DD→viseme_DD,
  kk→viseme_kk, CH→viseme_CH, SS→viseme_SS, nn→viseme_nn, RR→viseme_RR,
  aa→viseme_aa, E→viseme_E, ih→viseme_I, oh→viseme_O, ou→viseme_U`).
- Renderer (`public/clinical-cast.mjs`): loads both GLBs with `GLTFLoader`,
  seats the patient by offsetting the model root (do not rebake the pose),
  and drives `viseme_*` weights from `GET /tts/visemes.json`.

## Optional external development only

Regenerating the actors from a separate OpenClinXR checkout is **not**
needed for the normal demo (no checkout, no network in `make demo-setup`
beyond the pinned downloads). For development only,
`node prepare-actors.mjs [--src <humanoids-dir>] [--out <dir>] [--check]`
copies from `$OPENCLINXR_HUMANOIDS_DIR` (explicit, never auto-switched;
sources are read-only and never edited) into `public/actors/`
(`patient.glb`, `nurse.glb`, `manifest.json`, `viseme-map.json`, all
gitignored). Verify offline with
`node --test test/demo.test.mjs test/server-voice-gaze.test.mjs`.
Provenance/terms for regenerated assets are recorded in the manifest; the
bundled `assets/` copies above remain the supported runtime path.
