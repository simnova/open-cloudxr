#!/usr/bin/env node
// Shows where the time between a headset pose and the picture made from it goes.
//
// Start `opencloudxr serve --url <page>`, put the headset on the same Wi-Fi, connect
// it over USB and run:
//   node tools/latency/latency.mjs [--seconds 60] [--out run.json] [--query 'layerScale=1.1']
// --usb measures over the cable; run tools/usblink/usblink.sh first.
// The server must run without a token: this tool puts no secret into the headset.
// --keep-awake skips handing sleep back to the headset, for several runs in a row.
// It opens the viewer in Quest Browser, enters VR, records, leaves VR, and prints one
// table. `--in run.json` prints a saved run again.
//
// Every step subtracts two stamps of one clock, so the headset and the host need no
// clock sync. The network row is what is left: headset send to receive, minus the time
// the host held the pair.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const PORT = 8080;
const CDP_PORT = 19333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function quantile(values, q) {
  if (values.length === 0) return Number.NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

function rowsOf(ring) {
  const out = [];
  for (let i = 0; i < ring.n; i++) out.push(ring.rows.slice(i * ring.width, (i + 1) * ring.width));
  return out;
}

/** Joins host rows and viewer rings by poseSeq into one object of steps per drawn pair. */
export function joinHops(host, viewer) {
  const received = new Map(); // poseSeq -> when the later eye had arrived
  for (const [seq, , recvMs] of rowsOf(viewer)) received.set(seq, Math.max(received.get(seq) ?? 0, recvMs));
  const hosts = new Map(host.map((h) => [h.poseSeq, h]));
  const pairs = [];
  let prevSubmit = 0;
  for (const [poseSeq, , sampleMs, recv, decodeMs, submitMs, queuedAtMs, queueLen, held] of rowsOf(viewer.submits)) {
    const gap = prevSubmit > 0 ? submitMs - prevSubmit : 0;
    prevSubmit = submitMs;
    const h = hosts.get(poseSeq);
    if (!h || Math.abs(h.sampleMs - sampleMs) > 0.01 || !(h.poseRx > 0) || !h.sendDone.every((t) => t > 0)) continue;
    const recvMs = Math.max(recv, received.get(poseSeq) ?? 0);
    const encoded = Math.max(...h.encRx);
    const page = h.pageWait + h.pageRender + Math.max(...h.pageEncode);
    pairs.push({
      at: submitMs,
      gap,
      queueLen,
      held,
      bytes: h.bytes[0] + h.bytes[1],
      pageQueue: h.pageQueue,
      poseWait: h.prep - h.poseRx,
      pageWait: h.pageWait,
      pageRender: h.pageRender,
      pageEncode: Math.max(...h.pageEncode),
      hostTransfer: encoded - h.prep - page,
      send: Math.max(...h.sendDone) - encoded,
      network: recvMs - sampleMs - (Math.max(...h.sendDone) - h.poseRx),
      decode: decodeMs - recvMs,
      upload: queuedAtMs - decodeMs,
      drawWait: submitMs - queuedAtMs,
      total: submitMs - sampleMs,
    });
  }
  return pairs;
}

const STEPS = [
  ["poseWait", "Host: pose waits for next frame"],
  ["pageWait", "Page: waits for the encoder"],
  ["pageRender", "Page: scene script"],
  ["pageEncode", "Page: GPU render and encode"],
  ["hostTransfer", "Host: page to server"],
  ["send", "Host: send queue and write"],
  ["network", "Network, both ways"],
  ["decode", "Headset: decode"],
  ["upload", "Headset: hand over and upload"],
  ["drawWait", "Headset: wait for draw"],
  ["total", "TOTAL, pose to draw"],
];

export function summarize(pairs) {
  const slow = pairs.filter((p) => p.gap > 50);
  const mean = (list, k) => (list.length ? list.reduce((a, p) => a + p[k], 0) / list.length : Number.NaN);
  const steps = STEPS.map(([key, label]) => {
    const v = pairs.map((p) => p[key]);
    return { key, label, p50: quantile(v, 0.5), p95: quantile(v, 0.95), max: quantile(v, 1), mean: mean(pairs, key), slow: mean(slow, key) };
  });
  const seconds = pairs.length > 1 ? (pairs.at(-1).at - pairs[0].at) / 1000 : 0;
  const share = (fn) => (100 * pairs.filter(fn).length) / Math.max(1, pairs.length);
  return {
    pairs: pairs.length,
    seconds,
    hz: seconds > 0 ? (pairs.length - 1) / seconds : 0,
    gapsOver50: slow.length,
    gapsOver25: pairs.filter((p) => p.gap > 25).length,
    queuedShare: share((p) => p.queueLen >= 2),
    heldShare: share((p) => p.held > 0),
    mbps: seconds > 0 ? (mean(pairs, "bytes") * pairs.length * 8) / seconds / 1e6 : 0,
    steps,
  };
}

export function formatTable(s) {
  const f = (x) => (Number.isFinite(x) ? x.toFixed(1) : "-").padStart(8);
  return [
    `${"Step (ms)".padEnd(34)}${["p50", "p95", "max", "mean", ">50 gap"].map((h) => h.padStart(8)).join("")}`,
    ...s.steps.map((r) => r.label.padEnd(34) + f(r.p50) + f(r.p95) + f(r.max) + f(r.mean) + f(r.slow)),
    `${s.pairs} pairs in ${s.seconds.toFixed(0)} s = ${s.hz.toFixed(1)} Hz, ${s.mbps.toFixed(1)} Mbps both eyes`,
    `gaps over 50 ms: ${s.gapsOver50}, over 25 ms: ${s.gapsOver25}; drawn with another pair waiting: ${s.queuedShare.toFixed(1)}%; held back: ${s.heldShare.toFixed(1)}%`,
  ].join("\n");
}

// Finds adb in the Android SDK or on PATH. Relative PATH entries are skipped, so a
// file named adb in the current folder is never run.
export function findAdb(env, isFile = existsSync) {
  const dirs = [env.ANDROID_HOME && join(env.ANDROID_HOME, "platform-tools"), ...(env.PATH ?? "").split(delimiter)];
  const found = dirs.filter((d) => d && isAbsolute(d)).map((d) => join(d, "adb")).find((f) => isFile(f));
  if (!found) throw new Error("adb is not installed: put it on PATH or set ANDROID_HOME");
  return found;
}

const adb = (...args) => execFileSync(findAdb(process.env), args, { encoding: "utf8" }).trim();

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, bad) => {
    ws.onopen = ok;
    ws.onerror = bad;
  });
  const waiting = new Map();
  let id = 0;
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  };
  const evaluate = async (expression) => {
    const reply = new Promise((ok) => waiting.set(++id, ok));
    ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, userGesture: true, awaitPromise: true, returnByValue: true } }));
    const { result } = await reply;
    if (result?.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "page error");
    return result?.result?.value;
  };
  return { evaluate, close: () => ws.close() };
}

