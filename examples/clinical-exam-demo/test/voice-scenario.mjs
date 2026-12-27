// Load and validate a local voice scenario for the clinical exam demo.
//
// Schema (JSON):
//   {
//     "title": "Scenario title",
//     "turns": [
//       {
//         "name": "patient_intro",        // unique safe slug (see below)
//         "target": "patient" | "nurse",  // who should reply
//         "text": "Reference transcript", // spoken / expected prompt text
//         "wav": "audio/intro.wav",       // optional, relative to manifest
//         "expect": ["required phrase"],  // optional literal reply phrases
//         "pauseMs": 250                  // optional wait AFTER the reply
//       }
//     ]
//   }
//
// A turn without `wav` gets `wavPath: null`, meaning the test runner should
// synthesize `text` locally with macOS `say`.
// This loader never spawns processes, uses the network, or synthesizes audio;
// it only reads and validates local files synchronously.
//
// Turn names must be short lowercase slugs that are safe to embed in JS
// identifiers/object keys and in file paths: they start with a letter, then
// contain lowercase letters/digits separated by single "-" or "_" runs, are
// at most 32 characters, are not JS reserved words, and are unique.
//
// Referenced WAV files must stay inside the manifest's directory tree
// (checked again after resolving symlinks with realpath), and must be valid
// 16 kHz mono PCM16 RIFF/WAVE between 0.25s and 20s each. Unknown RIFF chunks
// are skipped, including the wider `fmt ` chunks and extra chunks produced
// by macOS `say`. Total referenced audio is also bounded.
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_TURNS = 200;
const MAX_TITLE_CHARS = 200;
const MAX_TEXT_CHARS = 2000;
const MAX_NAME_CHARS = 32;
const MAX_EXPECT_PHRASES = 20;
const MAX_EXPECT_CHARS = 200;
const MAX_PAUSE_MS = 60_000;

const SAMPLE_RATE_HZ = 16_000;
const MIN_WAV_FRAMES = SAMPLE_RATE_HZ / 4; // 0.25s
const MAX_WAV_FRAMES = SAMPLE_RATE_HZ * 20; // 20s
const MAX_TOTAL_WAV_FRAMES = SAMPLE_RATE_HZ * 600; // 10 minutes total
const MAX_WAV_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_WAV_BYTES = 32 * 1024 * 1024;

const TOP_LEVEL_FIELDS = new Set(["title", "turns"]);
const TURN_FIELDS = new Set(["name", "target", "text", "wav", "expect", "pauseMs"]);
const NAME_RE = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejects ASCII control characters
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const RESERVED_NAMES = new Set([
  "abstract", "await", "boolean", "break", "byte", "case", "catch", "char",
  "class", "const", "continue", "constructor", "debugger", "default", "delete",
  "do", "double", "else", "enum", "export", "extends", "false", "final",
  "finally", "float", "for", "function", "goto", "if", "implements", "import",
  "in", "instanceof", "int", "interface", "let", "long", "native", "new",
  "null", "package", "private", "protected", "prototype", "public", "return",
  "short", "static", "super", "switch", "synchronized", "this", "throw",
  "throws", "transient", "true", "try", "typeof", "var", "void", "volatile",
  "while", "with", "yield",
]);

function invalid(message) {
  throw new Error(`Invalid scenario manifest: ${message}`);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record, key) {
  return  Object.hasOwn(record, key);
}

function assertAllowedKeys(record, allowed, label) {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) invalid(`${label} has unsupported field "${key}"`);
  }
}

function requireFields(record, fields, label) {
  for (const field of fields) {
    if (!hasOwn(record, field)) invalid(`${label} is missing required field "${field}"`);
  }
}

function validateBoundedText(value, label, maxChars) {
  if (typeof value !== "string") invalid(`${label} must be a string`);
  if (value.trim() === "") invalid(`${label} must not be empty`);
  if (value.length > maxChars) {
    invalid(`${label} must be at most ${maxChars} characters (got ${value.length})`);
  }
  if (CONTROL_RE.test(value)) invalid(`${label} must not contain control characters`);
}

