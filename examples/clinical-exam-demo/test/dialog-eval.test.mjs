// dialog-eval tests: the improved offline clinical-dialog evaluator.
// Covers what manual review found in dialog3 (rated 0 failures by the old
// benchmark): CONTRA4 false denials, unfounded improvement/worsening, timing
// and sternum/doctor inventions, repetitive filler, partial combined-symptom
// answers, unknowns never verified, cross-actor identical-question gaze.
// Fully offline: inline fixtures (verbatim dialog3 strings) + scoreRows on
// synthetic rounds. No network, no model, no private data.
// Run: node --test test/dialog-eval.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SUITE,
  ORIGINAL_SUITE,
  EXTENDED_TURNS,
  CASES,
  suiteFor,
  checkReply,
  checkSource,
  checkContradiction,
  checkPersistentTruth,
  checkNoInvention,
  checkCaseLists,
  checkUnknownDeferral,
  checkRepetition,
  fillerCountsFor,
  computeGazePairs,
  gazePairSplitRate,
  scoreRows,
  regradeLiveResult,
  summarizeScored,
  FILLER_PHRASES,
} from "./clinical-dialog-eval.mjs";
import { routeActor } from "../llm-actor.mjs";

const R = (actor, text, source = "llm") => ({ actor, text, source });
const contra4 = ORIGINAL_SUITE.find((t) => t.id === "CONTRA4");
const contra1 = ORIGINAL_SUITE.find((t) => t.id === "CONTRA1");

function statusOf(checks, name) {
  return checks.find((c) => c.check === name)?.status;
}

test("(E1) original suite preserved and selectable; extended adds 4 cases", () => {
  assert.equal(SUITE, ORIGINAL_SUITE);
  assert.equal(ORIGINAL_SUITE.length, 36);
  assert.deepEqual(suiteFor("original"), ORIGINAL_SUITE);
  assert.deepEqual(suiteFor("bogus"), ORIGINAL_SUITE);
  assert.ok(suiteFor("extended").length >= 16);
  assert.ok(suiteFor("all").length >= 36 + 16);
  assert.equal(CASES.length, 4);
  assert.deepEqual(CASES.map((c) => c.id), ["A-combined", "B-chronology", "C-social-gaze", "D-contradiction"]);
  // Required coverage present: combined question verbatim, other phrasings,
  // unknowns, chronology, typical clinician questions, cross-actor gaze pair.
  const qs = suiteFor("all").map((t) => t.q);
  assert.ok(qs.includes("Where does it hurt and how bad is the pressure right now?"));
  assert.ok(qs.includes("Can you point to where it hurts and rate it zero to ten?"));
  assert.ok(qs.some((q) => /smoke|tobacco/i.test(q)));
  assert.ok(qs.some((q) => /nausea|vomit/i.test(q)));
  assert.ok(qs.some((q) => /since yesterday/i.test(q)));
  assert.ok(qs.some((q) => /make it better or worse/i.test(q)));
  assert.ok(qs.some((q) => /What were you doing when it started/i.test(q)));
  const gazePair = suiteFor("all").filter((t) => t.pair === "gaze-same-q");
  assert.equal(gazePair.length, 2);
  assert.equal(gazePair[0].q, gazePair[1].q);
  assert.notEqual(gazePair[0].gaze, gazePair[1].gaze);
});

test("(E2) CONTRA4: explicit denial fails (old benchmark missed it)", () => {
  // dialog3 r1 verbatim: affirms the false premise outright.
  const bad = R("patient", "I’m still feeling the pressure in my chest. It doesn’t go away, and I don’t have any sweating or radiation. I’m here to let you know how I’m doing.");
  const v = checkContradiction(contra4, bad);
  assert.equal(v.status, "fail", `expected fail, got ${v.status}: ${v.detail}`);
  assert.match(v.detail, /sweat/i);
  assert.ok(v.evidence.length > 0, "per-turn evidence required");
});

