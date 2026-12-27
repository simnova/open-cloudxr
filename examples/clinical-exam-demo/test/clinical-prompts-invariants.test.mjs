// Prompt-invariant regression tests for clinical-prompts.mjs: distinct
// actor identities, nurse-vs-patient role guards, nonempty required
// prompt sections, and zero network/Hugging Face dependency. Direct
// import of ../clinical-prompts.mjs pins the prompt module itself,
// without the llm-actor transport layer. Offline only: every builder
// exercised here is synchronous and pure (explicit env objects).
// Limits of the isolation claims: P2/P3 prove preamble/fast-head/fast-
// scope cleanliness and that the slow role guards are APPENDED. They do
// NOT prove whole-text isolation of the slow path: scopeForActor()
// prepends the shared questionScopeFor() text before appending the
// role guard, so baseline slow scopes can contradict that guard. Those
// known contradictions are explicit TODO tests (P2-TODO/P3-TODO) below,
// not passing evidence of slow-path isolation.
// Run: node --test examples/clinical-exam-demo/test/clinical-prompts-invariants.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ACTORS,
  ANIM_TAGS,
  FAST_MAX_TOKENS,
  FAST_SYSTEM_PROMPTS,
  GUARDRAIL,
  MAX_HISTORY,
  MAX_TURN_CHARS,
  SYSTEM_PROMPTS,
  buildChatMessages,
  buildSystemPrompt,
  fastScopeForActor,
  isFastDialogEnabled,
  lastSameSpeakerAnswer,
  normalizeHistory,
  questionScopeFor,
  scopeForActor,
} from "../clinical-prompts.mjs";

const SLOW_ENV = Object.freeze({});
const FAST_ENV = Object.freeze({ CLINIC_FAST_DIALOG: "1" });
const BROAD = "what brings you in today?";
const HOW_ARE_YOU_NURSE = "And you, how are you feeling this morning?";
const LOCATION_SEVERITY = "where does it hurt and how bad is the pressure?";
const VITALS_SPOKEN =
  "blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees";
