import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addedLines,
  judge,
  measuredBy,
  ranges,
  readGoProfile,
  readLcov,
} from "../../../scripts/new-coverage.mjs";

const numbered = (from, to) =>
  new Map(Array.from({ length: to - from + 1 }, (_, i) => [from + i, `run(${i});`]));

test("reads added lines, even when a line looks like a diff header", () => {
  const diff = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -3 +3,2 @@ context",
    "-old",
    "+one",
    "+++ b/fake.ts",
    "@@ -9 +10 @@",
    "-x",
    "+two",
  ].join("\n");
  const files = addedLines(diff);
  assert.deepEqual([...files.keys()], ["a.ts"]);
  assert.deepEqual([...files.get("a.ts").keys()], [3, 4, 10]);
});

test("counts lines and branches together, as SonarQube does", () => {
  const report = readLcov("SF:src/a.ts\nDA:1,1\nDA:2,0\nBRDA:1,0,0,1\nBRDA:1,0,1,-\n", "/r/pkg", "/r");
  const result = judge(new Map([["pkg/src/a.ts", numbered(1, 5)]]), report);
  assert.equal(result.percent, 50);
  assert.equal(result.lineCount, 2);
  assert.deepEqual(result.gaps, [{ file: "pkg/src/a.ts", lines: [1, 2] }]);
});

test("fails below 80% once the branch adds 20 lines, tests included", () => {
  const added = new Map([["a.ts", numbered(1, 3)]]);
  assert.equal(judge(added, new Map(), 19).failed, false);
  assert.equal(judge(added, new Map(), 20).failed, true);
});

test("a file no test loads counts as untested, without its comments and brackets", () => {
  const lines = new Map([
    [1, "// note"],
    [2, "run();"],
    [3, "});"],
    [4, ""],
  ]);
  assert.deepEqual(judge(new Map([["a.ts", lines]]), new Map()).gaps, [{ file: "a.ts", lines: [2] }]);
});

test("reads a Go cover profile", () => {
  const report = readGoProfile(
    "mode: set\nex.com/m/p/a.go:2.10,4.3 2 0\nex.com/m/p/a.go:4.3,5.2 1 1\n",
    "ex.com/m",
  );
  assert.deepEqual(
    [...report.get("p/a.go").lines],
    [
      [2, 0],
      [3, 0],
      [4, 1],
      [5, 1],
    ],
  );
});

test("measures the files SonarQube measures", () => {
  const measured = measuredBy(
    "sonar.sources=src,packages\nsonar.test.inclusions=**/tests/**/*.test.ts\nsonar.exclusions=**/dist/**\nsonar.coverage.exclusions=**/*.gen.ts\n",
  );
  assert.equal(measured("packages/a/src/b.ts"), true);
  assert.equal(measured("src/b.tsx"), true);
  for (const file of [
    "docs/b.ts",
    "packages/a/tests/b.test.ts",
    "packages/a/dist/b.js",
    "src/b.gen.ts",
    "src/b.md",
  ]) {
    assert.equal(measured(file), false, file);
  }
});

test("joins neighbouring lines", () => {
  assert.equal(ranges([1, 2, 3, 7]), "1-3, 7");
});