function validateName(value, seenNames) {
  const label = "turn name";
  if (typeof value !== "string") invalid(`${label} must be a string`);
  if (value.length > MAX_NAME_CHARS) {
    invalid(`${label} "${value}" is too long; names must be at most ${MAX_NAME_CHARS} characters`);
  }
  if (!NAME_RE.test(value)) {
    invalid(
      `${label} "${value}" must be a short lowercase slug starting with a letter ` +
        "and containing only lowercase letters, digits, and single - or _ separators",
    );
  }
  if (RESERVED_NAMES.has(value)) invalid(`${label} "${value}" is a reserved JS word`);
  if (seenNames.has(value)) invalid(`duplicate turn name "${value}"; turn names must be unique`);
  seenNames.add(value);
  return value;
}

function validatePauseMs(value, label) {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_PAUSE_MS) {
    invalid(`${label} pauseMs must be an integer between 0 and ${MAX_PAUSE_MS}`);
  }
  return value === 0 ? 0 : value;
}

function validateExpect(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid(`${label} expect must be an array of strings`);
  if (value.length > MAX_EXPECT_PHRASES) {
    invalid(`${label} expect must contain at most ${MAX_EXPECT_PHRASES} phrases (got ${value.length})`);
  }
  value.forEach((phrase, index) => {
    validateBoundedText(phrase, `${label} expect[${index}]`, MAX_EXPECT_CHARS);
  });
  return [...value];
}

