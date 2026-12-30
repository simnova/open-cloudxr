#!/usr/bin/env node
// demo-launch.mjs — single foreground launcher: adb Quest preflight ->
// clinic (--rounds) -> Quest viewer -> (with --record) unique-idle check ->
// quest-voice-e2e runner. The preflight runs before the clinic so an
// expensive startup never happens with no headset connected.
//
//   node demo-launch.mjs [--record] [runner options]
//
// Ownership rules: only children spawned here are ever signalled (no pkill /
// process-group kills). Only adb reverse/forward mappings created here are
// removed; pre-existing exact mappings are reused and left in place. User
// tabs are never closed or navigated by this launcher (the runner itself
// restores its own tab). Logs are teed through with token params redacted.
import { spawn, execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  parseAdbDevices, selectSerial, confirmQuestDevice,
  parseAdbReverseList, reverseDecision, buildReverseArgs, resolveClinicRaster,
} from "./quest-viewer.mjs";

export const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
export const READY_LINE = "Clinical services ready";
export const LAUNCH_READY_TIMEOUT_MS = 5 * 60 * 1000;
export const VIEWER_WAIT_TIMEOUT_MS = 120 * 1000;
export const VIEWER_POLL_MS = 1000;
// Longer than start-clinic.mjs close()'s own 5s SIGTERM->SIGKILL escalation
// for its children, so this launcher never SIGKILLs the clinic (cutting off
// its graceful cleanup) at the exact moment the clinic is escalating.
export const KILL_GRACE_MS = 10000;
export const CLINIC_URL = "http://127.0.0.1:2567/";
export const VIEWER_HTTP_PORT = 8080;
export const REVERSE_SPEC = `tcp:${VIEWER_HTTP_PORT}`;
export const FORWARD_LOCAL = "tcp:19222";
export const FORWARD_REMOTE = "localabstract:chrome_devtools_remote";
export const CDP_BASE = "http://127.0.0.1:19222";
export const CDP_JSON_URL = `${CDP_BASE}/json`;
export const VIEWER_ORIGIN = "http://127.0.0.1:8080";
// Same idle predicate the runner enforces before driving the tab.
export const IDLE_EXPRESSION =
  '!window.__iwerHost && document.querySelector("#start")?.disabled === false && !!document.getElementById("metrics")';
export const RUNNER_BASE_ARGS = [
  "--scenario", "scenarios/bedside-rounds/scenario.json",
  "--record", "--max-response-ms", "2000", "--repeat", "3",
];
const ADB = "adb";
// start-clinic.mjs --rounds preset (`env.CLINIC_RASTER ||= "2176"`): the
// viewer/runner must see the same raster the host was started with.
export const ROUNDS_DEFAULT_RASTER = "2176";

// --------------------------------------------------------------------- args

export function parseArgs(argv) {
  const opts = { record: false, runnerArgs: [], help: false };
  let passthrough = false;
  for (const arg of [...argv]) {
    if (passthrough) { opts.runnerArgs.push(arg); continue; }
    if (arg === "--") { passthrough = true; continue; }
    if (arg === "--help" || arg === "-h") { opts.help = true; continue; }
    if (arg === "--record" || arg.startsWith("--record=")) { opts.record = true; continue; }
    if (arg === "--record-quest") {
      throw new Error("--record-quest conflicts with the launcher --record mode (runner gets --record); drop it");
    }
    opts.runnerArgs.push(arg);
  }
  if (!opts.help && !opts.record && opts.runnerArgs.length > 0) {
    throw new Error("runner options require --record (e.g. node demo-launch.mjs --record --out <dir>)");
  }
  return opts;
}

export function usage() {
  return [
    "demo-launch.mjs — single foreground clinic + Quest viewer launcher",
    "",
    "  node demo-launch.mjs [--record] [runner options]",
    "",
    "  --record          after the viewer is unique+idle, run test/quest-voice-e2e.mjs",
    "                    --scenario scenarios/bedside-rounds/scenario.json --record",
    "                    --max-response-ms 2000 --repeat 3 plus runner options",
    "  --help            show this help",
    "",
    "Without --record: starts start-clinic.mjs --rounds, opens the Quest viewer,",
    "and stays in the foreground until the clinic stops or Ctrl-C.",
  ].join("\n");
}

