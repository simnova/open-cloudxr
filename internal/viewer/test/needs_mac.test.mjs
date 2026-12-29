// Which pull requests may skip the macOS CI job (scripts/needs-mac.sh).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../scripts/needs-mac.sh", import.meta.url));

function needsMac(input) {
  const run = spawnSync("bash", [script], { input, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

test("changes that Linux covers skip the macOS job", () => {
  for (const files of [
    "examples/clinical-exam-demo/server.mjs\nexamples/clinical-exam-demo/test/a.test.mjs\n",
    "docs/clinic-runbook.md\nREADME.md\n",
    "internal/viewer/web/q72-viewer.mjs\ninternal/urlbridge/webxr_shim.js", // no final newline
    "tools/bake_scene.py\n",
  ]) {
    assert.equal(needsMac(files), "false", files);
  }
});

test("anything else runs the macOS job, wherever it is in the list", () => {
  for (const file of [
    "internal/encoder/dualvt_darwin.m",
    "internal/encoder/shaders/pbr_scene.metal",
    "internal/viewer/embed.go",
    "internal/urlbridge/bridge.go",
    "cmd/opencloudxr/main.go",
    "third_party/quic-go/README.md",
    "go.sum",
    "Makefile",
    ".github/workflows/ci.yml",
    "scripts/needs-mac.sh",
    "a-new-folder/file.txt",
  ]) {
    assert.equal(needsMac(`${file}\ndocs/a.md\n`), "true", file);
    assert.equal(needsMac(`docs/a.md\nexamples/b.mjs\n${file}`), "true", file);
  }
});

test("an empty list runs the macOS job", () => {
  assert.equal(needsMac(""), "true");
});
