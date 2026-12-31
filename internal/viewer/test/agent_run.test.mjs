import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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
  assert.deepEqual(buildArgs("biome", ["biome", "lint", "."], true), ["biome", "lint", ".", "--reporter=concise", "--diagnostic-level=error"]);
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

test("formatAuditSummary reports a failed audit instead of zero counts", () => {
  const sample = JSON.stringify({ error: { code: "ENOTFOUND", summary: "registry unreachable" } });
  assert.equal(formatAuditSummary(sample), "audit: FAILED ENOTFOUND registry unreachable");
  const withMessage = JSON.stringify({ error: { code: "EAI_AGAIN", message: "dns failed" } });
  assert.equal(formatAuditSummary(withMessage), "audit: FAILED EAI_AGAIN dns failed");
});

test("formatAuditSummary throws when metadata.vulnerabilities is missing or not an object", () => {
  assert.throws(() => formatAuditSummary(JSON.stringify({ advisories: {} })), /metadata\.vulnerabilities/);
  assert.throws(
    () => formatAuditSummary(JSON.stringify({ metadata: { vulnerabilities: "nope" } })),
    /metadata\.vulnerabilities/,
  );
});

test("formatAuditSummary lists v2 high/critical packages with object via titles", () => {
  const sample = JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: {
      "bad-pkg": { name: "bad-pkg", severity: "high", via: [{ title: "Bad Thing", severity: "high" }] },
      "ok-pkg": { name: "ok-pkg", severity: "low", via: [{ title: "Minor", severity: "low" }] },
      "crit-pkg": { name: "crit-pkg", severity: "critical", via: [{ title: "Critical Thing" }] },
    },
    metadata: { vulnerabilities: { info: 0, low: 1, moderate: 0, high: 1, critical: 1 } },
  });
  assert.equal(
    formatAuditSummary(sample),
    "audit: info=0 low=1 moderate=0 high=1 critical=1\n  high bad-pkg Bad Thing\n  critical crit-pkg Critical Thing",
  );
});

test("formatAuditSummary lists v2 high/critical packages with string via entries", () => {
  const sample = JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: {
      "str-pkg": { name: "str-pkg", severity: "high", via: ["via-pkg"] },
    },
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
  });
  const result = formatAuditSummary(sample);
  assert.equal(result, "audit: info=0 low=0 moderate=0 high=1 critical=0\n  high str-pkg");
  assert.ok(!result.includes("undefined"));
});

test("agent-run passes through a failed audit exit code and prints the FAILED line", () => {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), "../../../scripts/agent-run.mjs");
  const dir = mkdtempSync(join(tmpdir(), "agent-run-audit-"));
  try {
    const stubPath = join(dir, "stub-audit.mjs");
    writeFileSync(
      stubPath,
      'console.log(JSON.stringify({error:{code:"ENOTFOUND",summary:"registry unreachable"}})); process.exit(1);\n',
    );
    const result = spawnSync(process.execPath, [script, "audit", "--", process.execPath, stubPath], {
      env: { ...process.env, OPENCLOUDXR_AGENT_OUTPUT: "1" },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /audit: FAILED ENOTFOUND registry unreachable/);
    assert.ok(!result.stdout.includes("info="));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