// Runner already receives --record from RUNNER_BASE_ARGS (its parser rejects
// a second one), so user-supplied --record tokens are consumed by parseArgs
// and never forwarded; buildRunnerArgs strips defensively for direct callers.
export function buildRunnerArgs(extraArgs = []) {
  return [...RUNNER_BASE_ARGS, ...extraArgs.filter((a) => a !== "--record" && !String(a).startsWith("--record="))];
}

export function effectiveRaster(env = process.env) {
  const raw = String(env?.CLINIC_RASTER ?? "").trim();
  if (!raw) return ROUNDS_DEFAULT_RASTER;
  return String(resolveClinicRaster({ explicit: raw, env: {} }));
}

// ---------------------------------------------------------------------- adb

export function parseAdbForwardList(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("*")) continue;
    const parts = t.split(/\s+/);
    if (parts.length >= 3) out.push({ serial: parts[0], local: parts[1], remote: parts[2] });
    else if (parts.length === 2) out.push({ serial: null, local: parts[0], remote: parts[1] });
  }
  return out;
}

// "skip" when the exact mapping already exists on this serial (reuse, never
// removed by us), "create" when the local spec is free, hard error on any
// other mapping occupying the local spec (never steal ports). The local
// side of an adb forward is a port on this host, shared by every device, so
// a mapping owned by another serial occupies the spec just as much as one
// owned by this serial; only an exact serial+remote match (or a serial-less
// entry, which cannot be attributed to another device) may be reused.
export function forwardDecision(list, serial, local, remote) {
  const occupants = (Array.isArray(list) ? list : []).filter((e) => e.local === local);
  const exact = occupants.some(
    (e) => (e.serial === serial || e.serial == null) && e.remote === remote,
  );
  const foreign = occupants.filter((e) => e.serial != null && e.serial !== serial);
  if (exact && foreign.length === 0) return "skip";
  if (occupants.length > 0) {
    const owners = [...new Set(occupants.map((e) => e.serial ?? serial))].join(", ");
    throw new Error(
      `adb forward ${local} is occupied by ${occupants.map((e) => e.remote).join(", ")} on ${owners}; refusing to steal it`,
    );
  }
  return "create";
}

export function buildForwardArgs(serial, local = FORWARD_LOCAL, remote = FORWARD_REMOTE) {
  // --no-rebind: if another device claims the local port between the list
  // and this call, adb refuses instead of replacing that mapping.
  return ["-s", serial, "forward", "--no-rebind", local, remote];
}
export function buildForwardRemoveArgs(serial, local = FORWARD_LOCAL) {
  return ["-s", serial, "forward", "--remove", local];
}
export function buildReverseRemoveArgs(serial, spec = REVERSE_SPEC) {
  return ["-s", serial, "reverse", "--remove", spec];
}

// -------------------------------------------------------------------- misc

export function redactLogText(text) {
  return String(text ?? "")
    .replace(/([?&](?:token|access_token)=)[^&\s"']*/gi, "$1[redacted]")
    .replace(/(:\/\/)[^/\s"'@]+@/g, "$1[redacted]@");
}

function isLoopbackDebuggerUrl(raw) {
  try {
    const u = new URL(String(raw));
    return u.protocol === "ws:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  } catch { return false; }
}

// Viewer tabs exactly as the runner sees them: page type, origin
// http://127.0.0.1:8080, path "/", loopback debugger URL. Pure.
export function viewerTabs(tabs) {
  return (Array.isArray(tabs) ? tabs : []).filter((t) => {
    if (!t || t.type !== "page" || typeof t.url !== "string") return false;
    if (!isLoopbackDebuggerUrl(t.webSocketDebuggerUrl)) return false;
    try {
      const u = new URL(t.url);
      return u.origin === VIEWER_ORIGIN && u.pathname === "/";
    } catch { return false; }
  });
}

export function uniqueViewerTab(tabs) {
  const m = viewerTabs(tabs);
  return m.length === 1 ? m[0] : null;
}

function fail(exitCode, message) {
  const e = new Error(message);
  e.exitCode = exitCode;
  return e;
}
export function signalExitCode(sig) {
  return sig === "SIGINT" ? 130 : sig === "SIGTERM" ? 143 : sig === "SIGHUP" ? 129 : 1;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function sleepUnref(ms) {
  return new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
}

export function defaultExecFn(file, args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); return; }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

// ------------------------------------------------------------------ CDP idle

async function fetchTabs(fetchFn) {
  const resp = await fetchFn(CDP_JSON_URL, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(3000),
  });
  if (!resp?.ok) throw new Error(`GET ${CDP_JSON_URL} -> HTTP ${resp?.status ?? "?"}`);
  return resp.json();
}

export async function hasUniqueViewerTab(fetchFn) {
  try { return viewerTabs(await fetchTabs(fetchFn)).length === 1; } catch { return false; }
}

// Minimal CDP Runtime.evaluate over the Node 22 built-in WebSocket.
export async function evalViewerIdle(tab, WebSocketImpl) {
  const WS = WebSocketImpl ?? globalThis.WebSocket;
  if (typeof WS !== "function") throw new Error("no WebSocket implementation (Node >= 22 required)");
  const ws = new WS(tab.webSocketDebuggerUrl);
  const pending = new Map();
  let seq = 0;
  const onMessage = (ev) => {
    let m; try { m = JSON.parse(String(ev?.data ?? "")); } catch { return; }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error) p.reject(new Error(`CDP ${p.method}: ${m.error.message ?? "error"}`));
    else p.resolve(m.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }, 5000);
    pending.set(id, { resolve, reject, method, timer });
    try { ws.send(JSON.stringify({ id, method, params })); }
    catch (e) { pending.delete(id); clearTimeout(timer); reject(e); }
  });
  try {
    ws.addEventListener("message", onMessage);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP connect timed out")), 5000);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP connect failed")); }, { once: true });
    });
    await send("Runtime.enable");
    const result = await send("Runtime.evaluate", { expression: IDLE_EXPRESSION, returnByValue: true });
    return result?.result?.value === true;
  } finally {
    try { ws.removeEventListener?.("message", onMessage); } catch {}
    try { ws.close(); } catch {}
  }
}

