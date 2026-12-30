// Offline checks for demo-setup.sh: the install command must match the
// lockfile actually committed, and its package manager must be covered by
// the script's dependency check. No network, Homebrew, or models needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const demoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (name) => readFileSync(path.join(demoDir, name), "utf8");
const script = read("demo-setup.sh");
const pkg = JSON.parse(read("package.json"));

// manager -> lockfile that `install`/`ci` needs committed alongside it
const LOCKFILE_FOR = {
  pnpm: "pnpm-lock.yaml",
  npm: "package-lock.json",
  yarn: "yarn.lock",
  bun: "bun.lockb",
};

function installCommand() {
  const line = script
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /^(pnpm|npm|yarn|bun)\s+(install|ci)\b/.test(l));
  assert.ok(line, "demo-setup.sh must install JS dependencies");
  return line;
}

function dependencyCheckedCommands() {
  const commands = new Set();
  const loop = script.match(/for pair in ([^;]+);/);
  if (loop) {
    for (const pair of loop[1].split(/\s+/).filter(Boolean)) {
      commands.add(pair.split(":")[0]);
    }
  }
  for (const match of script.matchAll(/command -v ([A-Za-z0-9_-]+)/g)) {
    commands.add(match[1]);
  }
  // `command -v node >/dev/null || install_missing node` style checks
  for (const match of script.matchAll(/install_missing\s+(?:--cask\s+)?([A-Za-z0-9_-]+)/g)) {
    commands.add(match[1]);
  }
  return commands;
}

test("demo-setup.sh is syntactically valid bash", () => {
  execFileSync("bash", ["-n", path.join(demoDir, "demo-setup.sh")]);
});

test("install command matches the committed lockfile", () => {
  const line = installCommand();
  const manager = line.match(/^(pnpm|npm|yarn|bun)\b/)[1];
  const lockfile = LOCKFILE_FOR[manager];
  assert.ok(
    existsSync(path.join(demoDir, lockfile)),
    `${line} needs ${lockfile}, which is not committed ` +
      `(committed lockfiles: ${Object.values(LOCKFILE_FOR).filter((f) => existsSync(path.join(demoDir, f)))} )`,
  );
  if (manager === "pnpm") {
    assert.match(line, /--frozen-lockfile/, "pnpm install must be --frozen-lockfile");
    assert.ok(
      !existsSync(path.join(demoDir, "package-lock.json")),
      "pnpm is the pinned manager; do not restore package-lock.json",
    );
    assert.match(
      pkg.packageManager ?? "",
      /^pnpm@/,
      "package.json packageManager must pin pnpm",
    );
  }
  if (manager === "npm" && /\bci\b/.test(line)) {
    assert.ok(
      existsSync(path.join(demoDir, "package-lock.json")),
      "npm ci requires a committed package-lock.json",
    );
  }
});

test("package manager used for install is in the dependency check", () => {
  const manager = installCommand().match(/^(pnpm|npm|yarn|bun)\b/)[1];
  const checked = dependencyCheckedCommands();
  assert.ok(
    checked.has(manager),
    `demo-setup.sh installs with ${manager} but never checks/installs it ` +
      `(checked: ${[...checked].sort().join(", ")})`,
  );
});

test("docs and vendor hint name the same package manager", () => {
  const manager = installCommand().match(/^(pnpm|npm|yarn|bun)\b/)[1];
  const readme = read("README.md");
  assert.ok(
    !readme.includes("Node.js 22+ (with npm)") || manager === "npm",
    "README prerequisites must not say Node.js 22+ (with npm) when install uses " + manager,
  );
  const vendor = read("vendor.mjs");
  assert.ok(
    !vendor.includes("Run `npm install` first") || manager === "npm",
    "vendor.mjs hint must name the install command demo-setup.sh uses",
  );
  assert.ok(
    vendor.includes(`${manager} install`),
    `vendor.mjs hint should name \`${manager} install\``,
  );
});
