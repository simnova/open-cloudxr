// Long runs of one character used to make these take seconds, which stopped
// the demo server for everyone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { routeActor, verbalizeForTts } from "../llm-actor.mjs";
import { lowLatencyEarlyCloseSafe } from "../voice-bridge.mjs";
import { trimEndChars } from "../trim-chars.mjs";

const quickly = (work) => {
  const started = performance.now();
  work();
  assert.ok(performance.now() - started < 1000, "must not rescan the same characters");
};

test("trimEndChars removes only the listed characters, and only at the end", () => {
  assert.equal(trimEndChars("http://host/a//", "/"), "http://host/a");
  assert.equal(trimEndChars("///", "/"), "");
  assert.equal(trimEndChars("a?", "/"), "a?");
});

test("long runs of digits, spaces and slashes are read in one pass", () => {
  quickly(() => verbalizeForTts(`${"1".repeat(30000)}x`));
  quickly(() => routeActor(`nurse${" ".repeat(30000)}x`));
  quickly(() => trimEndChars(`${"/".repeat(200000)}x`, "/"));
});

test("numbers are still read out in full", () => {
  assert.equal(verbalizeForTts("BP 138 / 86, 36.8 °C"), "blood pressure 138 over 86, 36 point 8 degrees");
  assert.equal(verbalizeForTts("pain 6/10, temperature 37 degrees Celsius"), "pain 6 out of 10, temperature 37 degrees");
});

test("an unfinished question with an ellipsis is not closed early", () => {
  assert.equal(lowLatencyEarlyCloseSafe("what are his vitals?"), true);
  assert.equal(lowLatencyEarlyCloseSafe("what are his vitals... ?"), false);
  assert.equal(lowLatencyEarlyCloseSafe("what are his vitals...?"), false);
});