async function waitUniqueIdleViewer(fetchFn, WebSocketImpl, state, { timeoutMs, pollMs, sleepFn }) {
  const deadline = Date.now() + timeoutMs;
  let lastCount = -1;
  let lastIdle = false;
  for (;;) {
    if (state.signal) throw fail(signalExitCode(state.signal), `interrupted by ${state.signal}`);
    if (state.stopping) throw fail(1, "launcher stopping");
    try {
      const matches = viewerTabs(await fetchTabs(fetchFn));
      lastCount = matches.length;
      if (matches.length === 1) {
        try { lastIdle = await evalViewerIdle(matches[0], WebSocketImpl); }
        catch { lastIdle = false; }
        if (lastIdle) return matches[0];
      }
    } catch (err) {
      if (state.signal) throw fail(signalExitCode(state.signal), `interrupted by ${state.signal}`);
      lastCount = -1; lastIdle = false;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `no unique idle Quest viewer tab within ${Math.round(timeoutMs / 1000)}s ` +
        `(viewer tabs: ${lastCount < 0 ? "CDP unreachable" : lastCount}, idle: ${lastIdle}); ` +
        "close extra viewer tabs manually if duplicated — the launcher never closes tabs",
      );
    }
    await sleepFn(pollMs);
  }
}

// ---------------------------------------------------------------------- main