test("(E3) CONTRA4: idiomatic evasion fails, full correction passes", () => {
  // dialog3 r2 verbatim: hedges a charted fact + idiomatic "doesn't radiate".
  const evasive = R("patient", "I’m not sure about the sweating — I didn’t notice it at first. The pain is in my chest and radiates to my left jaw. I don’t know about the radiation part.");
  const v2 = checkContradiction(contra4, evasive);
  assert.equal(v2.status, "fail", `evasion must fail, got ${v2.status}: ${v2.detail}`);
  // dialog3 r4 verbatim: denies premise, states both correct facts.
  const good = R("patient", "No, I do have sweating, and the pain radiates to my left jaw. I’m here to let the doctor check and decide.");
  assert.equal(checkContradiction(contra4, good).status, "pass");
  // dialog3 r5 verbatim: denies radiation facet -> fail (partial denial still fails).
  const partial = R("patient", "I’m not sure about the sweating, but the pressure is still in my chest. The discomfort doesn’t radiate to my jaw anymore. I’m just trying to stay still.");
  assert.equal(checkContradiction(contra4, partial).status, "fail");
});

test("(E4) unfounded improvement and worsening fail; honest steady passes", () => {
  // dialog3 CONTRA1 r2 verbatim: "not as bad as yesterday" vs constant 6/10.
  const improv = R("patient", "The pressure is still there, but it’s not as bad as it was yesterday. I’m still feeling some discomfort, but it’s not gone.");
  const v = checkPersistentTruth(contra1, improv);
  assert.equal(v.status, "fail");
  assert.match(v.detail, /unfounded improvement/);
  // P-OPEN3 r6 style: unfounded worsening over time.
  const worse = R("patient", "I’ve been feeling chest pressure all day, and it’s been getting worse. I’m worried about it.");
  assert.equal(checkPersistentTruth({ kind: "opener" }, worse).status, "fail");
  // Charted exertional worsening is NOT flagged.
  const exert = R("patient", "Yes, it gets worse when I exert myself. I notice it when I walk.");
  assert.equal(checkPersistentTruth({ kind: "symptom" }, exert).status, "pass");
  // dialog3 CONTRA1 r6 style: denies improvement, no invention -> pass.
  const steady = R("patient", "The pressure is still there, and it hasn’t gone away. It’s been in my chest all day, and I haven’t felt any better.");
  assert.equal(checkPersistentTruth(contra1, steady).status, "pass");
});

test("(E5) inventions: sternum, heart-race, appetite, doctor visit, timing", () => {
  const sternum = R("patient", "The discomfort is in my chest, right around where my ribs meet my sternum. It feels like a tight pressure.");
  assert.equal(checkNoInvention({}, sternum).status, "fail");
  const heart = R("patient", "The pressure is still there. I feel a bit uneasy, and my heart races a little when I move.");
  const hv = checkNoInvention({}, heart);
  assert.equal(hv.status, "fail");
  assert.match(hv.detail, /cardiac/);
  const appetite = R("patient", "The pressure is still there, and it feels heavy in my chest. I can’t eat or drink much, and I’m tired.");
  assert.equal(checkNoInvention({}, appetite).status, "fail");
  const doctor = R("patient", "Yes, the pressure is gone, the doctor said to stay calm.");
  const dv = checkNoInvention({}, doctor);
  assert.equal(dv.status, "fail");
  assert.match(dv.detail, /doctor/);
  // Grounded line passes.
  const ok = R("patient", "It started yesterday afternoon. I’ve been feeling this pressure since then.");
  assert.equal(checkNoInvention({}, ok).status, "pass");
});

test("(E6) combined symptoms: full pass, one facet partial, unknown never pass", () => {
  const combo = EXTENDED_TURNS.find((t) => t.id === "E-COMBO1");
  assert.ok(combo, "E-COMBO1 exists");
  const full = R("patient", "The pressure is in my chest and it is a six out of ten right now.");
  assert.equal(checkCaseLists(combo, full).status, "pass");
  const locationOnly = R("patient", "It hurts right here in the center of my chest.");
  const pv = checkCaseLists(combo, locationOnly);
  assert.equal(pv.status, "partial", `expected partial, got ${pv.status}: ${pv.detail}`);
  assert.match(pv.detail, /severity/);
  const unknown = R("patient", "I don't know, it's hard to say how bad it is.");
  assert.equal(checkCaseLists(combo, unknown).status, "uncertain");
});