// The viewer pages open on the headset; none while its browser is still starting.
const viewerTabs = () =>
  fetch(`http://127.0.0.1:${CDP_PORT}/json`)
    .then((r) => r.json())
    .then((tabs) => tabs.filter((t) => t.type === "page" && t.url.startsWith(`http://127.0.0.1:${PORT}/`)))
    .catch(() => []);

async function capture({ seconds, query, keepAwake, usb }) {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/status`);
  if (!res.ok) throw new Error(`/api/status answered ${res.status}: start opencloudxr without a token to measure it`);
  const status = await res.json();
  const pairing = new URL(status.pairingURLs.find((u) => !/127\.0\.0\.1|localhost/.test(u)) ?? status.pairingURLs[0]);
  // Quest Browser only gives WebXR to secure pages, and localhost counts as one.
  pairing.protocol = "http:";
  pairing.host = `127.0.0.1:${PORT}`;
  pairing.searchParams.set("mode", "xr");
  for (const [k, v] of new URLSearchParams(query)) pairing.searchParams.set(k, v);
  if (usb) pairing.searchParams.set("wt", "https://127.0.0.1:4433/q72b");
  const page = pairing.href;
  adb("reverse", `tcp:${PORT}`, `tcp:${PORT}`);
  adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
  adb("shell", "am", "broadcast", "-a", "com.oculus.vrpowermanager.prox_close"); // awake without a wearer
  let tab;
  try {
    await sleep(1500);
    adb("forward", `tcp:${CDP_PORT}`, "localabstract:chrome_devtools_remote");
    const already = new Set((await viewerTabs()).map((t) => t.id));
    adb("shell", `am start -a android.intent.action.VIEW -d '${page}' com.oculus.browser`);
    for (let i = 0; i < 20 && !tab; i++) {
      await sleep(1000);
      tab = (await viewerTabs()).find((t) => !already.has(t.id));
    }
    if (!tab) throw new Error("the viewer page did not open in Quest Browser");
    const cdp = await connect(tab.webSocketDebuggerUrl);
    await cdp.evaluate("location.reload()").catch(() => {});
    await sleep(4000);
    // A headset that is asleep or shows a system dialog hides the page, and then
    // there is no VR session to measure.
    if ((await cdp.evaluate("document.visibilityState")) !== "visible")
      throw new Error("the viewer page is hidden: look in the headset for a system dialog, answer it and run this again");
    await cdp.evaluate("document.getElementById('start').click()");
    await sleep(8000);
    const started = await cdp.evaluate("document.getElementById('log').textContent.match(/^start(ed xr| FAILED).*/m)?.[0]");
    if (!started?.startsWith("started")) throw new Error(`the viewer did not enter VR: ${started ?? "no answer after 8 s"}`);
    await sleep(seconds * 1000);
    const metrics = await cdp.evaluate("document.getElementById('metrics').textContent");
    const host = await (await fetch(`http://127.0.0.1:${PORT}/api/latency`)).json();
    await cdp.evaluate("document.getElementById('dl').removeAttribute('href'); document.getElementById('stop').click()");
    let viewer;
    for (let i = 0; i < 20 && !viewer; i++) {
      await sleep(500);
      viewer = await cdp.evaluate("(async () => { const a = document.getElementById('dl').getAttribute('href'); return a ? (await fetch(a)).text() : '' })()");
    }
    const log = await cdp.evaluate("document.getElementById('log')?.textContent.slice(-1500)");
    cdp.close();
    if (!viewer) throw new Error(`the viewer exported nothing. Its log ends with:\n${log}`);
    return { page, host, viewer: JSON.parse(viewer), metrics: metrics ? JSON.parse(metrics) : null };
  } finally {
    // Every run opens a tab. Left open, they pile up and block `make demo-record`.
    if (tab) await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${tab.id}`).catch(() => {});
    if (!keepAwake) adb("shell", "am", "broadcast", "-a", "com.oculus.vrpowermanager.automation_disable");
  }
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : fallback;
  };
  const saved = opt("--in");
  const run = saved ? JSON.parse(readFileSync(saved, "utf8")) : await capture({ seconds: Number(opt("--seconds", 60)), query: opt("--query", ""), keepAwake: args.includes("--keep-awake"), usb: args.includes("--usb") });
  const out = opt("--out");
  if (out) writeFileSync(out, JSON.stringify(run));
  const pairs = joinHops(run.host, run.viewer);
  if (pairs.length === 0) throw new Error("no pair was drawn, so there is nothing to report");
  // Skip the first 5 s: page load, first key frames and rate control settling.
  console.log(formatTable(summarize(pairs.filter((p) => p.at > pairs[0].at + 5000))));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
