// Chooses an actor's facial cue from the case file and the reply being
// spoken. It never sees the learner's question, so asking about a finding
// cannot show it: only the actor's own affirmed words can.
import { clausesOf, NEGATION_RE } from "./case-progress.mjs";
import { ACTORS } from "./clinical-prompts.mjs";
import { AFFECT_CUES } from "./public/actor-affect.mjs";

const MAX_REPLY_CHARS = 2000;

function checkKeys(value, allowed, where) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`case affect: ${where} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(`case affect: ${where} has unknown field "${key}" (expected ${allowed.join(", ")})`);
    }
  }
}

function checkCue({ cue, intensity }, where) {
  if (!AFFECT_CUES.includes(cue)) {
    throw new Error(`case affect: ${where}.cue "${cue}" is unknown (expected ${AFFECT_CUES.join(", ")})`);
  }
  if (typeof intensity !== "number" || !(intensity >= 0 && intensity <= 1)) {
    throw new Error(`case affect: ${where}.intensity must be a number from 0 to 1, got ${JSON.stringify(intensity)}`);
  }
  return { cue, intensity };
}

// Whole words only: "6 of 10" must not match "16 of 10" or "6 of 100".
function phrasePattern(phrases) {
  const any = phrases.map((phrase) => phrase.trim().split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s-]+")).join("|");
  return new RegExp(`(?<![\\w/])(?:${any})(?![\\w/])`, "i");
}

// Check the case file's "affect" section and prepare it for matching.
export function loadCaseAffect(raw) {
  checkKeys(raw, ACTORS, "affect");
  return Object.fromEntries(ACTORS.map((actor) => {
    const where = `affect.${actor}`;
    checkKeys(raw[actor], ["baseline", "cues"], where);
    const { baseline, cues } = raw[actor];
    checkKeys(baseline, ["cue", "intensity"], `${where}.baseline`);
    if (!Array.isArray(cues)) throw new Error(`case affect: ${where}.cues must be a list`);
    return [actor, {
      baseline: checkCue(baseline, `${where}.baseline`),
      cues: cues.map((entry, i) => {
        const at = `${where}.cues[${i}]`;
        checkKeys(entry, ["cue", "intensity", "says"], at);
        const { says } = entry;
        if (!Array.isArray(says) || !says.length || !says.every((s) => typeof s === "string" && s.trim())) {
          throw new Error(`case affect: ${at}.says must be a list of phrases`);
        }
        return { ...checkCue(entry, at), says: phrasePattern(says) };
      }),
    }];
  }));
}

// Other words that deny, doubt or only echo a finding.
const MORE_NEGATION_RE =
  /\b(?:cannot|(?:do|does|did|is|was|are|have|has|ca|wo)nt|free of|used to|gone|stopped|went away|nowhere|hardly|doubt|any|fine|okay|ok|normal|you (?:asked|mean|said)|would(?! (?:say|call|rate|put)))\b/i;
// "It's not going away" affirms the finding, so it is not read as a denial.
const PERSISTS_RE =
  /(?:\bnot|n't|\bnever) (?:going away|go away|gone away|stopped|stopping|let up|letting up|getting (?:any )?better|any better|improving)\b/gi;
// "Six out of ten with no sweating" affirms only what comes first.
const DENIED_TAIL_RE = /\b(?:with no|without|and not?)\b/i;
// "If it hurts I'll say" states nothing yet; "it's worse if I walk" does.
const CONDITION_RE = /\b(?:if|whether|unless|in case)\b/i;
// "Sweating, no.", "Arm pain, I haven't had that." and "My arm, it's fine."
// deny the clause before.
const DENIES_PREVIOUS_RE =
  /^(?:(?:no|nope|never|none|not)(?:\s+(?:really|at all|that\b.*|i\b.*))?|i\s+(?:\w+n't|do not|have not|did not)\s+(?:\w+\s+){0,2}(?:that|any|those|either)|(?:it|that)(?:'s| is| feels) (?:fine|okay|ok|normal))$/i;
// A new statement after "and" is judged apart from what came before it.
const AND_STATEMENT_RE = /\band\s+(?=(?:i|it|my|the|he|his|she|her)\b)/i;

// The parts of a reply that state something. Questions are left out. A part
// with a negation anywhere is dropped whole: a missed cue only leaves the
// resting expression, while a wrong one would show a finding that is absent.
function affirmedStatements(text) {
  const sentences = String(text ?? "").slice(0, MAX_REPLY_CHARS).replace(/’/g, "'")
    .replace(PERSISTS_RE, "persisting").split(/(?<=\?)|(?<=[.!])\s+/)
    .map((sentence) => ({ asks: sentence.endsWith("?"), clauses: clausesOf(sentence) }));
  const out = [];
  sentences.forEach(({ asks, clauses }, s) => {
    if (asks) return;
    clauses.forEach((clause, i) => {
      // A bare "Sweating." may be denied by the sentence after it.
      const short = clauses.length === 1 && clause.text.split(/\s+/).length <= 3;
      const next = clauses[i + 1] ?? (short ? sentences[s + 1]?.clauses[0] : undefined);
      if (clause.denied || DENIES_PREVIOUS_RE.test(next?.text ?? "")) return;
      for (const statement of clause.text.split(AND_STATEMENT_RE)) {
        const [part] = statement.split(DENIED_TAIL_RE);
        if (!NEGATION_RE.test(part) && !MORE_NEGATION_RE.test(part)) out.push(part);
      }
    });
  });
  return out;
}

// The strongest cue the actor's own words affirm, else the actor's baseline.
export function affectForReply(caseAffect, actor, reply) {
  const { baseline, cues } = caseAffect[actor];
  const statements = affirmedStatements(reply);
  let best = null;
  for (const entry of cues) {
    if (best && entry.intensity <= best.intensity) continue;
    if (statements.some((statement) => {
      const at = statement.search(entry.says);
      return at >= 0 && !CONDITION_RE.test(statement.slice(0, at));
    })) best = entry;
  }
  return best ?? baseline;
}
