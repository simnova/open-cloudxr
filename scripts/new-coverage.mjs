/**
 * Checks test coverage of the lines a branch adds, the way the SonarQube gate
 * does on the pull request: (covered lines + covered branches) / all of them,
 * at least 80%, and no verdict below 20 lines to cover.
 *
 * Usage: node scripts/new-coverage.mjs files        list the source files to measure
 *        node scripts/new-coverage.mjs check REPORT...   judge lcov files or Go cover profiles
 *
 * Write an lcov report as DIR=FILE when its paths start from DIR.
 * Compares the staged files with the point where the branch left origin/main,
 * or with COVERAGE_BASE.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIN_PERCENT = 80;
const MIN_LINES = 20;

const git = (...args) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

/** Added line numbers per file, from `git diff -U0`. */
export function addedLines(diff) {
  const files = new Map();
  let lines = null;
  let left = 0;
  let next = 0;
  for (const row of diff.split('\n')) {
    const hunk = left === 0 && row.match(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      next = Number(hunk[1]);
      left = Number(hunk[2] ?? 1);
    } else if (left > 0) {
      if (row.startsWith('+')) {
        lines?.set(next, row.slice(1));
        next += 1;
        left -= 1;
      }
    } else if (row.startsWith('+++ ')) {
      lines = new Map();
      if (row.startsWith('+++ b/')) files.set(row.slice(6).replace(/\t$/, ''), lines);
    }
  }
  return files;
}

const entry = (report, file) => {
  if (!report.has(file)) report.set(file, { lines: new Map(), branches: [] });
  return report.get(file);
};

/** Reads lcov. `base` is the directory its relative paths start from. */
export function readLcov(text, base, root, report = new Map()) {
  let current = null;
  for (const row of text.split('\n')) {
    if (row.startsWith('SF:')) {
      current = entry(report, path.relative(root, path.resolve(base, row.slice(3))));
    } else if (row.startsWith('DA:')) {
      const [line, hits] = row.slice(3).split(',').map(Number);
      current.lines.set(line, (current.lines.get(line) ?? 0) + hits);
    } else if (row.startsWith('BRDA:')) {
      const [line, , , hits] = row.slice(5).split(',');
      current.branches.push({ line: Number(line), hits: Number(hits) || 0 });
    }
  }
  return report;
}

/** Reads a Go cover profile. A line counts as covered when any block on it ran. */
export function readGoProfile(text, modulePath, report = new Map()) {
  for (const row of text.split('\n')) {
    const block = row.match(/^(.+):(\d+)\.\d+,(\d+)\.\d+ \d+ (\d+)$/);
    if (!block?.[1].startsWith(`${modulePath}/`)) continue;
    const { lines } = entry(report, block[1].slice(modulePath.length + 1));
    for (let line = Number(block[2]); line <= Number(block[3]); line += 1) {
      lines.set(line, (lines.get(line) ?? 0) + Number(block[4]));
    }
  }
  return report;
}

const isCode = (text) => !/^\s*(\/\/.*|\/?\*.*|[{}()[\];,]*)$/.test(text);

/** Totals for the added lines. A file no report mentions counts as untested. */
export function judge(added, report) {
  let total = 0;
  let covered = 0;
  let lineCount = 0;
  const gaps = [];
  for (const [file, lines] of added) {
    const data = report.get(file);
    const missed = new Set();
    for (const [line, text] of lines) {
      if (!isCode(text)) continue;
      const hits = data ? data.lines.get(line) : 0;
      if (hits === undefined) continue;
      total += 1;
      lineCount += 1;
      if (hits > 0) covered += 1;
      else missed.add(line);
    }
    for (const branch of data?.branches ?? []) {
      if (!lines.has(branch.line)) continue;
      total += 1;
      if (branch.hits > 0) covered += 1;
      else missed.add(branch.line);
    }
    if (missed.size > 0) gaps.push({ file, lines: [...missed].sort((a, b) => a - b) });
  }
  const percent = total === 0 ? 100 : (100 * covered) / total;
  return { percent, lineCount, gaps, failed: lineCount >= MIN_LINES && percent < MIN_PERCENT };
}

