// Monitor clarity at distance: static source checks (no GPU/DOM).
// Run with: npm test (node --test test/*.test.mjs)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(HERE, "..", "public", "clinical-room.mjs"), "utf8");

test("monitor texture uses trilinear mipmaps + modest anisotropy", () => {
  assert.ok(/screenTex\.generateMipmaps\s*=\s*true/.test(SRC), "generateMipmaps must be true");
  assert.ok(/LinearMipmapLinearFilter/.test(SRC), "minFilter must be trilinear");
  const m = SRC.match(/screenTex\.anisotropy\s*=\s*(\d+)/);
  assert.ok(m, "screen anisotropy must be set");
  const aniso = Number(m[1]);
  assert.ok(aniso >= 4 && aniso <= 8, `anisotropy ${aniso} should be modest 4..8`);
  assert.ok(!/screenTex\.generateMipmaps\s*=\s*false/.test(SRC), "no disabled mipmaps");
});

test("ECG trace uses heavier strokes and a coarser grid", () => {
  // Main trace stroke.
  assert.ok(/S\.lineWidth\s*=\s*7;/.test(SRC), "ECG trace should be 7px");
  // Coarse grid spacing (was gx+=44, gy+=34).
  const gx = SRC.match(/gx\s*\+=\s*(\d+)/);
  const gy = SRC.match(/gy\s*\+=\s*(\d+)/);
  assert.ok(gx && Number(gx[1]) >= 80, `grid gx step ${gx?.[1]} should be >= 80`);
  assert.ok(gy && Number(gy[1]) >= 60, `grid gy step ${gy?.[1]} should be >= 60`);
  // Pleth mini-trace thickened (was 3).
  assert.ok(/S\.lineWidth\s*=\s*5;/.test(SRC), "pleth stroke should be 5px");
});

