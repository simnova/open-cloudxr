// Offline tests for demo-launch.mjs: no clinic, no adb, no headset, no
// sockets. All children/exec/fetch/WebSocket are fakes injected via deps.
// Run: node --test test/demo-launch.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  parseArgs, buildRunnerArgs, effectiveRaster, redactLogText,
  parseAdbForwardList, forwardDecision, buildForwardArgs, buildForwardRemoveArgs,
  buildReverseRemoveArgs, viewerTabs, uniqueViewerTab, main,
  RUNNER_BASE_ARGS, FORWARD_LOCAL, FORWARD_REMOTE, REVERSE_SPEC,
  KILL_GRACE_MS, isMainModule,
} from "../demo-launch.mjs";

// ---------------------------------------------------------------- fakes

class FakeChild extends EventEmitter {
  constructor(label) {
    super();
    this.label = label;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.kills = [];
    this._closed = false;
  }
  kill(sig) {
    this.kills.push(sig);
    this.emitClose(null, sig);
    return true;
  }
  emitClose(code = 0, signal = null) {
    if (this._closed) return;
    this._closed = true;
    this.emit("close", code, signal);
  }
}

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    FakeWebSocket.last = this;
    queueMicrotask(() => this._fire("open", {}));
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type) ?? [];
    this.listeners.set(type, arr.filter((f) => f !== fn));
  }
  _fire(type, ev) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
  send(data) {
    const msg = JSON.parse(data);
    queueMicrotask(() => {
      const result = msg.method === "Runtime.evaluate"
        ? { result: { value: msg.params?.expression?.includes("__iwerHost") ? FakeWebSocket.idle : false } }
        : {};
      this._fire("message", { data: JSON.stringify({ id: msg.id, result }) });
    });
  }
  close() { this._fire("close", {}); }
}
FakeWebSocket.idle = true;

// Builds injected deps with recording spawn/exec. behaviord:
function makeHarness(over = {}) {
  const calls = { spawn: [], exec: [], events: [] };
  const children = [];
  const clinicIsDefault = over.clinic == null;
  const clinic = over.clinic ?? new FakeChild("clinic");

  const spawnFn = (cmd, args, opts) => {
    calls.spawn.push({ cmd, args: [...args], opts });
    calls.events.push(`spawn:${args[0]}`);
    let child;
    if (args[0] === "start-clinic.mjs") {
      child = clinic;
      // A real child only produces output/closes once spawned, so defer the
      // fake clinic's ready/exit until spawn (the launcher now awaits adb
      // preflight execs before spawning it).
      if (clinicIsDefault) {
        if (over.clinicExitBeforeReady != null) {
          queueMicrotask(() => clinic.emitClose(over.clinicExitBeforeReady, null));
        } else {
          queueMicrotask(() => clinic.stdout.emit("data", Buffer.from("warm\nClinical services ready. Run npm run quest\n")));
        }
      }
    }
    else if (args[0] === "quest-viewer.mjs") {
      child = new FakeChild("viewer");
      if (!over.viewerStaysOpen) queueMicrotask(() => child.emitClose(over.viewerExit ?? 0, null));
    } else if (args[0] === "test/quest-voice-e2e.mjs") {
      child = new FakeChild("runner");
      queueMicrotask(() => child.emitClose(over.runnerExit ?? 0, null));
    } else throw new Error(`unexpected spawn ${args[0]}`);
    children.push(child);
    return child;
  };

  const execFn = async (file, args) => {
    calls.exec.push([file, [...args]]);
    calls.events.push(`exec:${args.join(" ")}`);
    const a = args.join(" ");
    if (a === "devices -l") return { stdout: over.devices ?? "List of devices attached\nSERIAL1\tdevice product:x model:Quest_3\n", stderr: "" };
    if (a.endsWith("shell getprop ro.product.model")) return { stdout: over.model ?? "Quest 3\n", stderr: "" };
    if (a.endsWith("reverse --list")) return { stdout: typeof over.reverseList === "function" ? over.reverseList() : over.reverseList ?? "", stderr: "" };
    if (a.endsWith("forward --list")) return { stdout: typeof over.forwardList === "function" ? over.forwardList() : over.forwardList ?? "", stderr: "" };
    return { stdout: "", stderr: "" };
  };

  let fetchCount = 0;
  const tabsNow = () => {
    fetchCount++;
    if (typeof over.tabs === "function") return over.tabs(fetchCount);
    return over.tabs ?? [];
  };
  const fetchFn = async () => ({ ok: true, status: 200, json: async () => tabsNow() });

  const outChunks = [];
  const errChunks = [];
  const signals = new EventEmitter();
  const deps = {
    env: over.env ?? {},
    execFn, spawn: spawnFn, fetchFn,
    WebSocketImpl: FakeWebSocket,
    stdout: { write: (s) => outChunks.push(String(s)) },
    stderr: { write: (s) => errChunks.push(String(s)) },
    signals,
    readyTimeoutMs: 2000, viewerTimeoutMs: 2000, pollMs: 1, killGraceMs: 20,
    ...(over.deps ?? {}),
  };
  const execArgs = () => calls.exec.map((c) => c[1].join(" "));
  const spawnedScripts = () => calls.spawn.map((c) => c.args[0]);
  return { deps, calls, clinic, children, signals, execArgs, spawnedScripts, out: () => outChunks.join(""), err: () => errChunks.join("") };
}

