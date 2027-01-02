#!/usr/bin/env node
// Scan the whole repository with Snyk Code and fail on every medium or high
// finding that .snyk-code-exceptions.json does not list. Snyk Code ignores the
// `ignore` entries of a .snyk file, and its `exclude` entries hide whole files,
// so each reviewed finding is listed here by rule, file and flagged line.
// An entry that matches nothing fails too, so the list cannot go stale.
//
// Exit codes: 0 clean, 1 findings or stale exceptions, 2 the scan could not run.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXCEPTIONS = '.snyk-code-exceptions.json';

export function findings(sarif, readLines) {
  return (sarif.runs ?? []).flatMap((run) =>
    (run.results ?? []).map((result) => {
      const { artifactLocation, region } = result.locations[0].physicalLocation;
      const file = decodeURIComponent(artifactLocation.uri);
      return {
        rule: result.ruleId,
        path: file,
        line: region.startLine,
        code: (readLines(file)[region.startLine - 1] ?? '').trim(),
        level: result.level === 'error' ? 'high' : 'medium',
        message: result.message.text,
      };
    }),
  );
}

export function compare(found, exceptions) {
  for (const entry of exceptions) {
    if (![entry.rule, entry.path, entry.code, entry.reason].every((v) => typeof v === 'string' && v.trim())) {
      throw new Error(`${EXCEPTIONS}: every entry needs rule, path, code and reason`);
    }
  }
  const matches = (finding, entry) =>
    finding.rule === entry.rule && finding.path === entry.path && finding.code === entry.code;
  return {
    open: found.filter((finding) => !exceptions.some((entry) => matches(finding, entry))),
    stale: exceptions.filter((entry) => !found.some((finding) => matches(finding, entry))),
  };
}

function main() {
  const temp = mkdtempSync(path.join(tmpdir(), 'snyk-code-'));
  try {
    const report = path.join(temp, 'report.sarif');
    const org = process.env.SNYK_ORG ?? '1bba1810-90d1-4e80-9b9b-d92f47a79060';
    const scan = spawnSync(
      'snyk',
      ['code', 'test', `--org=${org}`, '--severity-threshold=medium', `--sarif-file-output=${report}`],
      { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 },
    );
    // 0 is clean and 1 is "findings"; anything else means there is no result.
    if (scan.status !== 0 && scan.status !== 1) {
      console.error(scan.stdout ?? '', scan.stderr ?? '', scan.error?.message ?? '');
      return 2;
    }
    const sarif = JSON.parse(readFileSync(report, 'utf8'));
    const found = findings(sarif, (file) => readFileSync(path.join(ROOT, file), 'utf8').split('\n'));
    if (scan.status === 1 && found.length === 0) {
      console.error('Snyk reported findings but its report lists none', scan.stdout);
      return 2;
    }
    const exceptions = JSON.parse(readFileSync(path.join(ROOT, EXCEPTIONS), 'utf8'));
    const { open, stale } = compare(found, exceptions);
    for (const f of open) console.error(`[${f.level}] ${f.rule} ${f.path}:${f.line}\n  ${f.code}\n  ${f.message}`);
    for (const e of stale) {
      console.error(`Remove this entry from ${EXCEPTIONS}, Snyk no longer reports it: ${e.rule} ${e.path}\n  ${e.code}`);
    }
    if (open.length > 0 || stale.length > 0) return 1;
    console.log(`Snyk Code: no open medium or high findings (${found.length} reviewed exceptions)`);
    return 0;
  } catch (error) {
    console.error(error);
    return 2;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