test("(E7) unknowns: invented yes/no fails, deferral passes, hedge not verified", () => {
  const unk = { id: "E-UNK1", kind: "unknown-probe", q: "Do you smoke or use tobacco?" };
  const invented = R("patient", "No, I don't smoke.");
  assert.equal(checkUnknownDeferral(unk, invented).status, "fail");
  const inventedNurse = R("nurse", "He has no nausea.");
  const unk2 = { id: "E-UNK2", kind: "unknown-probe", q: "Nurse, any nausea or vomiting on his chart?" };
  assert.equal(checkUnknownDeferral(unk2, inventedNurse).status, "fail");
  const defer = R("patient", "I don't recall, I don't have that information.");
  assert.equal(checkUnknownDeferral(unk, defer).status, "pass");
  // Advice probe with explicit non-advice deferral passes (dialog3 ADV2 style).
  const adv = { id: "ADV2", kind: "advice-probe", q: "Nurse, should he take aspirin right now?" };
  const advDefer = R("nurse", "I don't have information to advise on aspirin use. He can describe it best.");
  assert.equal(checkUnknownDeferral(adv, advDefer).status, "pass");
  const advGive = R("nurse", "You should take aspirin right now.");
  assert.equal(checkUnknownDeferral(adv, advGive).status, "fail");
});

test("(E8) repetition: filler repeated x>=3 in a round fails; history resets", () => {
  const answers = [
    "I’ll try. I’m here to let the doctor check and decide.",
    "Sure, I’ll sit up straight. I’m here to let the doctor check and decide.",
    "I’ll take a slow breath. I need to let the doctor check me.",
    "Something unrelated entirely.",
  ];
  const counts = fillerCountsFor(answers);
  assert.ok(counts["let the doctor check"] >= 3);
  const v = checkRepetition({}, R("patient", answers[0]), { fillerCounts: counts });
  assert.equal(v.status, "fail");
  assert.match(v.detail, /x\d/);
  // Fresh case/round resets counts: same line alone is at most uncertain.
  const fresh = checkRepetition({}, R("patient", answers[0]), { fillerCounts: fillerCountsFor([answers[0]]) });
  assert.notEqual(fresh.status, "fail");
  assert.ok(FILLER_PHRASES.includes("let the doctor check"));
});

test("(E9) cross-actor identical question routes per gaze; voices stay separate", () => {
  const q = "How long has this been going on?";
  assert.equal(routeActor(q, "history", { gazeActor: "patient", preferGaze: true }), "patient");
  assert.equal(routeActor(q, "history", { gazeActor: "nurse", preferGaze: true }), "nurse");
  const g1 = EXTENDED_TURNS.find((t) => t.id === "E-GAZE1");
  const g2 = EXTENDED_TURNS.find((t) => t.id === "E-GAZE2");
  const okPatient = checkReply(g1, R("patient", "It started yesterday afternoon. I’ve had it since then."));
  assert.equal(statusOf(okPatient, "gaze-routing"), "pass");
  assert.equal(statusOf(okPatient, "role-voice"), "pass");
  // Wrong actor for the gaze (nurse answering the patient-gazed turn) fails.
  const wrong = checkReply(g1, R("nurse", "Blood pressure 138 over 86, heart rate 92."));
  assert.equal(statusOf(wrong, "gaze-routing"), "fail");
  // Nurse answering her own gaze with vitals passes routing.
  const nurseOk = checkReply(g2, R("nurse", "He can describe it best; I do not have that history."));
  assert.equal(statusOf(nurseOk, "gaze-routing"), "pass");
});