test("essential labels are larger and high-contrast", () => {
  for (const label of ["HR  bpm", "SpO2  %", "NIBP  mmHg", "TEMP"]) {
    assert.ok(SRC.includes(label), `missing label ${label}`);
  }
  // Vital labels (with units) are 38px bold for distance legibility.
  const label38 = (SRC.match(/700 38px system-ui, sans-serif/g) || []).length;
  assert.ok(label38 >= 4, `expected >=4 vital labels at 38px, found ${label38}`);
  assert.ok(/S\.font\s*=\s*"700 72px/.test(SRC), "NIBP/TEMP values should be 72px");
  assert.ok(/S\.font\s*=\s*"700 108px/.test(SRC), "HR value stays 108px");
  assert.ok(/S\.font\s*=\s*"700 88px/.test(SRC), "SpO2 value stays 88px");
  assert.ok(/S\.font\s*=\s*"700 32px/.test(SRC) && /S\.fillText\(label/.test(SRC), "trace lead label should be 32px");
  // Status pills use larger 32px text (pill default).
  assert.ok(/function pill\(.*700 32px/.test(SRC), "status pills should default to 32px");
});

test("all case facts are preserved with no disclosure before charted", () => {
  assert.ok(/hr:\s*92/.test(SRC), "HR 92 missing");
  assert.ok(/sys:\s*138/.test(SRC), "sys 138 missing");
  assert.ok(/dia:\s*86/.test(SRC), "dia 86 missing");
  assert.ok(/spo2:\s*97/.test(SRC), "spo2 97 missing");
  assert.ok(/tempC:\s*36\.8/.test(SRC), "temp 36.8 missing");
  assert.ok(SRC.includes("Awaiting vitals"), "empty-state placeholder missing");
  assert.ok(SRC.includes("Awaiting pulse"), "partial-state placeholder missing");
  assert.ok(SRC.includes("Ask the nurse"), "nurse direction missing");
  assert.ok(!SRC.includes("Vitals pending"), "tiny overlapping pending line must be gone");
  assert.ok(SRC.includes("ECG requested"), "ECG requested disclosure missing");
  assert.ok(SRC.includes('"--"'), "gated -- placeholder missing");
  assert.ok(SRC.includes("--/--"), "gated BP placeholder missing");
  // Reply-source tracking stays in code (refresh/sig logic) but is never
  // rendered as an engineering pill.
  assert.ok(/return "replay"/.test(SRC), "replay source mapping missing");
  assert.ok(/return "scripted"/.test(SRC), "scripted source mapping missing");
  assert.ok(/return "local-llm"/.test(SRC), "local-llm source mapping missing");
  assert.ok(/sourceOf\(state\)/.test(SRC), "sourceOf must still feed refresh logic");
  // No engineering source pills on the glass.
  assert.ok(!SRC.includes('"LOCAL LLM"'), "LOCAL LLM pill must be gone");
  assert.ok(!SRC.includes('"SCRIPTED"'), "SCRIPTED pill must be gone");
  assert.ok(!SRC.includes('"SOURCE'), "SOURCE pill must be gone");
  assert.ok(!SRC.includes('"REPEAT"'), "REPEAT pill must be gone");
});

test("absent pulse shows a large readable placeholder, not a blank box", () => {
  // Trace stays gated on a disclosed pulse (no clinical data before disclosure).
  assert.ok(/if\s*\(hr\)\s*\{[\s\S]{0,300}traceStrip/.test(SRC), "trace must stay gated on hr");
  // Placeholder branch fills the same plot rect with large centred type.
  assert.ok(/Awaiting vitals/.test(SRC) && /Awaiting pulse/.test(SRC), "placeholder must cover empty and partial states");
  assert.ok(/700 56px[^;]*;[\s\S]{0,160}Awaiting|Awaiting[\s\S]{0,160}700 56px/.test(SRC) || (/S\.font\s*=\s*"700 56px/.test(SRC) && SRC.includes("awaiting")), "placeholder title should be large (56px)");
  assert.ok(/S\.font\s*=\s*"600 40px/.test(SRC), "placeholder subtitle should be large (40px)");
  // The old tiny line sat ~10px above the status pills and overlapped them.
  assert.ok(!/Vitals pending/.test(SRC), "tiny pending line must be removed");
  assert.ok(!/rowY\s*\+\s*rowH\s*-\s*2\s*\+\s*24/.test(SRC), "overlapping status-gap text position must be gone");
  // ECG request stays visible: trace lead label when tracing, large
  // placeholder subtitle while still awaiting the pulse.
  assert.ok(SRC.includes("II · ECG requested"), "trace should label an ECG request");
  assert.ok(SRC.includes("ECG requested — ask the nurse"), "placeholder should carry an ECG request");
});

test("clinical status replaces engineering gaze/source labels", () => {
  // Comment-aware: comments never reach the glass, so strip them before
  // checking rendered strings. The old brittle check matched a comment.
  const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(/function roleLabel\(/.test(CODE), "roleLabel helper missing");
  assert.ok(/function careActivity\(/.test(CODE), "careActivity helper missing");
  assert.ok(/function monitorStatus\(/.test(CODE), "monitorStatus helper missing");
  assert.ok(/roleLabel\(state,/.test(CODE), "role pill must use roleLabel");
  assert.ok(/careActivity\(\{/.test(CODE), "activity pill must use careActivity");
  assert.ok(/monitorStatus\(chart,/.test(CODE), "third pill must use monitorStatus");
  for (const label of ['"NURSE"', '"PATIENT"', '"TEAM"', '"LISTENING"', '"SPEAKING"', '"PREPARING"', '"READY"', '"MONITORING"', '"AWAITING VITALS"', '"AWAITING PULSE"', '"ECG REQUESTED"']) {
    assert.ok(CODE.includes(label), `clinical label ${label} missing`);
  }
  // Requested only, never ready: no clinical fabrication.
  assert.ok(!CODE.includes("ECG READY") && !SRC.includes('"ECG READY"'), "ECG READY must be gone");
  // Duplicated engineering labels are gone from rendered code.
  for (const debug of ["GAZE ·", "LOCAL LLM", "SCRIPTED", "SOURCE ·", "REPEAT", "HEARING YOU", "TRANSCRIBING", "PREP VOICE", "RESPONDING", "STANDBY", "PROCESSING"]) {
    assert.ok(!CODE.includes(debug), `debug label ${debug} must be gone`);
  }
  assert.ok(!/via \$\{engine\}/.test(CODE), "redundant engine hint must be gone");
  assert.ok(!/bedside monitor/i.test(CODE), "old footer fallback must be gone from rendered code");
  // Header: fixed title from x=24 plus a bounded phase pill at the right.
  assert.ok(/pill\(W - 224,\s*14,\s*200,\s*44/.test(CODE), "phase pill must stay bounded at the header right");
  // Listening is quiet and steady: no blinking red in status or LED.
  assert.ok(!CODE.includes("#b91c1c") && !CODE.includes("0xff4444") && !CODE.includes("0x551111"), "blinking red must be gone");
  assert.ok(CODE.includes("#475569"), "listening should use a quiet steady fill");

  // Behavioral: run the actual pure helpers from source with no DOM.
  const extract = (name) => {
    const m = SRC.match(new RegExp(`function ${name}[\\s\\S]*?\\n  \\}`));
    assert.ok(m, `${name} helper body missing`);
    return m[0];
  };
  const helperSrc = `${extract("roleLabel")}\n${extract("careActivity")}\n${extract("monitorStatus")}\nreturn { roleLabel, careActivity, monitorStatus };`;
  const helpers = new Function(helperSrc)();
  // ECG requested outranks vitals gating, including partial charting.
  assert.equal(helpers.monitorStatus("", false), "AWAITING VITALS");
  assert.equal(helpers.monitorStatus("HR 92", false), "MONITORING");
  assert.equal(helpers.monitorStatus("", true), "ECG REQUESTED");
  assert.equal(helpers.monitorStatus("BP 138/86", true), "ECG REQUESTED");
  assert.equal(helpers.monitorStatus("HR 92 BP 138/86", true), "ECG REQUESTED");
  // Live speaking/processing beats stale activeActor.
  assert.equal(helpers.roleLabel({ nurseState: "speaking", activeActor: "patient" }, "", ""), "NURSE");
  assert.equal(helpers.roleLabel({ patientState: "thinking", activeActor: "nurse" }, "", ""), "PATIENT");
  assert.equal(helpers.roleLabel({ activeActor: "nurse" }, "", ""), "TEAM");
  assert.equal(helpers.roleLabel({ activeActor: "patient" }, "", ""), "TEAM");
  assert.equal(helpers.roleLabel({}, "", "nurse"), "NURSE");
  // Care activity prioritizes live signals.
  assert.equal(helpers.careActivity({ listening: true, processing: true, speaker: "nurse", speaking: true }), "LISTENING");
  assert.equal(helpers.careActivity({ listening: false, processing: false, speaker: "nurse", speaking: false }), "SPEAKING");
  assert.equal(helpers.careActivity({ listening: false, processing: true, speaker: "", speaking: false }), "PREPARING");
  assert.equal(helpers.careActivity({ listening: false, processing: false, speaker: "", speaking: false }), "READY");
});

test("dialogue shows two readable word-wrapped lines", () => {
  const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  // Footer wraps the latest dialogue to at most two full-width lines,
  // shrinking 40px to 36/34px only as needed (no single-line truncation).
  assert.ok(/function wrapLines\(/.test(CODE), "wrapLines helper missing");
  assert.ok(/function footerLines\(/.test(CODE), "footerLines helper missing");
  assert.ok(/function lastLine\(/.test(CODE), "lastLine helper missing");
  assert.ok(/function cleanDialogueText\(/.test(CODE), "dialogue sanitizer missing");
  assert.ok(/text = lastLine\(state\)[\s\S]*cachedFooter = footerLines\(text\)/.test(CODE), "footer must fit the latest line");
  assert.ok(/W\s*-\s*48/.test(CODE), "footer must use full width");
  assert.ok(/dialogue\[0\]/.test(CODE) && /dialogue\[1\]/.test(CODE), "footer must draw two dialogue lines");
  assert.ok(!/fitLine\(lastLine\(state\)/.test(CODE), "footer must not single-line truncate dialogue");
  // Behavioral: run actual wrap/footer/sanitize helpers with a stub measure.
  const extract = (name) => {
    const m = SRC.match(new RegExp(`function ${name}[\\s\\S]*?\\n  \\}`));
    assert.ok(m, `${name} helper body missing`);
    return m[0];
  };
  const stubFactory = () => {
    const stub = {
      _font: "600 40px system-ui, sans-serif",
      measureText(t) {
        const m = /(\d+)px/.exec(this._font || "");
        const size = m ? Number(m[1]) : 40;
        return { width: String(t).length * size * 0.5 };
      },
    };
    Object.defineProperty(stub, "font", {
      get() { return this._font; },
      set(v) { this._font = v; },
    });
    return stub;
  };
  const harness = `
    ${extract("cleanDialogueText")}
    ${extract("wrapLines")}
    ${extract("lastLine")}
    ${extract("footerLines")}
    return { cleanDialogueText, wrapLines, lastLine, footerLines };
  `;
  const runWith = (W, S) => new Function("S", "W", harness)(S, W);
  const fns = runWith(1024, stubFactory());
  // Typical ~100-char nurse vitals reading fits in two lines at 34-36px.
  const vitalsText = "Your vitals are pulse 92, blood pressure 138 over 86, oxygen 97 percent, temperature 36.8 degrees.";
  const nurseLine = `Nurse: ${vitalsText}`;
  assert.ok(nurseLine.length >= 95 && nurseLine.length <= 115, `typical line should be ~100 chars, got ${nurseLine.length}`);
  const fitted = fns.footerLines(nurseLine);
  assert.ok(fitted.lines.length <= 2, `100-char line must fit in 2 lines, got ${JSON.stringify(fitted.lines)}`);
  assert.ok(/600 (34|36)px/.test(fitted.font) || /600 40px/.test(fitted.font), `footer font should shrink 40 to 34-36 only as needed, got ${fitted.font}`);
  if (fitted.font.includes("40px")) {
    // If it claims 40px fits, prove it really fits without trimming.
    const raw40 = fns.wrapLines(nurseLine, 1024 - 48, "600 40px system-ui, sans-serif", 99);
    assert.ok(raw40.length <= 2, "40px claim must actually fit in 2 lines");
  }
  assert.equal(fitted.lines.join(" "), nurseLine);
  const narrow = fns.wrapLines("abc WWWWWWWW tail", 60, "600 40px system-ui", 2);
  assert.ok(narrow.every(line => line.length >= 1 && line.length <= 3));
  // Words are never split across lines.
  const sourceWords = nurseLine.split(/\s+/);
  for (const line of fitted.lines) {
    const clean = line.endsWith("…") ? line.slice(0, -1).trimEnd() : line;
    for (const tok of clean.split(" ").filter(Boolean)) {
      assert.ok(sourceWords.includes(tok), `mid-word clip produced ${JSON.stringify(tok)}`);
    }
  }
  // Raw prompts and engine tags never reach the glass.
  assert.equal(fns.lastLine({ transcript: [{ role: "user", text: "raw prompt hello" }] }), "");
  assert.equal(fns.lastLine({ transcript: [{ role: "system", text: "transcribing..." }] }), "");
  assert.ok(fns.lastLine({ transcript: [{ role: "nurse", text: vitalsText }] }).startsWith("Nurse: "), "nurse vitals must be shown");
  for (const text of ["I'm listening, doctor.", "Sorry, I'm having trouble hearing you.", "He is awake and responding normally.", "I am processing what happened."]) {
    assert.equal(fns.lastLine({ activeLine: text, transcript: [{ role: "patient", text: "Previous reply" }] }), text);
    for (const role of ["patient", "nurse"]) {
      const label = role === "patient" ? "Patient" : "Nurse";
      assert.equal(fns.lastLine({ activeLine: `${label}: ${text}` }), `${label}: ${text}`);
      assert.equal(fns.lastLine({ transcript: [{ role, text }] }), `${label}: ${text}`);
    }
  }
  for (const role of ["examinee", "clinician"]) {
    assert.equal(fns.lastLine({ transcript: [{ role: "patient", text: "Previous reply" }, { role, text: "Raw learner prompt" }] }), "Patient: Previous reply");
    assert.equal(fns.lastLine({ transcript: [{ role, text: "Raw learner prompt" }] }), "");
  }
  assert.equal(fns.lastLine({ activeLine: "[speaking] I'm listening, doctor. [done]" }), "I'm listening, doctor.");
  assert.equal(fns.lastLine({ activeLine: "No E C G result is available yet." }), "No ECG result is available yet.");
  assert.ok(fns.lastLine({ activeLine: `Nurse: ${vitalsText}` }).startsWith("Nurse: "), "activeLine nurse vitals must be shown");
});

test("word wrap is measured and never clips mid-word", () => {
  // Helpers measure with the canvas and split on whitespace.
  assert.ok(/function fitLine\(/.test(SRC), "fitLine helper missing");
  assert.ok(/split\(\/\\s\+\//.test(SRC), "wrapping must split on whitespace");
  assert.ok(/measureText\(cand/.test(SRC), "wrapping must measure candidate lines");
  assert.ok(/lastIndexOf\(" "\)/.test(SRC), "overflow trim must retreat to a word boundary");
  // Pill labels are word-aware fitted, never drawn raw when over-wide.
  assert.ok(/measureText\(label\)\.width\s*>\s*w - 28/.test(SRC), "pill must truncate long labels");
  assert.ok(/fitLine\(label,\s*w - 28/.test(SRC), "pill must fitLine long labels");
  // Long placeholder lines are fitted, never drawn raw.
  assert.ok(/fitLine\(awaiting,\s*PLOT\.w - 48/.test(SRC), "placeholder title must be fitted to the plot");
  assert.ok(/fitLine\(urge,\s*PLOT\.w - 48/.test(SRC), "placeholder subtitle must be fitted to the plot");
  // Vitals values are measured to fit their boxes (large sizes kept).
  assert.ok(/fitLine\(hr \? String\(CASE_VITALS\.hr\)/.test(SRC), "HR value must be measured to fit");
  assert.ok(/fitLine\(spo2 \? String\(CASE_VITALS\.spo2\)/.test(SRC), "SpO2 value must be measured to fit");
  assert.ok(/fitLine\(\s*bp \?/.test(SRC), "NIBP value must be measured to fit");
  assert.ok(/fitLine\(\s*temp \?/.test(SRC), "TEMP value must be measured to fit");

  // Behavioral: run the same word-boundary contract with a stub measure
  // (10px per char) to prove words are never split and width always fits.
  const stub = { measureText: (t) => ({ width: String(t).length * 10 }) };
  const wrapRef = (text, maxWidth, maxLines = 2) => {
    const words = String(text ?? "").split(/\s+/).filter(Boolean);
    if (words.length === 0) return [""];
    const lines = [];
    let cur = "";
    for (const w of words) {
      const cand = cur ? `${cur} ${w}` : w;
      if (stub.measureText(cand).width <= maxWidth) cur = cand;
      else {
        if (cur) lines.push(cur);
        cur = w;
      }
    }
    if (cur) lines.push(cur);
    if (lines.length <= maxLines) return lines;
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1];
    while (last && stub.measureText(`${last}…`).width > maxWidth) {
      const sp = last.lastIndexOf(" ");
      if (sp <= 0) break;
      last = last.slice(0, sp);
    }
    kept[maxLines - 1] = `${last}…`;
    return kept;
  };
  const cases = [
    "Nurse: your pulse looks steady today",
    "Patient: I have had chest tightness since yesterday afternoon",
    "Nurse: ECG requested ask the nurse",
  ];
  for (const text of cases) {
    const lines = wrapRef(text, 200, 2);
    assert.ok(lines.length <= 2, `expected <=2 lines for ${JSON.stringify(text)}`);
    const sourceWords = text.split(/\s+/);
    for (const line of lines) {
      assert.ok(stub.measureText(line).width <= 210, `line overflows: ${JSON.stringify(line)}`);
      const clean = line.endsWith("…") ? line.slice(0, -1).trimEnd() : line;
      for (const tok of clean.split(" ").filter(Boolean)) {
        assert.ok(sourceWords.includes(tok), `mid-word clip produced ${JSON.stringify(tok)}`);
      }
    }
  }
});

test("monitor/door/splash geometry avoids occlusion and z-fighting", () => {
  // Screen floats 43mm proud of the housing front face.
  assert.ok(/screenMesh\.translateZ\(0\.043\)/.test(SRC), "screen must float 43mm off housing");
  // Door sign proud of the slab inner face (2.56), not buried at 2.585.
  const sign = SRC.match(/signMesh\.position\.set\(([\d.]+),\s*1\.66,\s*0\.4\)/);
  assert.ok(sign, "door sign position missing");
  assert.ok(Number(sign[1]) < 2.56, `door sign x=${sign[1]} must be room-side of slab face 2.56`);
  // Splash back face not coplanar with wall front (-3.20).
  const splash = SRC.match(/splashMesh\.position\.set\(1\.80,\s*1\.30,\s*(-[\d.]+)\)/);
  assert.ok(splash, "splash position missing");
  assert.ok(Number(splash[1]) > -3.19, `splash z=${splash[1]} must clear wall face -3.20`);
  // Visor stays behind the screen face along the face normal: front =
  // dz*cos(yaw) + depth/2 <= 0.043, with depth 0.08 at MON.z - 0.01.
  const visor = SRC.match(/boxAt\(B\.plastic,\s*0\.78,\s*0\.05,\s*([\d.]+),\s*MON\.x,\s*MON\.screenY\s*\+\s*0\.29,\s*MON\.z\s*([+-])\s*([\d.]+)/);
  assert.ok(visor, "visor geometry missing");
  const vDepth = Number(visor[1]);
  const vDz = Number(visor[3]) * (visor[2] === "-" ? -1 : 1);
  assert.equal(vDepth, 0.08, `visor depth=${vDepth} should be 0.08`);
  assert.equal(vDz, -0.01, `visor dz=${vDz} should be -0.01`);
  const monYaw = SRC.match(/const MON\s*=\s*\{[^}]*yaw:\s*([\d.]+)/);
  assert.ok(monYaw, "MON yaw missing for visor check");
  const yawRad = Number(monYaw[1]);
  const vFront = vDz * Math.cos(yawRad) + vDepth / 2;
  assert.ok(vFront <= 0.043 + 1e-9, `visor front ${vFront.toFixed(4)} must stay behind screen face 0.043`);
});

test("monitor stand moved closer and faces viewer without actor collision", () => {
  const mon = SRC.match(/const MON\s*=\s*\{\s*x:\s*(-[\d.]+),\s*z:\s*(-[\d.]+),\s*yaw:\s*([\d.]+)/);
  assert.ok(mon, "MON position missing");
  const mx = Number(mon[1]), mz = Number(mon[2]), yaw = Number(mon[3]);
  assert.ok(Math.abs(mx - -0.88) < 0.03, `MON x=${mx} should be ~-0.88`);
  assert.ok(Math.abs(mz - -1.12) < 0.03, `MON z=${mz} should be ~-1.12`);
  assert.ok(Math.abs(yaw - 0.64) < 0.05, `MON yaw=${yaw} should be ~0.64`);
  // Clear of patient (-0.38,-1.65), stool (-1.32,-0.52), table nose (z=-1.28).
  const dPatient = Math.hypot(mx - -0.38, mz - -1.65);
  assert.ok(dPatient > 0.6, `MON too close to patient (${dPatient.toFixed(2)}m)`);
  const dStool = Math.hypot(mx - -1.32, mz - -0.52);
  assert.ok(dStool > 0.6, `MON too close to stool (${dStool.toFixed(2)}m)`);
  assert.ok(mz > -1.28, `MON z=${mz} must stay ahead of table nose -1.28`);
});

test("dynamic status and bounded update budget are preserved", () => {
  assert.ok(/const DRAW_EVERY = 0\.06/.test(SRC), "DRAW_EVERY 0.06 (~16Hz) must hold");
  assert.ok(/time - lastDraw >= DRAW_EVERY/.test(SRC), "bounded redraw gate must hold");
  assert.ok(SRC.includes("speakerOf(state)") && SRC.includes("sourceOf(state)"), "dynamic speaker/source must hold");
  assert.ok(SRC.includes("LISTENING") && SRC.includes("SPEAKING"), "clinical activity must hold");
  assert.ok(/ledMat\.color\.setHex/.test(SRC), "LED status must hold");
});

test("no external assets for the room", () => {
  assert.ok(!/fetch\(|new Image\(|https?:\/\//.test(SRC), "room must stay procedural with no external assets");
});