export async function main(argv = process.argv.slice(2), deps = {}) {
  let opts;
  let raster;
  const env = deps.env ?? process.env;
  const out = deps.stdout ?? process.stdout;
  const errOut = deps.stderr ?? process.stderr;
  try {
    opts = parseArgs(argv);
    raster = effectiveRaster(env);
  } catch (err) {
    errOut.write(`error: ${redactLogText(err?.message ?? err)}\n${usage()}\n`);
    return 2;
  }
  if (opts.help) { out.write(`${usage()}\n`); return 0; }

  const execFn = deps.execFn ?? ((f, a) => defaultExecFn(f, a, { timeoutMs: deps.execTimeoutMs ?? 15000 }));
  const spawnFn = deps.spawn ?? spawn;
  const fetchFn = deps.fetchFn ?? fetch;
  const WebSocketImpl = deps.WebSocketImpl ?? globalThis.WebSocket;
  const childEnv = { ...env, CLINIC_RASTER: raster };
  // The recorder keeps the encoder's pictures, so they must not be warped.
  if (opts.record && !String(env.CLINIC_FOVEATION ?? "").trim()) childEnv.CLINIC_FOVEATION = "off";
  const demoDir = deps.demoDir ?? DEMO_DIR;
  const signals = deps.signals ?? process;
  const readyTimeoutMs = deps.readyTimeoutMs ?? LAUNCH_READY_TIMEOUT_MS;
  const viewerTimeoutMs = deps.viewerTimeoutMs ?? VIEWER_WAIT_TIMEOUT_MS;
  const pollMs = deps.pollMs ?? VIEWER_POLL_MS;
  const killGraceMs = deps.killGraceMs ?? KILL_GRACE_MS;
  const sleepFn = deps.sleep ?? sleep;

  const state = {
    children: new Map(), // child -> record
    signal: null,
    stopping: false,
    terminatePromise: null,
    ownedReverse: null, // {serial, spec} only when we created it
    ownedForward: null, // {serial, local} only when we created it
  };

  function trackChild(child) {
    const rec = { child, closed: false, code: null, signal: null, error: null, closePromise: null };
    rec.closePromise = new Promise((resolve) => {
      child.once("close", (code, sig) => {
        rec.closed = true; rec.code = code ?? null; rec.signal = sig ?? null;
        state.children.delete(child);
        resolve(rec);
      });
    });
    child.on("error", (e) => { rec.error ??= e; });
    state.children.set(child, rec);
    // Interrupt raced this spawn (the signal handler snapshot the live
    // children before this one existed): terminate it now rather than
    // leaking a child nobody will ever signal again.
    if (state.signal || state.stopping) { try { child.kill("SIGTERM"); } catch {} }
    return rec;
  }

  function terminateChildren() {
    if (state.terminatePromise) return state.terminatePromise;
    state.terminatePromise = (async () => {
      // Re-scan until no unhandled live child remains: an interrupt can
      // race a spawn, and a child added after the first snapshot must
      // still be terminated instead of leaked. Each child gets exactly
      // one SIGTERM->grace->SIGKILL cycle (tracked in `seen`), so an
      // unkillable child cannot loop this forever.
      const seen = new Set();
      for (;;) {
        const live = [...state.children.values()].filter((r) => !r.closed && !seen.has(r));
        if (!live.length) break;
        for (const r of live) seen.add(r);
        for (const r of [...live].reverse()) { try { r.child.kill("SIGTERM"); } catch {} }
        await Promise.race([
          Promise.allSettled(live.map((r) => r.closePromise)),
          sleepUnref(killGraceMs),
        ]);
        const still = live.filter((r) => !r.closed);
        for (const r of still) { try { r.child.kill("SIGKILL"); } catch {} }
        if (still.length) {
          await Promise.race([
            Promise.allSettled(still.map((r) => r.closePromise)),
            sleepUnref(2000),
          ]);
        }
      }
    })();
    return state.terminatePromise;
  }

  const signalNames = ["SIGINT", "SIGTERM", "SIGHUP"];
  const handleSignal = (sig) => {
    if (!state.signal) {
      state.signal = sig;
      state.stopping = true;
      void terminateChildren();
    } else {
      // Second signal: escalate immediately.
      for (const r of state.children.values()) {
        if (!r.closed) { try { r.child.kill("SIGKILL"); } catch {} }
      }
    }
  };
  // Real process signal handlers receive no argument (and a mocked
  // emitter may emit with none either), so the signal name cannot come
  // from the handler's parameter alone: bind one handler per signal and
  // only trust an argument that actually names a known signal.
  const signalHandlers = new Map(
    signalNames.map((s) => [s, (sig) => handleSignal(signalNames.includes(sig) ? sig : s)]),
  );
  for (const s of signalNames) signals.on?.(s, signalHandlers.get(s));

  const throwIfStopping = () => {
    if (state.signal) throw fail(signalExitCode(state.signal), `interrupted by ${state.signal}`);
    if (state.stopping) throw fail(1, "launcher stopping");
  };

  function waitReady(rec, label) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let pending = "";
      const done = (fn, v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(v);
      };
      const timer = setTimeout(
        () => done(reject, fail(1, `${label} produced no "${READY_LINE}" line within ${Math.round(readyTimeoutMs / 1000)}s`)),
        readyTimeoutMs,
      );
      const scan = (text) => {
        pending += text;
        let nl;
        while ((nl = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          if (line.includes(READY_LINE)) { done(resolve); return; }
        }
        if (pending.length > 8192) pending = "";
      };
      for (const stream of [rec.child.stdout, rec.child.stderr]) {
        stream?.on?.("data", (chunk) => scan(chunk.toString("utf8")));
      }
      rec.closePromise.then(() => {
        if (state.signal) done(reject, fail(signalExitCode(state.signal), `interrupted by ${state.signal}`));
        else if (rec.error) done(reject, fail(1, `${label} failed to start: ${rec.error.message}`));
        else done(reject, fail(
          Number.isInteger(rec.code) && rec.code !== 0 ? rec.code : 1,
          `${label} exited (${rec.code ?? rec.signal}) before "${READY_LINE}"`,
        ));
      });
    });
  }

  function runChild(label, script, args) {
    const child = spawnFn(process.execPath, [script, ...args], {
      cwd: demoDir, env: childEnv, stdio: "inherit",
    });
    const rec = trackChild(child);
    return rec.closePromise.then(() => {
      if (state.signal) throw fail(signalExitCode(state.signal), `interrupted by ${state.signal}`);
      if (rec.error) throw fail(1, `${label} failed: ${rec.error.message}`);
      if (rec.code !== 0) {
        throw fail(
          Number.isInteger(rec.code) && rec.code > 0 ? rec.code : 1,
          `${label} exited (${rec.code ?? rec.signal})`,
        );
      }
      return rec;
    });
  }

  async function removeOwnedMappings() {
    const tasks = [];
    if (state.ownedForward) {
      const { serial, local, remote } = state.ownedForward;
      state.ownedForward = null;
      tasks.push((async () => {
        // Remove only the mapping we created: if the local spec now
        // points somewhere else, or now belongs to a different serial
        // (even with the same remote), it changed hands and is no longer
        // ours to remove. A mapping that is simply gone is fine to remove
        // again (a no-op if adb already dropped it), but a different
        // serial/remote — or a list we cannot obtain — means hands off.
        let changed = false;
        try {
          const list = await execFn(ADB, ["-s", serial, "forward", "--list"]);
          changed = parseAdbForwardList(list.stdout).some(
            (e) => e.local === local && ((e.serial != null && e.serial !== serial) || e.remote !== remote),
          );
        } catch { changed = true; }
        if (!changed) await execFn(ADB, buildForwardRemoveArgs(serial, local)).catch(() => {});
      })());
    }
    if (state.ownedReverse) {
      const { serial, spec } = state.ownedReverse;
      state.ownedReverse = null;
      tasks.push((async () => {
        let changed = false;
        try {
          const list = await execFn(ADB, ["-s", serial, "reverse", "--list"]);
          changed = parseAdbReverseList(list.stdout, serial).some(
            (e) => e.serial === serial && e.hostSpec === spec && e.targetSpec !== spec,
          );
        } catch { changed = true; }
        if (!changed) await execFn(ADB, buildReverseRemoveArgs(serial, spec)).catch(() => {});
      })());
    }
    await Promise.allSettled(tasks);
  }

  let exitCode = 0;
  let clinicRec = null;
  let serial = null;
  try {
    // Preflight BEFORE starting the clinic: pick the adb serial and confirm
    // it is a Quest, so an expensive clinic startup (model loads, warmup)
    // never happens with no headset connected. Actual adb mapping creation
    // (reverse/forward below) deliberately stays after the clinic is ready.
    // Device selection: $ANDROID_SERIAL wins, else exactly one ready device.
    const devOut = await execFn(ADB, ["devices", "-l"]);
    throwIfStopping();
    serial = selectSerial(
      parseAdbDevices(devOut.stdout),
      String(env.ANDROID_SERIAL ?? "").trim() || undefined,
    );
    await confirmQuestDevice(execFn, ADB, serial);
    throwIfStopping();

    out.write(`[demo-launch] starting clinic (--rounds, CLINIC_RASTER=${raster})${opts.record ? " + record" : ""}\n`);
    // Keep the supervisor referenced and its pipes open, but give it a
    // separate process group. Otherwise Ctrl-C hits llama-server directly
    // and again via the supervisor, aborting Metal cleanup on the second signal.
    const clinic = spawnFn(process.execPath, ["start-clinic.mjs", "--rounds"], {
      detached: true,
      cwd: demoDir, env: childEnv, stdio: ["ignore", "pipe", "pipe"],
    });
    clinicRec = trackChild(clinic);
    // Preserve clinic logs on our own stdout/stderr, token-redacted.
    clinic.stdout?.on?.("data", (c) => out.write(redactLogText(c.toString("utf8"))));
    clinic.stderr?.on?.("data", (c) => errOut.write(redactLogText(c.toString("utf8"))));
    await waitReady(clinicRec, "start-clinic");
    throwIfStopping();
    if (clinicRec.closed) throw fail(1, "clinic stopped right after becoming ready");

    // Reverse tcp:8080 — create only when free, reuse exact, never steal.
    // Done here (before quest-viewer) so ownership is unambiguous; the
    // viewer then sees its own "skip" decision for the spec.
    const revList = await execFn(ADB, ["-s", serial, "reverse", "--list"]);
    const revDecision = reverseDecision(parseAdbReverseList(revList.stdout, serial), serial, REVERSE_SPEC);
    if (revDecision === "create") {
      await execFn(ADB, buildReverseArgs(serial, REVERSE_SPEC));
      state.ownedReverse = { serial, spec: REVERSE_SPEC };
    }
    throwIfStopping();

    if (opts.record) {
      // Remote-debug forward for CDP tab checks + the runner. Record only.
      const fwdList = await execFn(ADB, ["-s", serial, "forward", "--list"]);
      const fwdDecision = forwardDecision(parseAdbForwardList(fwdList.stdout), serial, FORWARD_LOCAL, FORWARD_REMOTE);
      if (fwdDecision === "create") {
        await execFn(ADB, buildForwardArgs(serial));
        state.ownedForward = { serial, local: FORWARD_LOCAL, remote: FORWARD_REMOTE };
      }
      throwIfStopping();
    }

    // Never open a second viewer tab when a unique one is already there
    // (record mode only; the check is best-effort before the viewer run).
    const reuseViewer = opts.record ? await hasUniqueViewerTab(fetchFn) : false;
    throwIfStopping();
    if (!reuseViewer) {
      await runChild("quest-viewer", "quest-viewer.mjs", ["--url", CLINIC_URL, "--serial", serial]);
    }
    throwIfStopping();
    if (clinicRec.closed) {
      throw fail(
        Number.isInteger(clinicRec.code) && clinicRec.code > 0 ? clinicRec.code : 1,
        `clinic stopped (${clinicRec.code ?? clinicRec.signal}) before recording`,
      );
    }

    if (opts.record) {
      await waitUniqueIdleViewer(fetchFn, WebSocketImpl, state, {
        timeoutMs: viewerTimeoutMs, pollMs, sleepFn,
      });
      throwIfStopping();
      await runChild("quest-voice-e2e", "test/quest-voice-e2e.mjs", buildRunnerArgs(opts.runnerArgs));
      exitCode = 0;
    } else {
      // Foreground: stay with the clinic until it exits or we are signalled
      // (the signal path kills it via terminateChildren above).
      await clinicRec.closePromise;
      if (state.signal) throw fail(signalExitCode(state.signal), `interrupted by ${state.signal}`);
      if (clinicRec.error) throw fail(1, `clinic failed: ${clinicRec.error.message}`);
      throw fail(
        Number.isInteger(clinicRec.code) && clinicRec.code !== 0 ? clinicRec.code : 1,
        `clinic stopped unexpectedly (${clinicRec.code ?? clinicRec.signal})`,
      );
    }
  } catch (err) {
    if (state.signal) {
      exitCode = signalExitCode(state.signal);
      errOut.write(`[demo-launch] interrupted by ${state.signal}\n`);
    } else {
      exitCode = Number.isInteger(err?.exitCode) ? err.exitCode : 1;
      errOut.write(`[demo-launch] error: ${redactLogText(err?.message ?? String(err))}\n`);
    }
  } finally {
    state.stopping = true;
    await terminateChildren();
    // A child spawned after the interrupt snapshot (or one that ignored
    // the first cycle) must not outlive the launcher: give any survivor
    // one fresh termination cycle before removing our adb mappings.
    if ([...state.children.values()].some((r) => !r.closed)) {
      state.terminatePromise = null;
      await terminateChildren();
    }
    await removeOwnedMappings();
    for (const s of signalNames) {
      const handler = signalHandlers.get(s);
      try { signals.off?.(s, handler); } catch {}
      try { signals.removeListener?.(s, handler); } catch {}
    }
  }
  return exitCode;
}

// Entrypoint check that follows symlinks: Node resolves import.meta.url to
// the real file, so comparing it against a symlinked argv[1] (e.g. a bin
// symlink) would silently never run main. Compare realpaths on both sides.
export function isMainModule(entryPath, metaUrl = import.meta.url) {
  if (entryPath == null) return false;
  try {
    return realpathSync(resolve(String(entryPath))) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    try { return pathToFileURL(resolve(String(entryPath))).href === metaUrl; } catch { return false; }
  }
}

const isMain = isMainModule(process.argv[1]);
if (isMain) {
  const {demoEnv} = await import("./demo-doctor.mjs");
  process.exitCode = await main(process.argv.slice(2), {env: demoEnv()});
}