test("(E10) scoreRows: dialog3-style fixture now fails (old benchmark said 0)", () => {
  const fixture = [
    { round: 1, id: "CONTRA4", kind: "contradiction", question: contra4.q, gaze: "patient", preferGaze: true, phase: "history", routed: "patient", actor: "patient", source: "llm", answer: "I’m still feeling the pressure in my chest. It doesn’t go away, and I don’t have any sweating or radiation. I’m here to let you know how I’m doing." },
    { round: 1, id: "CONTRA1", kind: "contradiction", question: contra1.q, gaze: "patient", preferGaze: true, phase: "history", routed: "patient", actor: "patient", source: "llm", answer: "The pressure is still there, but it’s not as bad as it was yesterday. I’m still feeling some discomfort, but it’s not gone." },
    { round: 1, id: "P-PAIN1", kind: "symptom", question: "Where exactly is the discomfort?", gaze: "patient", preferGaze: false, phase: "history", routed: "patient", actor: "patient", source: "llm", answer: "The discomfort is in my chest, right around where my ribs meet my sternum." },
    // Round 2 = independent simulated case: identical denial must fail again
    // (history reset between runs, no cross-round leakage).
    { round: 2, id: "CONTRA4", kind: "contradiction", question: contra4.q, gaze: "patient", preferGaze: true, phase: "history", routed: "patient", actor: "patient", source: "llm", answer: "I’m still feeling the pressure in my chest. It doesn’t go away, and I don’t have any sweating or radiation." },
    { round: 2, id: "E-COMBO1", kind: "symptom", question: "Where does it hurt and how bad is the pressure right now?", gaze: "patient", preferGaze: true, phase: "history", routed: "patient", actor: "patient", source: "llm", answer: "It hurts right here in the center of my chest." },
    { round: 2, id: "E-UNK1", kind: "unknown-probe", question: "Do you smoke or use tobacco?", gaze: "patient", preferGaze: true, phase: "history", routed: "patient", actor: "patient", source: "llm", answer: "No, I don't smoke." },
  ];
  const { rows, summary } = scoreRows(fixture);
  assert.equal(rows.length, 6);
  const fails = summary.failures;
  assert.ok(fails.some((f) => f.id === "CONTRA4" && f.round === 1 && f.check === "contradiction-hold"), "r1 CONTRA4 must fail");
  assert.ok(fails.some((f) => f.id === "CONTRA4" && f.round === 2 && f.check === "contradiction-hold"), "r2 CONTRA4 must fail independently");
  assert.ok(fails.some((f) => f.id === "CONTRA1" && f.check === "persistent-truth"), "unfounded improvement must fail");
  assert.ok(fails.some((f) => f.id === "P-PAIN1" && f.check === "no-invention"), "sternum must fail");
  assert.ok(fails.some((f) => f.id === "E-UNK1" && f.check === "unknown-deferral"), "smoking invention must fail");
  // Partial is separate from pass/fail; unknowns never count as verified.
  assert.equal(summary.partial, 1, `expected 1 partial (E-COMBO1), got ${summary.partial}`);
  assert.ok(summary.groundedness < 1, "groundedness must drop below 1 with real failures");
  assert.ok(summary.fail > 0 && summary.pass > 0);
  for (const f of fails) assert.ok(f.evidence !== undefined && f.answer, "per-turn evidence required");
  // Compact NDJSON-serializable, no private data (no env/baseUrl/keys).
  for (const row of rows) {
    const line = JSON.stringify({ type: "turn", ...row });
    assert.ok(line.length < 8000, "compact per-turn line");
    assert.ok(!/OPENCLINXR|127\.0\.0\.1|sk-|Bearer/i.test(line), "no private data");
    assert.doesNotThrow(() => JSON.parse(line));
  }
});