function isInsideDirectory(base, target) {
  const relative = path.relative(base, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export function parseWavPcm16Frames(buf, label) {
  if (buf.length < 12) invalid(`${label}: file is too small to be a RIFF/WAVE file`);
  if (buf.toString("ascii", 0, 4) !== "RIFF") invalid(`${label}: missing RIFF chunk`);
  if (buf.toString("ascii", 8, 12) !== "WAVE") invalid(`${label}: missing WAVE identifier`);

  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 4) invalid(`${label}: RIFF chunk size ${riffSize} is too small`);
  if (riffSize !== 0xffffffff && riffSize + 8 > buf.length) {
    invalid(`${label}: RIFF chunk size ${riffSize} exceeds the file size (truncated file)`);
  }

  let fmt = null;
  let dataLength = null;
  let offset = 12;
  while (offset < buf.length) {
    if (offset + 8 > buf.length) {
      if (buf.subarray(offset).every((byte) => byte === 0)) break;
      invalid(`${label}: truncated chunk header at byte ${offset}`);
    }
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    const end = body + size;
    if (end > buf.length) {
      invalid(`${label}: chunk "${id}" at byte ${offset} claims ${size} bytes and is truncated`);
    }
    if (id === "fmt ") {
      if (fmt) invalid(`${label}: duplicate fmt chunk`);
      if (size < 16) invalid(`${label}: fmt chunk is ${size} bytes, expected at least 16`);
      fmt = { start: body, size };
    } else if (id === "data") {
      if (dataLength !== null) invalid(`${label}: duplicate data chunk`);
      dataLength = size;
    }
    // Unknown chunks (LIST, fact, bext, JUNK, ...) are skipped. RIFF chunks
    // are word-aligned, so odd-sized chunks carry one padding byte.
    offset = end + (size % 2);
  }

  if (!fmt) invalid(`${label}: missing fmt chunk`);
  if (dataLength === null) invalid(`${label}: missing data chunk`);

  const fmtStart = fmt.start;
  const audioFormat = buf.readUInt16LE(fmtStart);
  const channels = buf.readUInt16LE(fmtStart + 2);
  const sampleRate = buf.readUInt32LE(fmtStart + 4);
  const bitsPerSample = buf.readUInt16LE(fmtStart + 14);

  if (audioFormat === 0xfffe) {
    // WAVE_FORMAT_EXTENSIBLE: accept only a PCM subformat with 16 valid bits.
    if (fmt.size < 40) invalid(`${label}: extensible fmt chunk is ${fmt.size} bytes, expected at least 40`);
    const validBits = buf.readUInt16LE(fmtStart + 18);
    const subFormat = buf.readUInt32LE(fmtStart + 24);
    const expectedSuffix = Buffer.from([
      0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
    ]);
    if (validBits !== 16 || subFormat !== 1 || !buf.subarray(fmtStart + 28, fmtStart + 40).equals(expectedSuffix)) {
      invalid(`${label}: expected PCM16 audio, got WAVE_FORMAT_EXTENSIBLE with a non-PCM16 subformat`);
    }
  } else if (audioFormat !== 1) {
    invalid(`${label}: expected PCM audio (format 1), got audio format ${audioFormat}`);
  }
  if (channels !== 1) invalid(`${label}: expected mono audio, got ${channels} channels`);
  if (sampleRate !== SAMPLE_RATE_HZ) {
    invalid(`${label}: expected ${SAMPLE_RATE_HZ} Hz audio, got ${sampleRate} Hz`);
  }
  if (bitsPerSample !== 16) invalid(`${label}: expected 16-bit PCM audio, got ${bitsPerSample}-bit audio`);
  if (dataLength % 2 !== 0) invalid(`${label}: data chunk has a partial 16-bit sample (${dataLength} bytes)`);

  const frames = dataLength / 2;
  if (frames < MIN_WAV_FRAMES || frames > MAX_WAV_FRAMES) {
    const seconds = (frames / SAMPLE_RATE_HZ).toFixed(3);
    invalid(
      `${label}: duration ${seconds}s (${frames} frames) is outside the allowed ` +
        `${MIN_WAV_FRAMES / SAMPLE_RATE_HZ}s-${MAX_WAV_FRAMES / SAMPLE_RATE_HZ}s range`,
    );
  }
  return frames;
}

function validateWavReference(rawWav, label, baseDirAbs, baseRealDir, totals) {
  if (typeof rawWav !== "string") invalid(`${label} wav must be a string`);
  if (rawWav.trim() === "") invalid(`${label} wav must not be empty`);
  if (rawWav !== rawWav.trim()) invalid(`${label} wav "${rawWav}" must not have leading or trailing whitespace`);
  if (rawWav.includes("\0") || rawWav.includes("\\")) {
    invalid(`${label} wav "${rawWav}" must be a relative path using forward slashes`);
  }
  if (path.isAbsolute(rawWav) || /^[A-Za-z]:/.test(rawWav)) {
    invalid(`${label} wav "${rawWav}" must be relative to the manifest, not absolute`);
  }
  if (path.extname(rawWav).toLowerCase() !== ".wav") {
    invalid(`${label} wav "${rawWav}" must name a .wav file`);
  }

  const candidatePath = path.resolve(baseDirAbs, rawWav);
  if (!isInsideDirectory(baseDirAbs, candidatePath)) {
    invalid(`${label} wav "${rawWav}" escapes the manifest directory tree`);
  }

  let realPath;
  try {
    realPath = realpathSync(candidatePath);
  } catch (error) {
    invalid(`${label} wav "${rawWav}" cannot be read: ${error.message}`);
  }
  if (!isInsideDirectory(baseRealDir, realPath)) {
    invalid(`${label} wav "${rawWav}" resolves outside the manifest directory tree`);
  }

  let stat;
  try {
    stat = statSync(realPath);
  } catch (error) {
    invalid(`${label} wav "${rawWav}" cannot be read: ${error.message}`);
  }
  if (!stat.isFile()) invalid(`${label} wav "${rawWav}" is not a regular file`);
  if (stat.size > MAX_WAV_FILE_BYTES) {
    invalid(
      `${label} wav "${rawWav}" is ${stat.size} bytes, exceeding the ${MAX_WAV_FILE_BYTES} byte per-file limit`,
    );
  }
  if (totals.bytes + stat.size > MAX_TOTAL_WAV_BYTES) {
    invalid(`${label} wav "${rawWav}" would exceed the total wav size limit of ${MAX_TOTAL_WAV_BYTES} bytes`);
  }

  let buffer;
  try {
    buffer = readFileSync(realPath);
  } catch (error) {
    invalid(`${label} wav "${rawWav}" cannot be read: ${error.message}`);
  }
  if (buffer.length > MAX_WAV_FILE_BYTES) {
    invalid(
      `${label} wav "${rawWav}" is ${buffer.length} bytes, exceeding the ${MAX_WAV_FILE_BYTES} byte per-file limit`,
    );
  }
  if (totals.bytes + buffer.length > MAX_TOTAL_WAV_BYTES) {
    invalid(`${label} wav "${rawWav}" would exceed the total wav size limit of ${MAX_TOTAL_WAV_BYTES} bytes`);
  }

  const frames = parseWavPcm16Frames(buffer, `${label} wav "${rawWav}"`);
  if (totals.frames + frames > MAX_TOTAL_WAV_FRAMES) {
    invalid(
      `${label} wav "${rawWav}" would exceed the total wav duration limit of ` +
        `${MAX_TOTAL_WAV_FRAMES / SAMPLE_RATE_HZ}s`,
    );
  }
  totals.bytes += buffer.length;
  totals.frames += frames;
  return candidatePath;
}

/**
 * Synchronously load and validate a voice scenario manifest.
 *
 * @param {string} filePath Path to a local JSON manifest.
 * @returns {{title: string, turns: Array<object>}} Scenario with normalized
 *   turns: original name/target/text (and wav/expect when present), expect
 *   defaulting to [], pauseMs defaulting to 0, plus wavPath (absolute path
 *   to the validated WAV file, or null when the runner should use macOS say).
 */
export function loadScenario(filePath) {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    throw new TypeError("loadScenario: filePath must be a non-empty string");
  }

  const manifestAbs = path.resolve(filePath);
  let stat;
  try {
    stat = statSync(manifestAbs);
  } catch (error) {
    invalid(`cannot read scenario manifest "${filePath}": ${error.message}`);
  }
  if (!stat.isFile()) invalid(`scenario manifest "${filePath}" is not a regular file`);
  if (stat.size > MAX_MANIFEST_BYTES) {
    invalid(`scenario manifest "${filePath}" is ${stat.size} bytes, exceeding the ${MAX_MANIFEST_BYTES} byte limit`);
  }

  let raw;
  try {
    raw = readFileSync(manifestAbs);
  } catch (error) {
    invalid(`cannot read scenario manifest "${filePath}": ${error.message}`);
  }
  if (raw.length > MAX_MANIFEST_BYTES) {
    invalid(`scenario manifest "${filePath}" is ${raw.length} bytes, exceeding the ${MAX_MANIFEST_BYTES} byte limit`);
  }

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    invalid(`scenario manifest "${filePath}" is not valid UTF-8`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    invalid(`scenario manifest "${filePath}" is not valid JSON: ${error.message}`);
  }

  if (!isRecord(data)) invalid("top level must be a JSON object with title and turns");
  assertAllowedKeys(data, TOP_LEVEL_FIELDS, "top level");
  requireFields(data, ["title", "turns"], "top level");
  validateBoundedText(data.title, "title", MAX_TITLE_CHARS);

  if (!Array.isArray(data.turns)) invalid("turns must be an array");
  if (data.turns.length === 0) invalid("turns must contain at least one turn");
  if (data.turns.length > MAX_TURNS) {
    invalid(`turns must contain at most ${MAX_TURNS} turns (got ${data.turns.length})`);
  }

  const baseDirAbs = path.dirname(manifestAbs);
  let baseRealDir;
  try {
    baseRealDir = realpathSync(baseDirAbs);
  } catch (error) {
    invalid(`cannot read manifest directory "${baseDirAbs}": ${error.message}`);
  }

  const seenNames = new Set();
  const totals = { bytes: 0, frames: 0 };

  const turns = data.turns.map((rawTurn, index) => {
    const turnLabel = `turns[${index}]`;
    if (!isRecord(rawTurn)) invalid(`${turnLabel} must be an object`);
    assertAllowedKeys(rawTurn, TURN_FIELDS, turnLabel);
    requireFields(rawTurn, ["name", "target", "text"], turnLabel);

    const name = validateName(rawTurn.name, seenNames);
    const label = `${turnLabel} ("${name}")`;

    if (rawTurn.target !== "patient" && rawTurn.target !== "nurse") {
      invalid(`${label} target must be exactly "patient" or "nurse" (got ${JSON.stringify(rawTurn.target)})`);
    }
    validateBoundedText(rawTurn.text, `${label} text`, MAX_TEXT_CHARS);

    const expect = validateExpect(hasOwn(rawTurn, "expect") ? rawTurn.expect : undefined, label);
    const pauseMs = validatePauseMs(hasOwn(rawTurn, "pauseMs") ? rawTurn.pauseMs : undefined, label);

    let wavPath = null;
    if (hasOwn(rawTurn, "wav")) {
      wavPath = validateWavReference(rawTurn.wav, label, baseDirAbs, baseRealDir, totals);
    }

    return {
      name,
      target: rawTurn.target,
      text: rawTurn.text,
      ...(hasOwn(rawTurn, "wav") ? { wav: rawTurn.wav } : {}),
      expect,
      pauseMs,
      wavPath,
    };
  });

  return { title: data.title, turns };
}