const VIEWER_TAB = {
  type: "page",
  url: "http://127.0.0.1:8080/?wt=https%3A%2F%2F192.0.2.1%3A4433%2Fq72b&mode=xr",
  webSocketDebuggerUrl: "ws://127.0.0.1:19222/devtools/page/ABC",
};

async function waitFor(fn, timeoutMs = 2000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ---------------------------------------------------------------- pure unit

test("parseArgs: record extraction, runner passthrough, conflicts", () => {
  assert.deepEqual(parseArgs([]), { record: false, runnerArgs: [], help: false });
  assert.deepEqual(parseArgs(["--record"]), { record: true, runnerArgs: [], help: false });
  assert.deepEqual(
    parseArgs(["--record", "--out", "dir1", "--idle", "5"]),
    { record: true, runnerArgs: ["--out", "dir1", "--idle", "5"], help: false },
  );
  // duplicate/late --record is consumed, never forwarded
  assert.deepEqual(parseArgs(["--out", "d", "--record"]).runnerArgs, ["--out", "d"]);
  assert.equal(parseArgs(["--help"]).help, true);
  assert.throws(() => parseArgs(["--out", "d"]), /require --record/);
  assert.throws(() => parseArgs(["--record", "--record-quest"]), /conflicts/);
  assert.deepEqual(parseArgs(["--record", "--", "--record"]).runnerArgs, ["--record"]);
});

test("buildRunnerArgs: fixed base args plus extras, no duplicate --record", () => {
  assert.deepEqual(buildRunnerArgs([]), RUNNER_BASE_ARGS);
  assert.deepEqual(
    buildRunnerArgs(["--out", "d", "--record"]),
    [...RUNNER_BASE_ARGS, "--out", "d"],
  );
  assert.deepEqual(RUNNER_BASE_ARGS, [
    "--scenario", "scenarios/bedside-rounds/scenario.json",
    "--record", "--max-response-ms", "2000", "--repeat", "3",
  ]);
});

test("effectiveRaster: rounds default 2176, explicit validated, same as host", () => {
  assert.equal(effectiveRaster({}), "2176");
  assert.equal(effectiveRaster({ CLINIC_RASTER: "2048" }), "2048");
  assert.equal(effectiveRaster({ CLINIC_RASTER: " 1792 " }), "1792");
  assert.throws(() => effectiveRaster({ CLINIC_RASTER: "1234" }), /CLINIC_RASTER/);
  assert.throws(() => effectiveRaster({ CLINIC_RASTER: "abc" }), /CLINIC_RASTER/);
});

test("KILL_GRACE_MS exceeds start-clinic's 5s graceful SIGKILL escalation", () => {
  // start-clinic.mjs close() SIGKILLs its own children after 5s; the
  // launcher must give it longer than that before SIGKILLing the clinic.
  assert.ok(KILL_GRACE_MS > 5000, `KILL_GRACE_MS=${KILL_GRACE_MS}`);
});

test("isMainModule follows symlinks to the real module file", () => {
  const real = fileURLToPath(new URL("../demo-launch.mjs", import.meta.url));
  const metaUrl = pathToFileURL(real).href;
  const dir = mkdtempSync(join(tmpdir(), "demo-launch-main-"));
  try {
    const link = join(dir, "demo-launch-link.mjs");
    symlinkSync(real, link);
    assert.equal(isMainModule(link, metaUrl), true);
    assert.equal(isMainModule(real, metaUrl), true);
    assert.equal(isMainModule(join(dir, "nope.mjs"), metaUrl), false);
    assert.equal(isMainModule(undefined, metaUrl), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redactLogText strips token params and userinfo", () => {
  const s = "GET http://127.0.0.1:8080/?token=SECRET&mode=xr and https://u:p@h/x?access_token=SECRET2";
  const r = redactLogText(s);
  assert.ok(!r.includes("SECRET"), r);
  assert.ok(!r.includes("u:p@"), r);
  assert.match(r, /token=\[redacted\]/);
});

test("adb forward list parsing + decision (reuse exact, refuse collisions)", () => {
  assert.deepEqual(parseAdbForwardList("S1 tcp:19222 localabstract:chrome_devtools_remote\n"), [
    { serial: "S1", local: FORWARD_LOCAL, remote: FORWARD_REMOTE },
  ]);
  assert.deepEqual(parseAdbForwardList("tcp:19222 localabstract:chrome_devtools_remote\n"), [
    { serial: null, local: FORWARD_LOCAL, remote: FORWARD_REMOTE },
  ]);
  assert.equal(forwardDecision([], "S1", FORWARD_LOCAL, FORWARD_REMOTE), "create");
  assert.equal(
    forwardDecision([{ serial: "S1", local: FORWARD_LOCAL, remote: FORWARD_REMOTE }], "S1", FORWARD_LOCAL, FORWARD_REMOTE),
    "skip",
  );
  assert.throws(
    () => forwardDecision([{ serial: "S1", local: FORWARD_LOCAL, remote: "tcp:9999" }], "S1", FORWARD_LOCAL, FORWARD_REMOTE),
    /refusing to steal/,
  );
  // Same local spec on a *different* serial is NOT independent (this
  // assertion previously encoded the bug and expected "create"): the local
  // side is a host port shared by all devices, so another serial holding it
  // refuses — same or different remote — naming the owning serial.
  assert.throws(
    () => forwardDecision([{ serial: "S2", local: FORWARD_LOCAL, remote: "tcp:9999" }], "S1", FORWARD_LOCAL, FORWARD_REMOTE),
    /on S2; refusing to steal it/,
  );
  assert.throws(
    () => forwardDecision([{ serial: "S2", local: FORWARD_LOCAL, remote: FORWARD_REMOTE }], "S1", FORWARD_LOCAL, FORWARD_REMOTE),
    /on S2; refusing to steal it/,
  );
  // Serial-less entries keep the previous attribution handling.
  assert.equal(
    forwardDecision([{ serial: null, local: FORWARD_LOCAL, remote: FORWARD_REMOTE }], "S1", FORWARD_LOCAL, FORWARD_REMOTE),
    "skip",
  );
  assert.throws(
    () => forwardDecision([{ serial: null, local: FORWARD_LOCAL, remote: "tcp:9999" }], "S1", FORWARD_LOCAL, FORWARD_REMOTE),
    /refusing to steal/,
  );
  assert.deepEqual(buildForwardArgs("S1"), ["-s", "S1", "forward", "--no-rebind", FORWARD_LOCAL, FORWARD_REMOTE]);
  assert.deepEqual(buildForwardRemoveArgs("S1"), ["-s", "S1", "forward", "--remove", FORWARD_LOCAL]);
  assert.deepEqual(buildReverseRemoveArgs("S1"), ["-s", "S1", "reverse", "--remove", REVERSE_SPEC]);
});

test("viewerTabs/uniqueViewerTab: exact origin+path, loopback debugger only", () => {
  assert.equal(viewerTabs([VIEWER_TAB]).length, 1);
  assert.equal(uniqueViewerTab([VIEWER_TAB]), VIEWER_TAB);
  assert.equal(uniqueViewerTab([]), null);
  assert.equal(uniqueViewerTab([VIEWER_TAB, VIEWER_TAB]), null);
  const bad = [
    { ...VIEWER_TAB, type: "other" },
    { ...VIEWER_TAB, url: "http://127.0.0.1:9999/" },
    { ...VIEWER_TAB, url: "http://127.0.0.1:8080/other" },
    { ...VIEWER_TAB, url: "https://example.com/?x=1" },
    { ...VIEWER_TAB, webSocketDebuggerUrl: "ws://192.0.2.1:19222/x" },
    { ...VIEWER_TAB, webSocketDebuggerUrl: "" },
    null, {},
  ];
  assert.equal(viewerTabs(bad).length, 0);
});

// ---------------------------------------------------------------- main flows

test("main --help: usage, exit 0, nothing spawned", async () => {
  const h = makeHarness({ deps: { spawn: () => { throw new Error("must not spawn"); } } });
  assert.equal(await main(["--help"], h.deps), 0);
  assert.match(h.out(), /demo-launch\.mjs/);
});

test("main parse error: exit 2, nothing spawned", async () => {
  const h = makeHarness({ deps: { spawn: () => { throw new Error("must not spawn"); } } });
  assert.equal(await main(["--out", "d"], h.deps), 2);
  assert.match(h.err(), /require --record/);
});

test("main invalid CLINIC_RASTER: exit 2 before spawn", async () => {
  const h = makeHarness({ env: { CLINIC_RASTER: "1234" } });
  assert.equal(await main([], h.deps), 2);
  assert.equal(h.calls.spawn.length, 0);
  assert.equal(h.calls.exec.length, 0, "raster validation precedes adb preflight");
});

test("preflight ordering: adb devices + Quest confirm before clinic spawn; reverse creation after clinic spawn", async () => {
  const h = makeHarness();
  const p = main([], h.deps);
  await waitFor(() => h.spawnedScripts().includes("quest-viewer.mjs"));
  h.signals.emit("SIGINT");
  assert.equal(await p, 130);
  const ev = h.calls.events;
  const devicesIdx = ev.indexOf("exec:devices -l");
  const modelIdx = ev.findIndex((e) => e.endsWith("shell getprop ro.product.model"));
  const clinicIdx = ev.indexOf("spawn:start-clinic.mjs");
  const revCreateIdx = ev.indexOf("exec:-s SERIAL1 reverse tcp:8080 tcp:8080");
  assert.ok(devicesIdx >= 0 && modelIdx > devicesIdx && clinicIdx > modelIdx,
    `preflight must precede clinic spawn: ${ev.join(";")}`);
  assert.ok(revCreateIdx > clinicIdx,
    `mapping creation must stay after clinic spawn/ready: ${ev.join(";")}`);
});

test("no ready Quest: fails before clinic spawn (devices probe only, no getprop/mappings/viewer)", async () => {
  const h = makeHarness({ devices: "List of devices attached\nSERIAL1\tunauthorized\n" });
  assert.equal(await main([], h.deps), 1);
  assert.equal(h.calls.spawn.length, 0, "clinic must not spawn without a Quest");
  assert.deepEqual(h.execArgs(), ["devices -l"]);
  assert.match(h.err(), /no ready Quest/);
});

test("non-Quest device: model check fails before clinic spawn (no viewer/mappings)", async () => {
  const h = makeHarness({ model: "Pixel 8\n" });
  assert.equal(await main([], h.deps), 1);
  assert.equal(h.calls.spawn.length, 0, "clinic must not spawn without a Quest");
  assert.match(h.err(), /is not a Quest headset/);
  assert.ok(!h.execArgs().some((a) => a.includes("reverse") || a.includes("forward")),
    `no mapping creation: ${h.execArgs().join(";")}`);
});

test("non-record: clinic+viewer, SIGINT stops clinic (130), removes own reverse only, no forward/runner", async () => {
  const h = makeHarness();
  const p = main([], h.deps);
  await waitFor(() => h.spawnedScripts().includes("quest-viewer.mjs"));
  assert.equal(h.calls.spawn[0].opts.detached, true, "terminal SIGINT must not reach supervised services directly");
  // viewer exits on its own; launcher stays foreground with the clinic
  await waitFor(() => h.execArgs().some((a) => a.includes("reverse tcp:8080 tcp:8080")));
  h.signals.emit("SIGINT");
  assert.equal(await p, 130);
  assert.ok(h.clinic.kills.includes("SIGTERM"), "clinic terminated by us");
  assert.deepEqual(h.spawnedScripts().sort(), ["quest-viewer.mjs", "start-clinic.mjs"]);
  const ex = h.execArgs();
  assert.ok(ex.some((a) => a === "-s SERIAL1 reverse tcp:8080 tcp:8080"), ex.join(";"));
  assert.ok(ex.some((a) => a === "-s SERIAL1 reverse --remove tcp:8080"), "own reverse removed");
  assert.ok(!ex.some((a) => a.includes("forward")), "no CDP forward without --record");
  // viewer got CLINIC_RASTER=2176 (rounds host default) and pinned serial
  const viewerCall = h.calls.spawn.find((c) => c.args[0] === "quest-viewer.mjs");
  assert.equal(viewerCall.opts.env.CLINIC_RASTER, "2176");
  assert.deepEqual(viewerCall.args.slice(1), ["--url", "http://127.0.0.1:2567/", "--serial", "SERIAL1"]);
  const clinicCall = h.calls.spawn.find((c) => c.args[0] === "start-clinic.mjs");
  assert.deepEqual(clinicCall.args, ["start-clinic.mjs", "--rounds"]);
  assert.equal(clinicCall.opts.env.CLINIC_RASTER, "2176");
  assert.equal(clinicCall.opts.env.CLINIC_FOVEATION, undefined, "only recording turns the warp off");
});

test("ANDROID_SERIAL selects among multiple ready devices", async () => {
  const h = makeHarness({
    env: { ANDROID_SERIAL: "SERIAL2", CLINIC_RASTER: "2048" },
    devices: "List of devices attached\nSERIAL1\tdevice\nSERIAL2\tdevice\n",
  });
  const p = main([], h.deps);
  await waitFor(() => h.spawnedScripts().includes("quest-viewer.mjs"));
  h.signals.emit("SIGTERM");
  assert.equal(await p, 143);
  const viewerCall = h.calls.spawn.find((c) => c.args[0] === "quest-viewer.mjs");
  assert.ok(viewerCall.args.includes("SERIAL2"));
  assert.equal(viewerCall.opts.env.CLINIC_RASTER, "2048");
  assert.ok(h.execArgs().some((a) => a.startsWith("-s SERIAL2 reverse")));
});

test("multiple devices without ANDROID_SERIAL: fail closed before clinic spawn, no viewer", async () => {
  const h = makeHarness({ devices: "List of devices attached\nS1\tdevice\nS2\tdevice\n" });
  assert.equal(await main([], h.deps), 1);
  assert.equal(h.calls.spawn.length, 0, "clinic must not spawn when no serial is selected");
  assert.match(h.err(), /multiple ready devices/);
  assert.ok(!h.execArgs().some((a) => a.includes("getprop")), "no serial selected, no Quest confirm");
  assert.ok(!h.execArgs().some((a) => a.includes("reverse")), "no mapping creation");
});

test("clinic exits before ready: propagates code, adb preflight only, no mappings/viewer", async () => {
  const h = makeHarness({ clinicExitBeforeReady: 3 });
  assert.equal(await main([], h.deps), 3);
  assert.deepEqual(h.spawnedScripts(), ["start-clinic.mjs"]);
  // Preflight (devices + Quest confirm) runs before the clinic spawn; the
  // clinic dying before ready means no mapping creation and no viewer.
  assert.deepEqual(h.execArgs(), [
    "devices -l",
    "-s SERIAL1 shell getprop ro.product.model",
  ]);
});

test("viewer failure: propagates code, clinic stopped, own reverse removed", async () => {
  const h = makeHarness({ viewerExit: 2 });
  assert.equal(await main([], h.deps), 2);
  assert.ok(h.clinic.kills.includes("SIGTERM"));
  assert.ok(h.execArgs().some((a) => a === "-s SERIAL1 reverse --remove tcp:8080"));
});

test("record: viewer -> unique idle -> runner (base+extras), exit 0, own mappings removed", async () => {
  const h = makeHarness({
    // first /json probe (pre-viewer reuse check): no tab yet; later: one tab
    tabs: (n) => (n === 1 ? [] : [VIEWER_TAB]),
  });
  const code = await main(["--record", "--out", "ev1"], h.deps);
  const recordedClinic = h.calls.spawn.find((c) => c.args[0] === "start-clinic.mjs");
  assert.equal(recordedClinic.opts.env.CLINIC_FOVEATION, "off", "the recorder needs an unwarped stream");
  assert.equal(code, 0);
  assert.deepEqual(h.spawnedScripts(), [
    "start-clinic.mjs", "quest-viewer.mjs", "test/quest-voice-e2e.mjs",
  ]);
  const runner = h.calls.spawn.find((c) => c.args[0] === "test/quest-voice-e2e.mjs");
  assert.deepEqual(runner.args.slice(1), [...RUNNER_BASE_ARGS, "--out", "ev1"]);
  const ex = h.execArgs();
  assert.ok(ex.some((a) => a === `-s SERIAL1 forward --no-rebind ${FORWARD_LOCAL} ${FORWARD_REMOTE}`), ex.join(";"));
  assert.ok(ex.some((a) => a === `-s SERIAL1 forward --remove ${FORWARD_LOCAL}`));
  assert.ok(ex.some((a) => a === "-s SERIAL1 reverse --remove tcp:8080"));
  assert.ok(h.clinic.kills.includes("SIGTERM"), "clinic stopped after runner");
});

test("record: pre-existing unique viewer tab is reused (no duplicate viewer spawn)", async () => {
  const h = makeHarness({ tabs: () => [VIEWER_TAB] });
  assert.equal(await main(["--record"], h.deps), 0);
  assert.deepEqual(h.spawnedScripts(), ["start-clinic.mjs", "test/quest-voice-e2e.mjs"]);
});

test("record: exact pre-existing forward+reverse are reused and NOT removed", async () => {
  const h = makeHarness({
    tabs: () => [VIEWER_TAB],
    reverseList: "UsbFfs tcp:8080 tcp:8080\n",
    forwardList: `SERIAL1 ${FORWARD_LOCAL} ${FORWARD_REMOTE}\n`,
  });
  assert.equal(await main(["--record"], h.deps), 0);
  const ex = h.execArgs();
  assert.ok(!ex.some((a) => a.includes("forward --no-rebind")), "no forward create");
  assert.ok(!ex.some((a) => a.includes("reverse tcp:8080 tcp:8080")), "no reverse create");
  assert.ok(!ex.some((a) => a.includes("--remove")), "pre-existing mappings preserved");
});

test("record: forward collision fails closed before viewer/runner, nothing removed", async () => {
  const h = makeHarness({
    tabs: () => [VIEWER_TAB],
    forwardList: "SERIAL1 tcp:19222 tcp:9999\n",
  });
  assert.equal(await main(["--record"], h.deps), 1);
  assert.deepEqual(h.spawnedScripts(), ["start-clinic.mjs"]);
  assert.match(h.err(), /refusing to steal/);
  assert.ok(!h.execArgs().some((a) => a.includes("forward --remove")));
  assert.ok(h.clinic.kills.includes("SIGTERM"));
});

test("record: forward held by another serial (same or different remote) fails closed, never creates/removes it", async () => {
  for (const remote of [FORWARD_REMOTE, "tcp:9999"]) {
    const h = makeHarness({
      tabs: () => [VIEWER_TAB],
      forwardList: `OTHER1 ${FORWARD_LOCAL} ${remote}\n`,
    });
    assert.equal(await main(["--record"], h.deps), 1, remote);
    assert.deepEqual(h.spawnedScripts(), ["start-clinic.mjs"]);
    assert.match(h.err(), /refusing to steal/, remote);
    assert.match(h.err(), /on OTHER1; refusing to steal it/, remote);
    const ex = h.execArgs();
    assert.ok(!ex.some((a) => a.includes("forward --no-rebind")), `no forward create: ${ex.join(";")}`);
    assert.ok(!ex.some((a) => a.includes("forward --remove")), `no forward remove: ${ex.join(";")}`);
    assert.ok(h.clinic.kills.includes("SIGTERM"));
  }
});

test("record: reverse collision fails closed (viewer check preserved)", async () => {
  const h = makeHarness({ reverseList: "UsbFfs tcp:8080 tcp:1234\n" });
  assert.equal(await main(["--record"], h.deps), 1);
  assert.deepEqual(h.spawnedScripts(), ["start-clinic.mjs"]);
  assert.match(h.err(), /refusing to steal/);
});

test("record: runner failure propagates code and cleans owned mappings", async () => {
  const h = makeHarness({ tabs: (n) => (n === 1 ? [] : [VIEWER_TAB]), runnerExit: 4 });
  assert.equal(await main(["--record"], h.deps), 4);
  const ex = h.execArgs();
  assert.ok(ex.some((a) => a === `-s SERIAL1 forward --remove ${FORWARD_LOCAL}`));
  assert.ok(ex.some((a) => a === "-s SERIAL1 reverse --remove tcp:8080"));
});

test("record: duplicate viewer tabs never reach the runner (times out, tabs untouched)", async () => {
  const h = makeHarness({ tabs: () => [VIEWER_TAB, VIEWER_TAB] });
  // shrink the wait via deps override already 2000ms in harness
  assert.equal(await main(["--record"], h.deps), 1);
  assert.ok(!h.spawnedScripts().includes("test/quest-voice-e2e.mjs"));
  assert.match(h.err(), /no unique idle Quest viewer tab/);
  assert.match(h.err(), /never closes tabs/);
});

test("record: busy (non-idle) viewer never reaches the runner", async () => {
  const prev = FakeWebSocket.idle;
  FakeWebSocket.idle = false;
  try {
    const h = makeHarness({ tabs: () => [VIEWER_TAB] });
    assert.equal(await main(["--record"], h.deps), 1);
    assert.ok(!h.spawnedScripts().includes("test/quest-voice-e2e.mjs"));
  } finally { FakeWebSocket.idle = prev; }
});

test("record: SIGINT during idle wait exits 130 without runner", async () => {
  const h = makeHarness({ tabs: () => [] });
  const p = main(["--record"], h.deps);
  await waitFor(() => h.spawnedScripts().includes("quest-viewer.mjs"));
  h.signals.emit("SIGINT");
  assert.equal(await p, 130);
  assert.ok(!h.spawnedScripts().includes("test/quest-voice-e2e.mjs"));
  assert.ok(h.execArgs().some((a) => a.includes("forward --remove")), "own forward cleaned on signal");
});

test("non-record: SIGINT during viewer run terminates viewer and clinic (no leaked child)", async () => {
  const h = makeHarness({ viewerStaysOpen: true });
  const p = main([], h.deps);
  await waitFor(() => h.spawnedScripts().includes("quest-viewer.mjs"));
  h.signals.emit("SIGINT");
  assert.equal(await p, 130);
  const viewer = h.children.find((c) => c.label === "viewer");
  assert.ok(viewer.kills.includes("SIGTERM"), "viewer terminated on interrupt");
  assert.ok(h.clinic.kills.includes("SIGTERM"), "clinic terminated on interrupt");
});

test("record: adb mappings changed after creation are NOT removed", async () => {
  let revLists = 0;
  let fwdLists = 0;
  const h = makeHarness({
    tabs: () => [VIEWER_TAB],
    // first --list (creation decision): free -> created by us;
    // later --list (cleanup): spec now points elsewhere -> hands off
    reverseList: () => (++revLists === 1 ? "" : "UsbFfs tcp:8080 tcp:9999\n"),
    forwardList: () => (++fwdLists === 1 ? "" : `SERIAL1 ${FORWARD_LOCAL} tcp:9999\n`),
  });
  assert.equal(await main(["--record"], h.deps), 0);
  const ex = h.execArgs();
  assert.ok(!ex.some((a) => a.includes("--remove")), `changed mappings preserved: ${ex.join(";")}`);
});

test("record: forward that changed owner (different serial, same remote) at cleanup is left in place", async () => {
  let fwdLists = 0;
  const h = makeHarness({
    tabs: () => [VIEWER_TAB],
    // first --list (creation decision): free -> created by us;
    // later --list (cleanup): same remote, but now owned by another serial
    forwardList: () => (++fwdLists === 1 ? "" : `OTHER1 ${FORWARD_LOCAL} ${FORWARD_REMOTE}\n`),
  });
  assert.equal(await main(["--record"], h.deps), 0);
  const ex = h.execArgs();
  assert.ok(ex.some((a) => a === `-s SERIAL1 forward --no-rebind ${FORWARD_LOCAL} ${FORWARD_REMOTE}`), ex.join(";"));
  assert.ok(!ex.some((a) => a.includes("forward --remove")), `changed-owner forward preserved: ${ex.join(";")}`);
});