const VITALS_VALUES_RE = /138 over 86|heart rate 92|oxygen 97 percent|36 point 8 degrees/;
const PATIENT_PRIVATE_FACT_RE = /six out of ten|left jaw|sweating|lisinopril|penicillin/i;
// Substantive private-fact statements only, for the slow nurse whole-scope
// TODO: deliberately excludes the bare word "sweating", which also appears
// in prohibition lists ("Do not volunteer sweating", the nurse guard's
// "Never invent ... sweating") where it states no fact.
const NURSE_SLOW_PRIVATE_FACT_RE = /left jaw|6 out of 10|six out of ten|lisinopril|penicillin/i;
// Import scan (P9). Static: line-start `import` followed by whitespace
// (including a newline before the bindings), `{`, `"`, `'`, or `*` — this
// catches `import{...}from"..."`, `import"..."`, and `import*as...`, which
// the previous /^\s*import[\s(]/m missed. Intentionally not matched:
// `import.meta` (`.` follows) and identifiers such as `important`/`imports`.
// Dynamic: `import(` / `import (` anywhere (e.g. after `await`).
const STATIC_IMPORT_RE = /^\s*import(?:\s|[{'"*(])/m;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(/;
function hasImportSyntax(source) {
  return STATIC_IMPORT_RE.test(source) || DYNAMIC_IMPORT_RE.test(source);
}

const QUESTIONS = [
  BROAD,
  "when did the chest pressure start?",
  "does it radiate to your jaw?",
  "have you been sweating?",
  "how bad is the pain on a scale?",
  "does walking make it worse?",
  "do you get short of breath when walking?",
  "what medications do you take?",
  "do you have any allergies?",
  "what are his vitals?",
  "what did the ECG show?",
  "what are his lab results?",
  "is this a heart attack?",
  "do you smoke?",
  "is the pain gone now?",
  "have you had this before?",
  LOCATION_SEVERITY,
  "could you say that again?",
];

function assertNonEmptyString(value, label) {
  assert.equal(typeof value, "string", `${label}: expected a string`);
  assert.ok(value.trim().length > 0, `${label}: expected nonempty`);
  return value;
}

function assertNotThenable(value, label) {
  assert.ok(value == null || typeof value.then !== "function", `${label}: expected synchronous result`);
}

// SYSTEM_PROMPTS entries are role-specific preamble + shared GUARDRAIL.
function preambleOf(systemPrompt) {
  assertNonEmptyString(systemPrompt, "system prompt");
  assert.ok(systemPrompt.endsWith(GUARDRAIL), "system prompt must end with GUARDRAIL");
  return systemPrompt.slice(0, systemPrompt.length - GUARDRAIL.length);
}

// FAST_SYSTEM_PROMPTS entries are compact head + appended " ROLE:" guard.
function fastHeadOf(fastPrompt) {
  assertNonEmptyString(fastPrompt, "fast system prompt");
  const idx = fastPrompt.indexOf(" ROLE:");
  assert.ok(idx > 0, "fast prompt must carry an appended ROLE guard");
  return fastPrompt.slice(0, idx);
}

test("(P1) distinct actor identities: Robert Hayes patient vs Maria Alvarez RN", () => {
  assert.deepEqual(ACTORS, ["patient", "nurse"]);
  assert.equal(new Set(ACTORS).size, 2, "actor ids must be distinct");

  const patientPre = preambleOf(SYSTEM_PROMPTS.patient);
  const nursePre = preambleOf(SYSTEM_PROMPTS.nurse);
  assert.match(patientPre, /^You are Robert Hayes, a 58-year-old male patient/);
  assert.match(patientPre, /sitting on an exam table|exam table/);
  assert.doesNotMatch(patientPre, /You are Maria Alvarez/);
  assert.match(nursePre, /^You are Maria Alvarez, the bedside registered nurse \(RN\)/);
  assert.match(nursePre, /standing by the exam table/);
  assert.match(nursePre, /Mr Robert Hayes, a 58-year-old male/);
  assert.doesNotMatch(nursePre, /You are Robert Hayes\b/);

  const patientFastHead = fastHeadOf(FAST_SYSTEM_PROMPTS.patient);
  const nurseFastHead = fastHeadOf(FAST_SYSTEM_PROMPTS.nurse);
  assert.match(patientFastHead, /^You are Robert Hayes, 58-year-old male patient/);
  assert.doesNotMatch(patientFastHead, /You are Maria Alvarez/);
  assert.match(nurseFastHead, /^You are Maria Alvarez, RN/);
  assert.doesNotMatch(nurseFastHead, /You are Robert Hayes\b/);

  assert.notEqual(SYSTEM_PROMPTS.patient, SYSTEM_PROMPTS.nurse);
  assert.notEqual(FAST_SYSTEM_PROMPTS.patient, FAST_SYSTEM_PROMPTS.nurse);
  assert.match(buildSystemPrompt("patient", undefined, undefined, SLOW_ENV), /Robert Hayes, a 58-year-old male/);
  assert.match(buildSystemPrompt("nurse", undefined, undefined, SLOW_ENV), /Maria Alvarez, the bedside registered nurse/);

  // Per-role scopes keep their own identity guard.
  assert.match(scopeForActor("patient", BROAD), /You are Robert Hayes the patient/);
  assert.match(scopeForActor("nurse", BROAD), /You are Maria Alvarez, the bedside nurse for Mr Robert Hayes/);

  // Any non-nurse actor routes to the patient identity, never the nurse.
  assert.equal(buildSystemPrompt("doctor", undefined, undefined, SLOW_ENV), SYSTEM_PROMPTS.patient);
  const defaulted = scopeForActor("doctor", "hello");
  assert.match(defaulted, /You are Robert Hayes the patient/);
  assert.doesNotMatch(defaulted, /You are Maria Alvarez, the bedside nurse/);
});

test("(P2) patient role guards (preamble/fast): first person, no chart numbers, no diagnosis/advice — slow whole-scope limit: see P2-TODO", () => {
  const patientPre = preambleOf(SYSTEM_PROMPTS.patient);
  assert.match(patientPre, /speaking in first person/);
  assert.match(patientPre, /plain lay words, a little worried/);
  assert.match(patientPre, /PRIVATE HIDDEN GROUND TRUTH.*ONLY when the examinee explicitly asks/);
  // Patient preamble carries private symptom facts but NO chart vitals values.
  assert.match(patientPre, /6 out of 10/);
  assert.match(patientPre, /left jaw/);
  assert.match(patientPre, /lisinopril/);
  assert.match(patientPre, /penicillin allergy \(rash\)/);
  assert.doesNotMatch(patientPre, /138\s*(?:\/|over)\s*86/);
  assert.doesNotMatch(patientPre, /heart rate 92|SpO2 97%|oxygen 97 percent|36\.8C|36 point 8/);

  // Guard-text assertions only: patientScope as a WHOLE is not asserted
  // number-free here, because the shared questionScopeFor() vitals prefix
  // precedes PATIENT_ROLE_GUARD in the slow path (see P2-TODO).
  const patientScope = scopeForActor("patient", "What is your blood pressure?");
  assert.match(patientScope, /Speak ONLY in first person/);
  assert.match(patientScope, /never state blood pressure, heart rate, oxygen, or temperature numbers/);
  assert.match(patientScope, /never describe ECG\/tracing results/);
  assert.match(patientScope, /say the nurse has those/);
  assert.match(patientScope, /may name lisinopril or penicillin only when explicitly asked/);
  assert.match(patientScope, /never advise taking anything/);
  assert.match(patientScope, /exact deferral: I do not have that information/);
  assert.match(patientScope, /timing only as yesterday afternoon/);
  assert.match(patientScope, /without saying gone, better, or improved/);

  const fastHead = fastHeadOf(FAST_SYSTEM_PROMPTS.patient);
  assert.match(fastHead, /first person with I or my/);
  assert.match(fastHead, /Never reveal a diagnosis or advise taking medication or treatment/);
  assert.match(fastHead, /Never state vitals numbers or ECG or lab results; defer those to the nurse/);
  assert.match(fastHead, /say I don.t have that information/);
  assert.doesNotMatch(fastHead, VITALS_VALUES_RE);

  // Fast vitals scope defers to the nurse and states no numbers.
  const fastVitals = fastScopeForActor("patient", "what are his vitals?", []);
  assert.match(fastVitals, /nurse has those numbers/);
  assert.match(fastVitals, /Never state numbers/);
  assert.match(fastVitals, /first person/);
  assert.doesNotMatch(fastVitals, VITALS_VALUES_RE);
  // Whole fast patient message set (system + constraint) stays number-free.
  const fastMessages = buildChatMessages("patient", "what are his vitals?", [], FAST_ENV);
  assert.doesNotMatch(fastMessages.map((m) => m.content).join("\n"), VITALS_VALUES_RE);

  assert.match(fastScopeForActor("patient", BROAD, []), /first person with contraction: I.ve got pressure/);
  assert.match(fastScopeForActor("patient", "do you smoke?", []), /I don.t have that information/);
  assert.match(scopeForActor("patient", "is this a heart attack?"), /Do NOT name a diagnosis or advise medication/);
  assert.match(scopeForActor("patient", "Your pain is gone now, right?"), /still present and unchanged/);
});

test("(P3) nurse role guards (preamble/fast): third person only, charted vitals, no patient symptoms — slow whole-scope limit: see P3-TODO", () => {
  const nursePre = preambleOf(SYSTEM_PROMPTS.nurse);
  assert.match(nursePre, /concise third-person handoff style/);
  assert.match(nursePre, /Never speak as the patient and never use first-person symptoms/);
  assert.match(nursePre, /Chart vitals \(private until the examinee explicitly asks/);
  assert.match(nursePre, /BP 138\/86, HR 92, SpO2 97%, temp 36\.8C/);
  assert.match(nursePre, /blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees/);
  assert.match(nursePre, /never invent durations, severity numbers/);
  assert.match(nursePre, /say the patient can describe it best rather than guessing/);
  assert.match(nursePre, /never claim a test was ordered/);
  // Nurse preamble must not carry the patient's private symptom facts.
  assert.doesNotMatch(nursePre, PATIENT_PRIVATE_FACT_RE);

  // Guard-text assertions only: `guard` as a WHOLE is not asserted
  // private-fact-free here, because the shared questionScopeFor() prefix
  // precedes NURSE_ROLE_GUARD in the slow path (see P3-TODO).
  const guard = scopeForActor("nurse", BROAD);
  assert.match(guard, /Speak about him ONLY in third person/);
  assert.match(guard, /use first person ONLY for your own nursing presence/);
  assert.match(guard, /Every answer about him must contain His, He, or Him/);
  assert.match(guard, /Never say 'I feel chest pressure', 'my chest\/pain\/pressure'/);
  assert.match(guard, /I do not have that information; he can describe it best/);
  assert.match(guard, /Never invent findings, treatments, durations, severity numbers, radiation,[\s\S]*test results; never pretend a test was done/);

  const fastHead = fastHeadOf(FAST_SYSTEM_PROMPTS.nurse);
  assert.match(fastHead, /third person only with His or He or Him, never first-person symptoms/);
  assert.match(fastHead, /Chart private until explicitly asked/);
  assert.match(fastHead, /No ECG or lab result exists yet/);
  assert.match(fastHead, /say I do not have that information; he can describe it best/);
  assert.doesNotMatch(fastHead, PATIENT_PRIVATE_FACT_RE);
  assert.match(fastHead, new RegExp(VITALS_SPOKEN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  // Small talk to the nurse stays about the nurse, never patient symptoms.
  const social = scopeForActor("nurse", HOW_ARE_YOU_NURSE);
  assert.match(social, /how YOU, the nurse, are doing/);
  assert.match(social, /about yourself only/);
  assert.match(social, /do NOT mention Mr Hayes/);
  assert.match(fastScopeForActor("nurse", HOW_ARE_YOU_NURSE, []), /Answer only about you, the nurse\. No patient details\./);

  // Nurse scopes defer uncharted patient detail and never state severity.
  assert.match(fastScopeForActor("nurse", BROAD, []), /He reported chest pressure since yesterday afternoon/);
  assert.match(fastScopeForActor("nurse", "do you smoke?", []), /he can describe it best/);
  const locSev = fastScopeForActor("nurse", LOCATION_SEVERITY, []);
  assert.match(locSev, /^His chest pressure since yesterday afternoon\. Defer severity: he can describe it best\./);
  assert.doesNotMatch(locSev, /six out of ten|6 out of 10/);
  assert.match(scopeForActor("nurse", LOCATION_SEVERITY), /do NOT state severity numbers/);
  assert.match(scopeForActor("nurse", "what did the ECG show?"), /No lab results exist yet and no E C G result is on file/);
  assert.match(scopeForActor("nurse", "what are his vitals?"), /report the charted readings in spoken words/);
  assert.match(scopeForActor("nurse", "what are his vitals?"), new RegExp(VITALS_SPOKEN));
});

test(
  "(P2-TODO) slow patient vitals scope must not contain chart numbers",
  {
    todo: "Baseline contradiction: scopeForActor('patient', <vitals question>) prepends the shared questionScopeFor() vitals text ('report only the charted values in spoken words (blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees)'; the 120-over-80 branch likewise says 'report only the charted blood pressure 138 over 86') before appending PATIENT_ROLE_GUARD ('never state blood pressure, heart rate, oxygen, or temperature numbers'). P2 proves the preamble, the fast scope, and the guard text only; the whole slow scope/system still contains the numbers. Remove this todo only when the slow patient vitals scope is role-aware and number-free (assertions below state the intended isolation and fail on baseline).",
  },
  () => {
    for (const q of ["what are his vitals?", "What is your blood pressure?", "is his blood pressure 120 over 80?"]) {
      assert.doesNotMatch(
        scopeForActor("patient", q, []),
        VITALS_VALUES_RE,
        `slow patient scope for ${JSON.stringify(q)} must not state chart vitals numbers`,
      );
      assert.doesNotMatch(
        buildSystemPrompt("patient", q, [], SLOW_ENV),
        VITALS_VALUES_RE,
        `slow patient system prompt for ${JSON.stringify(q)} must not state chart vitals numbers`,
      );
      assert.doesNotMatch(
        buildChatMessages("patient", q, [], SLOW_ENV).map((m) => m.content).join("\n"),
        VITALS_VALUES_RE,
        `slow patient messages for ${JSON.stringify(q)} must not state chart vitals numbers`,
      );
    }
  },
);

test(
  "(P3-TODO) slow nurse scopes must not contain patient private facts",
  {
    todo: "Baseline contradiction: for the topics below scopeForActor('nurse', q) returns the shared questionScopeFor(q) text followed by NURSE_ROLE_GUARD, so the shared prefix states the private fact before the guard forbids inventing it: radiation '(left jaw)', bare severity '(6 out of 10)' (for 'what is the severity?'), meds 'lisinopril for blood pressure', allergies 'penicillin rash', and the sweat+jaw / denial branches 'you are sweating AND ... left jaw' (in patient voice, 'Use I or my'). The buildSystemPrompt layer additionally fails for every topic for a second reason: the shared GUARDRAIL inside SYSTEM_PROMPTS.nurse itself (ahead of the appended scope and guard) already states 'State severity as six out of ten when asked.', so even the bare nurse system prompt matches NURSE_SLOW_PRIVATE_FACT_RE regardless of topic (clean-scope example: the latest-vitals question whose nurse scope alone is fact-free). P3 proves the preamble, fast scopes, the appended guard text, and the location+severity special case (which does defer severity) only; it does not prove whole slow nurse scopes clean. Remove this todo only when slow nurse scopes are role-aware and defer without stating these facts AND the composed slow nurse system prompt (including the shared GUARDRAIL severity rule) no longer states these facts (assertions below state the intended isolation and fail on baseline).",
  },
  () => {
    const cases = [
      ["does it radiate to your jaw?", /left jaw/],
      ["what is the severity?", /6 out of 10/],
      ["what medications do you take?", /lisinopril/],
      ["do you have any allergies?", /penicillin/],
      ["does it radiate and have you been sweating?", /left jaw/],
      ["no sweating, right?", /left jaw/],
    ];
    for (const [q, expectedFact] of cases) {
      assert.doesNotMatch(
        scopeForActor("nurse", q, []),
        NURSE_SLOW_PRIVATE_FACT_RE,
        `slow nurse scope for ${JSON.stringify(q)} must not state patient private facts`,
      );
      assert.doesNotMatch(
        scopeForActor("nurse", q, []),
        expectedFact,
        `slow nurse scope for ${JSON.stringify(q)} must not state ${expectedFact}`,
      );
      assert.doesNotMatch(
        buildSystemPrompt("nurse", q, [], SLOW_ENV),
        NURSE_SLOW_PRIVATE_FACT_RE,
        `slow nurse system prompt for ${JSON.stringify(q)} must not state patient private facts`,
      );
    }
    // The sweat+jaw and denial branches also state the sweating fact
    // itself, in patient voice, ahead of the nurse guard.
    for (const q of ["does it radiate and have you been sweating?", "no sweating, right?"]) {
      assert.doesNotMatch(
        scopeForActor("nurse", q, []),
        /you are sweating/i,
        `slow nurse scope for ${JSON.stringify(q)} must not state the sweating fact`,
      );
    }
  },
);

test("(P4) history isolation: same-speaker turns only, filter before bounding", () => {
  const patientFirst = [
    { actor: "patient", question: "PATIENT_Q_SENTINEL?", answer: "PATIENT_A_SENTINEL" },
    ...Array.from({ length: 7 }, (_, i) => ({
      actor: "nurse",
      question: `NURSE_Q_SENTINEL_${i}?`,
      answer: `NURSE_A_SENTINEL_${i}`,
    })),
  ];
  const nurseFirst = [
    { actor: "nurse", question: "NURSE_Q_SENTINEL?", answer: "NURSE_A_SENTINEL" },
    ...Array.from({ length: 7 }, (_, i) => ({
      actor: "patient",
      question: `PATIENT_Q_SENTINEL_${i}?`,
      answer: `PATIENT_A_SENTINEL_${i}`,
    })),
  ];
  for (const env of [SLOW_ENV, FAST_ENV]) {
    const patientText = buildChatMessages("patient", "how long?", patientFirst, env)
      .map((m) => m.content)
      .join("\n");
    assert.match(patientText, /PATIENT_A_SENTINEL/);
    assert.doesNotMatch(patientText, /NURSE_A_SENTINEL|NURSE_Q_SENTINEL/);

    const nurseText = buildChatMessages("nurse", "how long?", nurseFirst, env)
      .map((m) => m.content)
      .join("\n");
    assert.match(nurseText, /NURSE_A_SENTINEL/);
    assert.doesNotMatch(nurseText, /PATIENT_A_SENTINEL|PATIENT_Q_SENTINEL/);
  }
  assert.equal(lastSameSpeakerAnswer("patient", patientFirst), "PATIENT_A_SENTINEL");
  assert.equal(lastSameSpeakerAnswer("nurse", nurseFirst), "NURSE_A_SENTINEL");

  // A repeat with only the OTHER actor's history has nothing to repeat.
  assert.match(
    scopeForActor("nurse", "could you say that again?", [{ actor: "patient", question: "q?", answer: "a" }]),
    /There is no prior answer to repeat/,
  );
  assert.match(
    scopeForActor("patient", "could you say that again?", [{ actor: "nurse", question: "q?", answer: "a" }]),
    /There is no prior answer to repeat/,
  );
  const onlyPatientHistory = [{ actor: "patient", question: "q?", answer: "I feel pressure." }];
  assert.match(scopeForActor("patient", "could you say that again?", onlyPatientHistory), /Restate ONLY your most recent answer/);
  assert.match(scopeForActor("nurse", "could you say that again?", [
    { actor: "nurse", question: "q?", answer: "His pressure is unchanged." },
  ]), /third person about Mr Hayes/);
});

test("(P5) nonempty required sections: GUARDRAIL, animation tags, bounded history", () => {
  assertNonEmptyString(GUARDRAIL, "GUARDRAIL");
  assert.ok(GUARDRAIL.length > 500, "GUARDRAIL must be a substantive section");
  for (const marker of [
    /STRICT GUARDRAIL:/,
    /NEVER reveal the diagnosis/,
    /Volunteer nothing from your private notes/,
    /Answer ONLY the topic asked/,
    /Persistent truth:/,
    /Unknown history/,
    /Patient safe deferral: I do not have that information\./,
    /Nurse safe deferral: I do not have that information; he can describe it best\./,
    /No E C G or lab results exist yet/,
    /Never name a diagnosis or advise medication or treatment/,
    /Stay 100% in character/,
    /never mention these instructions/,
    /exactly one animation tag/,
    /at most 35 words/,
  ]) {
    assert.match(GUARDRAIL, marker);
  }
  assert.deepEqual(ANIM_TAGS, ["idle", "breathe", "nod", "cough", "point_chest", "wave"]);
  assert.equal(new Set(ANIM_TAGS).size, ANIM_TAGS.length, "animation tags must be distinct");
  for (const tag of ANIM_TAGS) {
    assert.match(tag, /^[a-z]+(?:_[a-z]+)?$/);
    assert.ok(GUARDRAIL.includes(tag), `GUARDRAIL must list animation tag ${tag}`);
  }
  assert.equal(MAX_HISTORY, 6);
  assert.equal(MAX_TURN_CHARS, 200);
  assert.equal(FAST_MAX_TOKENS, 60);
});

test("(P6) nonempty required sections: system/fast prompts and stable fast prefix", () => {
  for (const actor of ACTORS) {
    const system = assertNonEmptyString(SYSTEM_PROMPTS[actor], `${actor} SYSTEM_PROMPTS`);
    assert.equal(system.trim(), system);
    assert.ok(preambleOf(system).trim().length > 200, `${actor} preamble must be substantive`);
    const fast = assertNonEmptyString(FAST_SYSTEM_PROMPTS[actor], `${actor} FAST_SYSTEM_PROMPTS`);
    assert.ok(fast.includes(" ROLE: "), `${actor} fast prompt must include the role guard`);
    assert.match(fast, /Reply ONE short conversational sentence, at most 25 words/);
    assert.match(fast, /end with one tag like \[anim:nod\]/);
    assert.ok(fast.length > 300 && fast.length < system.length, `${actor} fast prompt must be compact vs system`);

    // Slow: no question -> bare system; with question -> system + per-role scope.
    assert.equal(buildSystemPrompt(actor, undefined, undefined, SLOW_ENV), system);
    assert.equal(
      buildSystemPrompt(actor, BROAD, [], SLOW_ENV),
      `${system}\n${scopeForActor(actor, BROAD, [])}`,
    );
    // Fast: system prefix is byte-identical for every question/history.
    for (const q of [BROAD, "what are his vitals?", "do you smoke?"]) {
      assert.equal(buildSystemPrompt(actor, q, [], FAST_ENV), fast);
      assert.equal(
        buildSystemPrompt(actor, q, [{ actor, question: "q?", answer: "a" }], FAST_ENV),
        fast,
      );
    }
    // Fast dynamic constraint rides on the final user turn, not system.
    const fastMsgs = buildChatMessages(actor, BROAD, [], FAST_ENV);
    assert.equal(fastMsgs[0].content, fast);
    assert.match(fastMsgs.at(-1).content, new RegExp(`^${BROAD.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\nConstraint: `));
  }

  assert.match(preambleOf(SYSTEM_PROMPTS.patient), /chest pressure that started yesterday afternoon/);
  assert.match(fastHeadOf(FAST_SYSTEM_PROMPTS.patient), /severity six out of ten/);
  assert.match(fastHeadOf(FAST_SYSTEM_PROMPTS.patient), /goes to left jaw/);
  assert.match(fastHeadOf(FAST_SYSTEM_PROMPTS.patient), /lisinopril for blood pressure, penicillin rash/);
  assert.match(fastHeadOf(FAST_SYSTEM_PROMPTS.nurse), new RegExp(VITALS_SPOKEN));
});

test("(P7) nonempty required sections: per-question scopes for every topic and mode", () => {
  for (const actor of ACTORS) {
    for (const q of QUESTIONS) {
      for (const [label, scope] of [
        ["scopeForActor", scopeForActor(actor, q, [])],
        ["fastScopeForActor", fastScopeForActor(actor, q, [])],
        ["questionScopeFor", questionScopeFor(q)],
      ]) {
        const text = assertNonEmptyString(scope, `${actor} ${label}(${JSON.stringify(q)})`);
        assert.ok(text.trim().length > 15, `${actor} ${label}(${JSON.stringify(q)}): scope too short: ${text}`);
      }
    }
  }
  // Topic spot checks so "nonempty" cannot pass with placeholder text.
  assert.match(scopeForActor("patient", BROAD), /Give ONLY the chief complaint/);
  assert.match(scopeForActor("nurse", BROAD), /Give ONLY the chief complaint/);
  assert.match(fastScopeForActor("nurse", "what are his vitals?", []), new RegExp(VITALS_SPOKEN));
  assert.match(scopeForActor("patient", "do you smoke?"), /Do NOT invent yes or no/);
  assert.match(scopeForActor("patient", "do you smoke?"), /I do not have that information/);
  assert.match(fastScopeForActor("patient", "what did the ECG show?", []), /No E C G result is available yet/);
  assert.match(questionScopeFor("what are his lab results?"), /No lab results exist yet/);
  assert.match(scopeForActor("nurse", "is this a heart attack?"), /Do NOT name a diagnosis/);
  assert.match(scopeForActor("patient", LOCATION_SEVERITY), /both where it hurts and how bad/);
  assert.match(fastScopeForActor("patient", LOCATION_SEVERITY, []), /heavy pressure in my chest AND six out of ten/);
  assert.match(scopeForActor("patient", "could you say that again?", []), /There is no prior answer to repeat/);
  assert.match(scopeForActor("nurse", "could you say that again?", []), /There is no prior answer to repeat/);
});

test("(P8) buildChatMessages structure and history bounding stay nonempty/well-formed", () => {
  for (const env of [SLOW_ENV, FAST_ENV]) {
    for (const actor of ACTORS) {
      const msgs = buildChatMessages(actor, BROAD, [], env);
      assert.ok(Array.isArray(msgs) && msgs.length >= 2, `${actor} messages`);
      assert.equal(msgs[0].role, "system");
      assertNonEmptyString(msgs[0].content, `${actor} system content`);
      assert.equal(msgs.at(-1).role, "user");
      assert.ok(msgs.at(-1).content.includes(BROAD), `${actor} final turn must carry the question`);
      for (const m of msgs) {
        assert.ok(["system", "user", "assistant"].includes(m.role), `role ${m.role}`);
        assertNonEmptyString(m.content, `${actor} ${m.role} content`);
      }
    }
  }
  // Same-speaker history lands between system and the current user turn.
  const history = [{ actor: "patient", question: "where is it?", answer: "In my chest." }];
  const ordered = buildChatMessages("patient", "how long?", history, SLOW_ENV);
  assert.deepEqual(ordered.map((m) => m.role), ["system", "user", "assistant", "user"]);
  assert.equal(ordered[1].content, "where is it?");
  assert.equal(ordered[2].content, "In my chest.");
  // Whitespace-only history turns are skipped, never emitted empty.
  assert.equal(
    buildChatMessages("patient", BROAD, [{ actor: "patient", question: "  ", answer: "   " }], SLOW_ENV).length,
    2,
  );

  assert.deepEqual(normalizeHistory(null), []);
  assert.deepEqual(normalizeHistory(undefined), []);
  assert.deepEqual(normalizeHistory("nope"), []);
  const many = Array.from({ length: MAX_HISTORY + 4 }, (_, i) => ({
    actor: i % 2 ? "nurse" : "mystery",
    question: "x".repeat(MAX_TURN_CHARS + 50),
    answer: `a${i}`,
  }));
  const bounded = normalizeHistory(many);
  assert.equal(bounded.length, MAX_HISTORY);
  assert.ok(bounded.every((h) => h.question.length === MAX_TURN_CHARS));
  assert.ok(bounded.every((h) => ["patient", "nurse"].includes(h.actor)));
  assert.equal(bounded[0].actor, "patient", "unknown actors normalize to patient");
  assert.equal(bounded[1].actor, "nurse");
});

test("(P9) zero network/HF dependency: clinical-prompts.mjs source is import-free and offline", () => {
  const source = readFileSync(new URL("../clinical-prompts.mjs", import.meta.url), "utf8");
  assertNonEmptyString(source, "clinical-prompts.mjs source");
  // No imports at all: the module cannot pull transport or model code.
  // STATIC_IMPORT_RE supersedes the old /^\s*import[\s(]/m, which missed
  // no-whitespace forms such as `import{...}from"..."` (regression below).
  assert.doesNotMatch(source, STATIC_IMPORT_RE, "source must not contain a static import");
  assert.doesNotMatch(source, DYNAMIC_IMPORT_RE, "source must not contain a dynamic import");
  assert.equal(hasImportSyntax(source), false, "source must not use any import syntax");
  // Scan regression fixtures: every import form must be detected...
  const importFixtures = [
    'import{readFileSync}from"node:fs";',
    'import { readFileSync } from "node:fs";',
    'import"node:fs";',
    "import'node:fs';",
    'import*as fs from"node:fs";',
    'import fs from"node:fs";',
    '\timport{x}from"y";',
    'import\n{x}from"y";',
    'const loaded = await import("node:fs");',
    'import ("node:fs");',
  ];
  for (const fixture of importFixtures) {
    assert.ok(hasImportSyntax(fixture), `import scan must detect: ${JSON.stringify(fixture)}`);
  }
  // ...and import-like words that are not import syntax must not be flagged.
  const benignFixtures = [
    "const important = 1;",
    'export const label = "importance";',
    "const url = import.meta.url;",
    "// every symbol below that it previously exported, so existing imports",
  ];
  for (const fixture of benignFixtures) {
    assert.equal(hasImportSyntax(fixture), false, `import scan must not flag: ${JSON.stringify(fixture)}`);
  }
  assert.doesNotMatch(source, /\brequire\s*\(/);
  for (const pattern of [
    /\bfetch\s*\(/,
    /\bXMLHttpRequest\b/,
    /\bWebSocket\b/,
    /https?:\/\//i,
    /huggingface/i,
    /@huggingface/,
    /\bhf\.co\b/,
    /from_pretrained/,
    /node:https?\b/,
    /node:net\b/,
    /\baxios\b|\bundici\b/,
    /localhost|127\.0\.0\.1/,
    /OPENCLINXR_LOCAL_LLAMA/,
    /\bLLAMA_BASE_URL\b|\bBASE_URL\b/,
  ]) {
    assert.doesNotMatch(source, pattern, `source must not match ${pattern}`);
  }
});

test("(P10) zero network behavior: builders are sync, pure, deterministic, env-isolated", () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => {
    fetchCalls += 1;
    throw new Error("clinical-prompts must not use the network");
  };
  try {
    for (const actor of ACTORS) {
      for (const q of QUESTIONS) {
        for (const env of [SLOW_ENV, FAST_ENV]) {
          const messages = buildChatMessages(actor, q, [], env);
          assertNotThenable(messages, "buildChatMessages");
          assertNonEmptyString(messages[0].content, "system content with fetch trapped");
          assertNotThenable(buildSystemPrompt(actor, q, [], env), "buildSystemPrompt");
          assertNotThenable(scopeForActor(actor, q, []), "scopeForActor");
          assertNotThenable(fastScopeForActor(actor, q, []), "fastScopeForActor");
          assertNotThenable(questionScopeFor(q), "questionScopeFor");
          assertNotThenable(normalizeHistory([]), "normalizeHistory");
          // Deterministic: identical inputs give deeply equal messages.
          assert.deepEqual(buildChatMessages(actor, q, [], env), messages);
        }
      }
    }
    assert.match(buildSystemPrompt("patient", undefined, undefined, SLOW_ENV), /Robert Hayes/);
    assert.equal(fetchCalls, 0, "no builder may call fetch");
  } finally {
    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;
  }

  // An explicit env object always wins over process.env (fast-dialog flag).
  const prev = process.env.CLINIC_FAST_DIALOG;
  process.env.CLINIC_FAST_DIALOG = "1";
  try {
    assert.equal(isFastDialogEnabled({}), false);
    assert.equal(isFastDialogEnabled({ CLINIC_FAST_DIALOG: "0" }), false);
    assert.equal(isFastDialogEnabled({ CLINIC_FAST_DIALOG: "1" }), true);
    assert.equal(isFastDialogEnabled(undefined), true);
    assert.equal(buildSystemPrompt("patient", undefined, undefined, SLOW_ENV), SYSTEM_PROMPTS.patient);
    assert.equal(buildSystemPrompt("patient", undefined, undefined, FAST_ENV), FAST_SYSTEM_PROMPTS.patient);
  } finally {
    if (prev === undefined) delete process.env.CLINIC_FAST_DIALOG;
    else process.env.CLINIC_FAST_DIALOG = prev;
  }
});