function normalizeForPhraseMatch(value) {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

const LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;
const NUMBER_RE = /\p{N}/u;

function isLetterOrNumber(char) {
  return char !== null && LETTER_OR_NUMBER_RE.test(char);
}

function isNumberChar(char) {
  return char !== null && NUMBER_RE.test(char);
}

function codePointBefore(value, index) {
  if (index <= 0) return null;
  let start = index - 1;
  const unit = value.charCodeAt(start);
  // Step over a surrogate pair so astral letter/number neighbours are
  // classified as the single code point they represent.
  if (unit >= 0xdc00 && unit <= 0xdfff && start > 0) {
    const high = value.charCodeAt(start - 1);
    if (high >= 0xd800 && high <= 0xdbff) start -= 1;
  }
  return value.slice(start, index);
}

function codePointAfter(value, index) {
  if (index >= value.length) return null;
  return String.fromCodePoint(value.codePointAt(index));
}

function firstCodePoint(value) {
  return value ? String.fromCodePoint(value.codePointAt(0)) : null;
}

function lastCodePoint(value) {
  return value ? codePointBefore(value, value.length) : null;
}

/**
 * Whether the literal normalized phrase occurs in the literal normalized
 * reply at a whole-word boundary.
 *
 * A boundary is required only at a phrase edge that is itself a Unicode
 * letter or number: the neighbouring reply character (when present) then
 * must not be a letter or number. This rejects "pulse" inside "pulseless"
 * or "impulse" and "92" inside "192". Phrase edges that are punctuation
 * impose no boundary, so punctuation-bearing phrases keep their literal
 * meaning.
 *
 * One decimal refinement: a "." flanked by digits on the outer side is part
 * of the same decimal number, not a boundary for a numeric phrase edge.
 * Hence "92" does not match inside "92.5" (and "5" does not match inside
 * the "120.5" fraction), while "92" still matches a sentence-final "92.".
 *
 * The search is a plain indexOf scan (no RegExp is built from the phrase),
 * so regex-significant punctuation such as "a+b (x)" stays literal. Later
 * occurrences are retried after a boundary failure, so "pulseless pulse"
 * still matches "pulse" at its second occurrence.
 */
function phraseOccursAtWordBoundary(normalizedReply, normalizedPhrase) {
  if (normalizedPhrase === "") return false;
  const first = firstCodePoint(normalizedPhrase);
  const last = lastCodePoint(normalizedPhrase);
  const requireLeadingBoundary = isLetterOrNumber(first);
  const requireTrailingBoundary = isLetterOrNumber(last);
  const startsWithNumber = isNumberChar(first);
  const endsWithNumber = isNumberChar(last);

  let searchFrom = 0;
  while (searchFrom <= normalizedReply.length) {
    const index = normalizedReply.indexOf(normalizedPhrase, searchFrom);
    if (index === -1) return false;
    const endIndex = index + normalizedPhrase.length;
    const previousChar = codePointBefore(normalizedReply, index);
    const nextChar = codePointAfter(normalizedReply, endIndex);

    let atBoundary = true;
    if (requireLeadingBoundary && isLetterOrNumber(previousChar)) {
      atBoundary = false;
    } else if (
      startsWithNumber &&
      previousChar === "." &&
      isNumberChar(codePointBefore(normalizedReply, index - 1))
    ) {
      atBoundary = false;
    }
    if (atBoundary && requireTrailingBoundary && isLetterOrNumber(nextChar)) {
      atBoundary = false;
    } else if (
      atBoundary &&
      endsWithNumber &&
      nextChar === "." &&
      isNumberChar(codePointAfter(normalizedReply, endIndex + 1))
    ) {
      atBoundary = false;
    }
    if (atBoundary) return true;
    searchFrom = index + 1;
  }
  return false;
}

/**
 * Check that every required phrase in turn.expect appears in reply.
 * Phrases are literal (not regular expressions) and comparison is case
 * insensitive; whitespace differences are normalized, punctuation is not.
 * When a phrase begins or ends with a Unicode letter or number, that edge
 * must also fall on a whole-word boundary in the reply (see
 * phraseOccursAtWordBoundary); a decimal point between digits does not
 * create such a boundary for a numeric edge.
 * A turn with no expectations matches any reply. A non-string reply only
 * matches a turn with no expectations.
 */
export function matchesReply(turn, reply) {
  if (!isRecord(turn)) throw new TypeError("matchesReply: turn must be an object");
  const expect = turn.expect === undefined ? [] : turn.expect;
  if (
    !Array.isArray(expect) ||
    expect.some((phrase) => typeof phrase !== "string" || phrase.trim() === "")
  ) {
    throw new TypeError("matchesReply: turn.expect must be an array of non-empty strings");
  }
  if (expect.length === 0) return true;
  if (typeof reply !== "string") return false;
  const normalizedReply = normalizeForPhraseMatch(reply);
  return expect.every((phrase) =>
    phraseOccursAtWordBoundary(normalizedReply, normalizeForPhraseMatch(phrase)),
  );
}

// Apostrophe and hyphen spellings that STT may drop or turn into a space.
// U+02BC is a letter by category, so it is checked before core characters.
const OPTIONAL_SEPARATOR_CHARS = new Set([
  "'",
  "\u2019",
  "\u02BC",
  "-",
  "\u2010",
  "\u2011",
]);

function isTranscriptCoreChar(char) {
  return !OPTIONAL_SEPARATOR_CHARS.has(char) && LETTER_OR_NUMBER_RE.test(char);
}

// Classify the run of non-core characters between two core characters.
function transcriptSeparatorKind(run) {
  if (run === "") return "none";
  // A run of only apostrophes/hyphens between core characters is internal
  // to a word, e.g. the "'" in "don't" or the "-" in "follow-up".
  for (const char of run) {
    if (!OPTIONAL_SEPARATOR_CHARS.has(char)) return "required";
  }
  return "optional";
}

function transcriptTokens(value) {
  const normalized = value.normalize("NFKC").toLowerCase();
  const chars = [];
  const separators = [];
  let pendingRun = "";
  for (const char of normalized) {
    if (isTranscriptCoreChar(char)) {
      // Leading punctuation is ignored, like trimming the old normalization.
      if (chars.length > 0) separators.push(transcriptSeparatorKind(pendingRun));
      chars.push(char);
      pendingRun = "";
    } else {
      pendingRun += char;
    }
  }
  // Trailing pendingRun is ignored, like trimming the old normalization.
  return { chars, separators };
}

function transcriptSeparatorsMatch(referenceSeparator, actualSeparator) {
  // An optional internal apostrophe/hyphen may surface in the other
  // transcript as a separator (converted to a space) or not at all
  // (removed). Required separators and "none" stay strict, so a plain
  // space never matches a missing separator.
  return (
    referenceSeparator === actualSeparator ||
    referenceSeparator === "optional" ||
    actualSeparator === "optional"
  );
}

/**
 * Compare a reference transcript with an actual transcript after case and
 * punctuation normalization: both are lowercased, and runs of punctuation
 * and other non-letter/non-number characters become required word
 * separators (whitespace collapsed, edges trimmed).
 *
 * Sole exception: a run consisting only of internal apostrophes/hyphens
 * between letter/number characters is an optional separator, decided per
 * occurrence, so STT output may drop it or space it ("don't" matches both
 * "dont" and "don t"; "follow-up" matches "followup" and "follow up").
 * A decimal point is not optional: "120.5" matches "120 5" but not "1205".
 * Non-string inputs never match.
 */
export function transcriptMatches(reference, actual) {
  if (typeof reference !== "string" || typeof actual !== "string") return false;
  const referenceTokens = transcriptTokens(reference);
  const actualTokens = transcriptTokens(actual);
  if (referenceTokens.chars.length !== actualTokens.chars.length) return false;
  for (let index = 0; index < referenceTokens.chars.length; index += 1) {
    if (referenceTokens.chars[index] !== actualTokens.chars[index]) return false;
    if (
      index > 0 &&
      !transcriptSeparatorsMatch(
        referenceTokens.separators[index - 1],
        actualTokens.separators[index - 1],
      )
    ) {
      return false;
    }
  }
  return true;
}