export function ranges(lines) {
  const out = [];
  for (const line of lines) {
    const last = out.at(-1);
    if (last && line <= last[1] + 1) last[1] = line;
    else out.push([line, line]);
  }
  return out.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(', ');
}

function globToRegExp(glob) {
  const source = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(
      /\*\*\/|\*\*|\*|\?/g,
      (m) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[m],
    );
  return new RegExp(`^${source}$`);
}

/** Which files SonarQube measures, read from its own settings file. */
export function measuredBy(properties) {
  const list = (key) =>
    (properties.match(new RegExp(`^${key.replaceAll('.', '\\.')}=(.*)$`, 'm'))?.[1] ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  const sources = list('sonar.sources');
  const skipped = [
    ...list('sonar.exclusions'),
    ...list('sonar.coverage.exclusions'),
    ...list('sonar.test.inclusions'),
  ].map(globToRegExp);
  return (file) =>
    /\.(go|[cm]?[jt]sx?)$/.test(file) &&
    !file.endsWith('.d.ts') &&
    sources.some((dir) => dir === '.' || file.startsWith(`${dir}/`)) &&
    !skipped.some((pattern) => pattern.test(file));
}

function main([command, ...reports]) {
  const root = realpathSync(git('rev-parse', '--show-toplevel').trim());
  if (existsSync(path.resolve(root, git('rev-parse', '--git-path', 'MERGE_HEAD').trim()))) {
    console.error('SKIPPED: coverage is not checked on a merge commit');
    return 0;
  }
  let base;
  try {
    base = git('merge-base', process.env.COVERAGE_BASE || 'origin/main', 'HEAD').trim();
  } catch {
    console.error('SKIPPED: no origin/main here, so coverage of the new lines was not checked');
    return 0;
  }
  const measured = measuredBy(readFileSync(path.join(root, 'sonar-project.properties'), 'utf8'));
  const diff = git(
    '-c',
    'core.quotePath=false',
    'diff',
    '--cached',
    '-U0',
    '--no-color',
    '--no-ext-diff',
    '--diff-filter=d',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    base,
  );
  const added = new Map(
    [...addedLines(diff)].filter(([file, lines]) => measured(file) && lines.size > 0),
  );
  if (command === 'files') {
    for (const file of added.keys()) console.log(file);
    return 0;
  }

  const report = new Map();
  for (const item of reports) {
    const [, dir = '.', name] = item.match(/^(?:([^=]*)=)?(.+)$/);
    const text = readFileSync(name, 'utf8');
    if (text.startsWith('mode:')) {
      const goMod = readFileSync(path.join(root, 'go.mod'), 'utf8');
      readGoProfile(text, goMod.match(/^module\s+(\S+)/m)[1], report);
    } else {
      readLcov(text, path.join(root, dir), root, report);
    }
  }
  // Go files built only for another system have no numbers on this machine.
  const elsewhere = [...added.keys()].filter((file) => file.endsWith('.go') && !report.has(file));
  for (const file of elsewhere) added.delete(file);

  const result = judge(added, report);
  console.log(
    `New code: ${result.percent.toFixed(1)}% covered (${result.lineCount} lines to cover, ${MIN_PERCENT}% needed)`,
  );
  if (result.failed || process.stdout.isTTY) {
    for (const gap of result.gaps) console.log(`  not covered: ${gap.file}:${ranges(gap.lines)}`);
  }
  if (!result.failed) return 0;
  console.log(
    'Test the behaviour these lines add, or delete lines nothing needs. Do not write tests only to raise the number.',
  );
  return 1;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(main(process.argv.slice(2)));
}
