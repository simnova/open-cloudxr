// Which Go packages the pre-commit hook tests (scripts/affected-go-packages.sh).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const skip = spawnSync("go", ["version"]).status === 0 ? false : "Go is not installed";

function affected(...files) {
  const run = spawnSync("bash", ["scripts/affected-go-packages.sh"], {
    cwd: root,
    input: files.join("\n"),
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.split("\n").filter(Boolean).map((p) => p.replace(/^.*?open-cloudxr\//, ""));
}

test("a change reaches the packages that depend on it", { skip }, () => {
  const got = affected("internal/controller/feedback.go");
  for (const pkg of ["internal/controller", "internal/transport", "cmd/opencloudxr"]) {
    assert.ok(got.includes(pkg), `${pkg} missing from ${got}`);
  }
  assert.deepEqual(affected("cmd/opencloudxr/main.go"), ["cmd/opencloudxr"]);
});

test("embedded browser files and shaders count as Go changes", { skip }, () => {
  assert.ok(affected("internal/viewer/web/q72-viewer.mjs").includes("internal/transport"));
  assert.ok(affected("internal/urlbridge/webxr_shim.js").includes("internal/urlbridge"));
  assert.ok(affected("internal/encoder/shaders/pbr_scene.metal").includes("internal/encoder"));
});

test("module, vendored, test-data and removed-package changes test everything", { skip }, () => {
  for (const file of [
    "go.sum",
    "third_party/quic-go/conn.go",
    "internal/controller/testdata/replay-120s.json",
    "internal/removed/gone.go",
  ]) {
    assert.deepEqual(affected("docs/a.md", file), ["./..."], file);
  }
});

test("files outside the Go code test nothing", { skip }, () => {
  assert.deepEqual(affected("README.md", "examples/clinical-exam-demo/vad.mjs"), []);
  assert.deepEqual(affected(), []);
});
