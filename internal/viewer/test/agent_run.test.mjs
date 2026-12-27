import assert from "node:assert/strict";
import test from "node:test";
import { buildArgs, detectAgent, formatAuditSummary } from "../../../scripts/agent-run.mjs";

test("detectAgent respects explicit override and agent env vars", () => {
  assert.equal(detectAgent({ OPENCLOUDXR_AGENT_OUTPUT: "1" }), true);
  assert.equal(detectAgent({ OPENCLOUDXR_AGENT_OUTPUT: "0", OPENCODE: "1" }), false);
  assert.equal(detectAgent({ OPENCODE: "1" }), true);
  assert.equal(detectAgent({ CLAUDECODE: "1" }), true);
  assert.equal(detectAgent({}), false);
});

test("buildArgs injects compact flags only in agent mode", () => {
  assert.deepEqual(buildArgs("biome", ["biome", "lint", "."], false), ["biome", "lint", "."]);
  assert.deepEqual(buildArgs("biome", ["biome", "lint", "."], true), ["biome", "lint", ".", "--reporter=summary"]);
  assert.deepEqual(buildArgs("knip", ["knip"], true), ["knip", "--no-progress", "--reporter", "compact"]);
  assert.deepEqual(buildArgs("node-test", ["node", "--test", "a.test.mjs"], true), [
    "node",
    "--test",
    "--test-reporter=dot",
    "a.test.mjs",
  ]);
  assert.deepEqual(buildArgs("go-test", ["go", "test", "-v", "./..."], true), ["go", "test", "./..."]);
  assert.deepEqual(buildArgs("audit", ["pnpm", "audit"], true), ["pnpm", "audit", "--json"]);
});

test("formatAuditSummary condenses pnpm audit JSON to counts + high/critical only", () => {
  const sample = JSON.stringify({
    metadata: { vulnerabilities: { info: 0, low: 1, moderate: 0, high: 1, critical: 0 } },
    advisories: {
      "1": { id: 1, severity: "low", title: "Minor", module_name: "foo" },
      "2": { id: 2, severity: "high", title: "RCE", module_name: "bar" },
    },
  });
  assert.equal(
    formatAuditSummary(sample),
    "audit: info=0 low=1 moderate=0 high=1 critical=0\n  high 2 RCE (bar)",
  );
});
