#!/usr/bin/env node
/**
 * Agent-friendly command runner (modeled on simnova/intent-means, zero deps).
 *
 * Usage: node scripts/agent-run.mjs <tool> -- <command> [args...]
 *
 * Detects AI coding agents and appends compact, low-token output flags.
 * In human mode, runs the underlying command unchanged.
 * Override: OPENCLOUDXR_AGENT_OUTPUT=1 forces agent mode; 0 forces human mode.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const AGENT_ENV_VARS = [
  "AI_AGENT",
  "ANTIGRAVITY",
  "CLAUDECODE",
  "CLAUDE_CODE",
  "OPENCODE",
  "CURSOR_AGENT",
  "CODEX",
  "CODEX_CI",
  "CODEX_SANDBOX",
  "CODEX_THREAD_ID",
  "GEMINI_CLI",
  "GOOSE",
  "DEVIN",
  "AGENT",
];

export const ALLOWED_TOOLS = ["biome", "knip", "e18e", "audit", "node-test", "go-test"];

export function isTruthy(value) {
  if (value === undefined || value === null) return false;
  const v = String(value).trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false" && v !== "no";
}

export function detectAgent(env = process.env) {
  if (env.OPENCLOUDXR_AGENT_OUTPUT === "1") return true;
  if (env.OPENCLOUDXR_AGENT_OUTPUT === "0") return false;
  return AGENT_ENV_VARS.some((key) => isTruthy(env[key]));
}

export function hasFlag(args, flag) {
  return args.some((arg) => arg === flag || String(arg).startsWith(`${flag}=`));
}

export function buildArgs(tool, args, agent) {
  const out = [...args];
  if (!agent) return out;
  switch (tool) {
    case "biome":
      // One line per problem with its place and message; warnings do not fail the run.
      if (!hasFlag(out, "--reporter")) out.push("--reporter=concise");
      if (!hasFlag(out, "--diagnostic-level")) out.push("--diagnostic-level=error");
      break;
    case "knip":
      if (!hasFlag(out, "--no-progress")) out.push("--no-progress");
      if (!hasFlag(out, "--reporter")) out.push("--reporter", "compact");
      break;
    case "e18e":
      if (!hasFlag(out, "--quiet")) out.push("--quiet");
      break;
    case "audit":
      if (!hasFlag(out, "--json")) out.push("--json");
      break;
    case "node-test":
      if (!hasFlag(out, "--test-reporter")) {
        const idx = out.indexOf("--test");
        if (idx !== -1) out.splice(idx + 1, 0, "--test-reporter=dot");
        else out.push("--test-reporter=dot");
      }
      break;
    case "go-test":
      return out.filter((a) => a !== "-v");
    default:
      break;
  }
  return out;
}

export function formatAuditSummary(stdout) {
  const json = JSON.parse(stdout.trim());
  const error = json?.error;
  if (error && typeof error === "object") {
    const code = error.code ?? "";
    const detail = error.summary || error.message || "";
    return ["audit: FAILED", code, detail].filter(Boolean).join(" ");
  }
  if (typeof error === "string" && error) {
    return `audit: FAILED ${error}`;
  }
  const vulns = json?.metadata?.vulnerabilities;
  if (!vulns || typeof vulns !== "object" || Array.isArray(vulns)) {
    throw new Error("audit: missing metadata.vulnerabilities");
  }
  const keys = ["info", "low", "moderate", "high", "critical"];
  const lines = [`audit: ${keys.map((k) => `${k}=${vulns[k] ?? 0}`).join(" ")}`];
  const advisories = json?.advisories;
  if (advisories && typeof advisories === "object" && Object.keys(advisories).length > 0) {
    for (const [key, adv] of Object.entries(advisories)) {
      const sev = adv?.severity;
      if (sev === "high" || sev === "critical") {
        const id = adv?.id ?? key;
        const title = adv?.title || "";
        const mod = adv?.module_name || adv?.module || "";
        lines.push(`  ${sev} ${id} ${title} (${mod})`.trimEnd());
      }
    }
  } else if (
    json?.vulnerabilities &&
    typeof json.vulnerabilities === "object" &&
    !Array.isArray(json.vulnerabilities)
  ) {
    for (const [key, vuln] of Object.entries(json.vulnerabilities)) {
      if (!vuln || typeof vuln !== "object") continue;
      const viaEntries = Array.isArray(vuln.via) ? vuln.via : [];
      const objectVia = viaEntries.find((entry) => entry && typeof entry === "object");
      const sev = vuln.severity || objectVia?.severity;
      if (sev !== "high" && sev !== "critical") continue;
      const name = vuln.name || key;
      const title = objectVia?.title || "";
      lines.push(`  ${sev} ${name} ${title}`.trimEnd());
    }
  }
  return lines.join("\n");
}

function finish(result) {
  if (result.error) {
    console.error(result.error.message || String(result.error));
    process.exit(1);
  }
  if (result.signal) {
    try {
      process.kill(process.pid, result.signal);
    } catch {
      process.exit(1);
    }
    return;
  }
  process.exit(result.status === null ? 1 : result.status);
}

function runAudit(cmdArgs) {
  const [cmd, ...args] = cmdArgs;
  const result = spawnSync(cmd, args, { stdio: "pipe", env: process.env, encoding: "utf8" });
  if (result.stderr) process.stderr.write(result.stderr);
  try {
    console.log(formatAuditSummary(result.stdout || ""));
  } catch {
    if (result.stdout) process.stdout.write(result.stdout);
  }
  finish(result);
}

function main() {
  const argv = process.argv.slice(2);
  const tool = argv[0];
  const sep = argv.indexOf("--");
  const cmdArgs = sep === -1 ? argv.slice(1) : argv.slice(sep + 1);
  if (!tool || !ALLOWED_TOOLS.includes(tool) || cmdArgs.length === 0) {
    console.error(
      `Usage: node scripts/agent-run.mjs <tool> -- <command> [args...]\nTools: ${ALLOWED_TOOLS.join(", ")}`,
    );
    process.exit(2);
  }
  const agent = detectAgent(process.env);
  if (agent && !process.env.AI_AGENT) process.env.AI_AGENT = "opencloudxr";
  const finalArgs = buildArgs(tool, cmdArgs, agent);
  if (tool === "audit" && agent) {
    runAudit(finalArgs);
  } else {
    const [cmd, ...args] = finalArgs;
    finish(spawnSync(cmd, args, { stdio: "inherit", env: process.env }));
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) main();