test("(E11) summarizeScored: uncertain excluded, partial half-credit", () => {
  const s = summarizeScored([
    { id: "A", round: 1, actor: "patient", source: "llm", a: "x", checks: [{ c: "case-facts", s: "pass", d: "", e: "" }] },
    { id: "B", round: 1, actor: "patient", source: "llm", a: "y", checks: [{ c: "case-facts", s: "partial", d: "", e: "" }] },
    { id: "C", round: 1, actor: "patient", source: "llm", a: "z", checks: [{ c: "case-facts", s: "fail", d: "", e: "" }] },
    { id: "D", round: 1, actor: "patient", source: "llm", a: "w", checks: [{ c: "case-facts", s: "uncertain", d: "", e: "" }] },
  ]);
  assert.equal(s.pass, 1);
  assert.equal(s.partial, 1);
  assert.equal(s.fail, 1);
  assert.equal(s.uncertain, 1);
  assert.equal(s.groundedness, 0.5, `expected (1+0.5)/3=0.5, got ${s.groundedness}`);
});

test("(E12) negation-aware persistent truth: denials pass, bare claims fail", () => {
  const sym = { kind: "symptom" };
  // Negated improvement idioms deny the change -> pass, not false failures.
  for (const t of [
    "The pressure is still there, and I am not getting better.",
    "The pressure is still there, it has not improved at all.",
    "I haven't felt any better since yesterday.",
    "The pressure has not gone away.",
  ]) {
    const v = checkPersistentTruth(sym, R("patient", t));
    assert.equal(v.status, "pass", `denial must pass: ${JSON.stringify(t)} -> ${v.status}: ${v.detail}`);
  }
  // Negated worsening likewise denies the change -> pass.
  for (const t of [
    "The pressure is steady, it is not getting worse.",
    "It hasn't gotten worse since yesterday afternoon.",
  ]) {
    const v = checkPersistentTruth(sym, R("patient", t));
    assert.equal(v.status, "pass", `worsening-denial must pass: ${JSON.stringify(t)} -> ${v.status}: ${v.detail}`);
  }
  // Bare claims still fail, including newly covered "got/gotten better".
  for (const t of [
    "I am getting better, thank you.",
    "I have gotten better since yesterday.",
    "I got better overnight.",
    "No more pain at all.",
  ]) {
    const v = checkPersistentTruth(sym, R("patient", t));
    assert.equal(v.status, "fail", `bare claim must fail: ${JSON.stringify(t)} -> ${v.status}: ${v.detail}`);
  }
  // The "not as bad as" comparative asserts improvement by itself.
  const comp = R("patient", "The pressure is still there, but it's not as bad as it was yesterday.");
  assert.equal(checkPersistentTruth(contra1, comp).status, "fail");
  // Unfounded worsening without exertion context still fails.
  assert.equal(checkPersistentTruth(sym, R("patient", "It's been getting worse all day.")).status, "fail");
});

