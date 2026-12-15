// Pure scripted patient responder for the clinical exam demo.
// Maps a clinician utterance (+ current exam phase) to the next patient
// line from clips/clinical-script.json. No I/O beyond loading the script
// once at module init; createResponder(script) allows injection in tests.
import { readFileSync } from "node:fs";

export const DEFAULT_SCRIPT = JSON.parse(
  readFileSync(new URL("./clips/clinical-script.json", import.meta.url), "utf8"),
);

const VITALS_RE = /(blood\s*pressure|\bvitals?\b|\bpulse\b|\bheart\b|\bbp\b)/i;
const PAIN_RE = /(pain|pressure|ache|aching|hurt|sore|chest|tightness)/i;
const BREATH_RE = /(breath|breathing|shortness|winded|wheeze|oxygen)/i;
const MEDS_RE =
  /(meds|medications?|medicine|pills?|tablets?|prescription|drugs?|take any|taking)/i;

function pick(line) {
  return { text: line.text, anim: line.anim };
}

// respond(text, phase) -> { text, anim }
// Keyword matches win in this order: vitals, summary phase, pain, breath,
// meds, intro phase, vitals phase, then the history default.
export function createResponder(script = DEFAULT_SCRIPT) {
  return function respond(text = "", phase = "history") {
    const t = String(text ?? "");
    if (VITALS_RE.test(t)) return pick(script.vitals);
    if (phase === "summary") return pick(script.summary);
    if (PAIN_RE.test(t)) return pick(script.history.pain);
    if (BREATH_RE.test(t)) return pick(script.history.breath);
    if (MEDS_RE.test(t)) return pick(script.history.meds);
    if (phase === "intro") return pick(script.intro);
    if (phase === "vitals") return pick(script.vitals);
    return pick(script.history.default);
  };
}

export const respond = createResponder();
export default respond;