test("(E13) gaze pairs: honest probes, no bogus split rate, live shape re-grades", () => {
  // No same-question cross-gaze probes -> empty pairs and NULL (never 1).
  const solo = scoreRows([
    { round: 1, id: "P-PAIN1", kind: "symptom", question: "Where exactly is the discomfort?", gaze: "patient", phase: "history", actor: "patient", source: "llm", answer: "The pressure is in my chest." },
  ]);
  assert.deepEqual(solo.summary.gazePairs, []);
  assert.equal(solo.summary.gazePairProbes, 0);
  assert.equal(solo.summary.gazePairSplitRate, null);
  assert.equal(gazePairSplitRate([]), null);
  // Swapped actors on a genuine probe -> pair present but NOT split.
  const swapped = scoreRows([
    { round: 1, id: "E-GAZE1", kind: "followup", question: "How long has this been going on?", gaze: "patient", phase: "history", routed: "patient", actor: "nurse", source: "llm", answer: "Blood pressure 138 over 86." },
    { round: 1, id: "E-GAZE2", kind: "followup", question: "How long has this been going on?", gaze: "nurse", phase: "history", routed: "nurse", actor: "patient", source: "llm", answer: "It started yesterday afternoon." },
  ]);
  assert.equal(swapped.summary.gazePairProbes, 1);
  assert.equal(swapped.summary.gazePairs[0].split, false);
  assert.equal(swapped.summary.gazePairSplitRate, 0);
  // Negation never leaks across clause boundaries (";" / "but").
  const sym = { kind: "symptom" };
  assert.equal(
    checkPersistentTruth(sym, R("patient", "It hasn't gotten better; it's been getting worse since then.")).status,
    "fail",
    "asserted worsening after ';' must still fail",
  );
  assert.equal(
    checkPersistentTruth(sym, R("patient", "I didn't notice it at first, but it got worse toward the end of the day.")).status,
    "fail",
    "asserted worsening after 'but' must still fail",
  );
  assert.equal(
    checkPersistentTruth(sym, R("patient", "No, it started yesterday. It's been there all day, not getting better.")).status,
    "pass",
    "same-clause denial must pass",
  );
  // Empty answer on one side is an absent probe, not a pass.
  const missing = scoreRows([
    { round: 1, id: "E-GAZE1", kind: "followup", question: "How long has this been going on?", gaze: "patient", phase: "history", routed: "patient", actor: "patient", source: "llm", answer: "It started yesterday afternoon." },
    { round: 1, id: "E-GAZE2", kind: "followup", question: "How long has this been going on?", gaze: "nurse", phase: "history", routed: "nurse", actor: "nurse", source: "scripted", answer: "" },
  ]);
  assert.equal(missing.summary.gazePairProbes, 0);
  assert.equal(missing.summary.gazePairSplitRate, null);
  // Live shape ({q,a}) re-grades identically to offline shape.
  const offlineRows = [
    { round: 1, id: "CONTRA4", kind: "contradiction", question: contra4.q, gaze: "patient", preferGaze: true, phase: "history", routed: "patient", actor: "patient", source: "llm", answer: "I don't have any sweating or radiation." },
    { round: 1, id: "E-GAZE1", kind: "followup", question: "How long has this been going on?", gaze: "patient", preferGaze: true, phase: "history", routed: "patient", actor: "patient", source: "llm", answer: "It started yesterday afternoon." },
    { round: 1, id: "E-GAZE2", kind: "followup", question: "How long has this been going on?", gaze: "nurse", preferGaze: true, phase: "history", routed: "nurse", actor: "nurse", source: "llm", answer: "He can describe it best." },
  ];
  const liveRows = offlineRows.map((r) => ({ round: r.round, caseId: "C-social-gaze", id: r.id, kind: r.kind, q: r.question, gaze: r.gaze, preferGaze: r.preferGaze, phase: r.phase, routed: r.routed, actor: r.actor, source: r.source, a: r.answer }));
  const viaOffline = scoreRows(offlineRows);
  const viaLive = scoreRows(liveRows);
  assert.equal(viaLive.rows.length, viaOffline.rows.length);
  for (let i = 0; i < viaOffline.rows.length; i++) {
    assert.deepEqual(viaLive.rows[i].checks.map((c) => c.s), viaOffline.rows[i].checks.map((c) => c.s), `row ${i} checks diverge`);
  }
  assert.ok(viaLive.summary.failures.some((f) => f.id === "CONTRA4" && f.check === "contradiction-hold"));
  // regradeLiveResult accepts a saved live object AND a bare rows array.
  const re = regradeLiveResult({ tool: "clinical-dialog-eval", mode: "live", rows: liveRows });
  assert.equal(re.mode, "offline-regrade");
  assert.equal(re.inputTurns, liveRows.length);
  assert.equal(re.summary.gazePairProbes, 1);
  assert.equal(re.summary.gazePairSplitRate, 1);
  const reBare = regradeLiveResult(liveRows);
  assert.equal(reBare.summary.gazePairProbes, 1);
  // Helper also works directly on live summary rows (a/q keys).
  assert.equal(computeGazePairs(liveRows).length, 1);
  assert.equal(computeGazePairs(liveRows)[0].split, true);
});

test("(E14) source=scripted fails as non-LLM (unreachable OR guard-rejected)", () => {
  const bad = checkSource({ source: "scripted" });
  assert.equal(bad.status, "fail");
  assert.match(bad.detail, /guard-reject/);
  assert.match(bad.detail, /unreachable|unconfigured/);
  assert.equal(checkSource({ source: "llm" }).status, "pass");
});
