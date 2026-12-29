// quest-viewer tests: pure unit + stubbed plan. No adb, no sockets, no live
// services. Run: node --test test/quest-viewer.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseArgs,
  isValidHost,
  isValidIPv4,
  isLoopbackHost,
  parsePort,
  validateClinicalUrl,
  stripURLQuery,
  redactToken,
  validateStatusUrl,
  validateStatus,
  pairingHosts,
  resolveViewerHost,
  resolveHttpPort,
  layerScaleForRaster,
  resolveClinicRaster,
  validateLayerScale,
  expectedCalibratedDims,
  LAYER_SCALE_DEFAULT,
  LAYER_SCALE_MIN,
  LAYER_SCALE_MAX,
  CLINIC_LAYER_SCALE_BY_RASTER,
  IWER_EYE_CAP,
  IWER_CALIB_BASE_W,
  IWER_CALIB_BASE_H,
  buildViewerUrl,
  quoteAdbShellArg,
  parseAdbDevices,
  selectSerial,
  isQuestModel,
  buildGetPropArgs,
  confirmQuestDevice,
  parseAdbReverseList,
  reverseDecision,
  buildAmStartArgs,
  buildReverseArgs,
  planView,
  formatPlan,
  BROWSER_PKG,
  VIEW_ACTION,
  STATUS_FETCH_TIMEOUT_MS,
} from "../quest-viewer.mjs";
// Actual geometry helper (not a source-regex check). This import must stay
// safe without IWSDK_HARNESS_DIR so pure unit runs need no harness env.
import { calibratedDimsOk } from "./quest-voice-e2e.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HASH = "a".repeat(64);
const HASH_B = "b".repeat(64);

function liveStatus(over = {}) {
  return {
    webtransportURL: "https://192.0.2.10:4433/q72b",
    certHash: HASH,
    certMode: "pin",
    caTrusted: false,
    pairingURLs: [`http://192.0.2.10:8080/?wt=https%3A%2F%2F192.0.2.10%3A4433%2Fq72b&hash=${HASH}`],
    micCodec: "mulaw",
    ...over,
  };
}

function stubFetch(status, { httpStatus = 200 } = {}) {
  return async () => ({
    ok: httpStatus >= 200 && httpStatus < 300,
    status: httpStatus,
    json: async () => status,
  });
}

// adb stub: canned devices + reverse list + Quest model, records every invocation.
function stubExec({
  devices = "List of devices attached\nABCD1234\tdevice\n",
  reverse = "",
  model = "Quest 3\n",
  amStart = { stdout: "", stderr: "" },
} = {}) {
  const calls = [];
  const fn = async (file, args) => {
    calls.push([file, ...args]);
    if (args[0] === "devices") return { stdout: devices, stderr: "" };
    if (args.includes("getprop")) return { stdout: model, stderr: "" };
    if (args.includes("reverse") && args.includes("--list")) return { stdout: reverse, stderr: "" };
    if (args.includes("am") && args.includes("start")) {
      return { stdout: amStart.stdout ?? "", stderr: amStart.stderr ?? "" };
    }
    return { stdout: "", stderr: "" };
  };
  return { fn, calls };
}

const BASE_OPTS = {
  url: "https://exam.example.org/vr",
  host: "",
  port: "",
  wtPort: "",
  statusUrl: "http://127.0.0.1:8080/api/status",
  serial: "",
  adb: "adb",
  aec: "1",
  micCodec: "mulaw",
  dryRun: true,
  help: false,
};

test("(qv1) parseArgs defaults and flags", () => {
  const o = parseArgs(["--url", "https://x.example/vr", "--dry-run"]);
  assert.equal(o.url, "https://x.example/vr");
  assert.equal(o.statusUrl, "http://127.0.0.1:8080/api/status");
  assert.equal(o.dryRun, true);
  assert.equal(o.aec, "1");
  assert.equal(o.micCodec, "mulaw");
  assert.throws(() => parseArgs(["--bogus"]), /unknown flag/);
  assert.throws(() => parseArgs(["--url"]), /requires a value/);
});

test("(qv2) viewer URL carries the critical clinical query, live hash first", () => {
  const url = buildViewerUrl({
    scheme: "http",
    host: "192.0.2.10",
    port: 8080,
    wtUrl: "https://192.0.2.10:4433/q72b",
    hashHex: HASH,
    caTrusted: false,
    aec: "1",
  });
  const u = new URL(url);
  assert.equal(u.protocol, "http:");
  assert.equal(u.searchParams.get("mode"), "xr");
  assert.equal(u.searchParams.get("mic"), "1");
  assert.equal(u.searchParams.get("audio"), "1");
  assert.equal(u.searchParams.get("micCodec"), "mulaw");
  assert.equal(u.searchParams.get("aec"), "1");
  assert.equal(u.searchParams.get("hash"), HASH);
  assert.ok(!/[?&]token=/.test(url), "token must never appear");
  // stale hash in pairing URLs is ignored: live status hash wins
  const st = validateStatus(liveStatus({ certHash: HASH_B }));
  assert.equal(st.hashHex, HASH_B);
});

test("(qv3) CA mode uses https and omits the pin", () => {
  const st = validateStatus(liveStatus({ certMode: "ca", caTrusted: true, certHash: "" }));
  assert.equal(st.caTrusted, true);
  assert.equal(st.hashHex, null);
  const url = buildViewerUrl({
    scheme: "https",
    host: "clinic.example.org",
    port: 8080,
    wtUrl: "https://clinic.example.org:4433/q72b",
    hashHex: null,
    caTrusted: true,
    aec: "1",
  });
  assert.ok(url.startsWith("https://"));
  assert.ok(!url.includes("hash="));
});

test("(qv4) tokens are stripped from logs and URLs", () => {
  const dirty = `http://192.0.2.10:8080/?wt=https%3A%2F%2Fx%3A4433%2Fq72b&hash=${HASH}&token=supersecret`;
  const clean = redactToken(dirty);
  assert.ok(!clean.includes("supersecret"), "raw token leaked");
  assert.ok(clean.includes(`hash=${HASH}`), "pairing params must survive");
  assert.equal(stripURLQuery("https://exam.example.org/vr?patient=1#frag"), "https://exam.example.org/vr");
});

test("(qv5) host validation incl. IPs", () => {
  assert.ok(isValidHost("192.0.2.10"));
  assert.ok(isValidHost("clinic.example.org"));
  assert.ok(isValidIPv4("10.0.0.9"));
  assert.ok(!isValidHost("999.1.1.1"));
  assert.ok(!isValidHost("evil host"));
  assert.ok(!isValidHost("user@host"));
  assert.ok(!isValidHost(""));
  assert.ok(isLoopbackHost("127.0.0.1") && isLoopbackHost("localhost"));
  assert.ok(!isLoopbackHost("192.0.2.10"));
  assert.equal(parsePort("8080", "--port"), 8080);
  assert.throws(() => parsePort("0", "--port"), /invalid/);
  assert.throws(() => parsePort("abc", "--port"), /invalid/);
});

test("(qv6) clinical --url validation mirrors urlbridge rules", () => {
  validateClinicalUrl("https://exam.example.org/vr");
  validateClinicalUrl("http://127.0.0.1:2567/");
  validateClinicalUrl("http://localhost:2567/bedside");
  assert.throws(() => validateClinicalUrl("http://192.0.2.10:2567/"), /plaintext/);
  assert.throws(() => validateClinicalUrl("ftp://x.example/vr"), /scheme/);
  assert.throws(() => validateClinicalUrl("https://user@x.example/vr"), /userinfo/);
  assert.throws(() => validateClinicalUrl(""), /required/);
});

test("(qv7) LAN host resolution prefers fresh LAN IP, --host wins", () => {
  // loopback wt host + LAN pairing URL -> LAN IP
  let r = resolveViewerHost({
    explicitHost: "",
    wtHost: "127.0.0.1",
    pairingURLs: ["http://192.0.2.10:8080/?wt=x&hash=y"],
  });
  assert.equal(r.host, "192.0.2.10");
  // explicit override wins (validated)
  r = resolveViewerHost({ explicitHost: "192.0.2.99", wtHost: "127.0.0.1", pairingURLs: [] });
  assert.equal(r.host, "192.0.2.99");
  assert.throws(
    () => resolveViewerHost({ explicitHost: "not a host!", wtHost: "127.0.0.1", pairingURLs: [] }),
    /invalid --host/,
  );
  // loopback-only warns
  r = resolveViewerHost({ explicitHost: "", wtHost: "127.0.0.1", pairingURLs: [] });
  assert.equal(r.host, "127.0.0.1");
  assert.ok(r.warnings.length > 0);
  assert.deepEqual(pairingHosts(["not a url", `http://192.0.2.10:8080/?x=1`]), ["192.0.2.10"]);
});

test("(qv8) HTTP port resolution order", () => {
  assert.equal(
    resolveHttpPort({ explicitPort: "9090", pairingURLs: [], statusUrl: BASE_OPTS.statusUrl }),
    9090,
  );
  assert.equal(
    resolveHttpPort({
      explicitPort: "",
      pairingURLs: [`http://192.0.2.10:8080/?wt=x`],
      statusUrl: BASE_OPTS.statusUrl,
    }),
    8080,
  );
  assert.equal(resolveHttpPort({ explicitPort: "", pairingURLs: [], statusUrl: BASE_OPTS.statusUrl }), 8080);
});

test("(qv9) adb device selection is strict, unauthorized never counts", () => {
  const one = parseAdbDevices("List of devices attached\nABCD1234\tdevice product:x\n");
  assert.equal(selectSerial(one, ""), "ABCD1234");
  assert.equal(selectSerial(one, "ABCD1234"), "ABCD1234");
  assert.throws(() => selectSerial(one, "OTHER"), /not a ready device/);
  const none = parseAdbDevices("List of devices attached\n\n");
  assert.throws(() => selectSerial(none, ""), /no ready Quest/);
  const unauth = parseAdbDevices("List of devices attached\nABCD1234\tunauthorized\n");
  assert.throws(() => selectSerial(unauth, ""), /no ready Quest/);
  const two = parseAdbDevices("List of devices attached\nAAA\tdevice\nBBB\tdevice\n");
  assert.throws(() => selectSerial(two, ""), /multiple ready devices/);
  assert.equal(selectSerial(two, "BBB"), "BBB");
});

test("(qv10) reverse only when free or matching", () => {
  assert.equal(reverseDecision([], "S", "tcp:8080"), "create");
  assert.equal(reverseDecision([{ serial: "S", hostSpec: "tcp:8080", targetSpec: "tcp:8080" }], "S", "tcp:8080"), "skip");
  assert.throws(
    () => reverseDecision([{ serial: "S", hostSpec: "tcp:8080", targetSpec: "tcp:9999" }], "S", "tcp:8080"),
    /occupied/,
  );
  // another serial's mapping does not block us
  assert.equal(reverseDecision([{ serial: "OTHER", hostSpec: "tcp:8080", targetSpec: "tcp:8080" }], "S", "tcp:8080"), "create");
  assert.deepEqual(buildReverseArgs("S", "tcp:8080"), ["-s", "S", "reverse", "tcp:8080", "tcp:8080"]);
});

test("(qv11) am start targets Quest Browser with shell-quoted URL", () => {
  const viewer = `http://192.0.2.10:8080/?wt=https%3A%2F%2F192.0.2.10%3A4433%2Fq72b&hash=${HASH}&mode=xr&mic=1&audio=1&micCodec=mulaw&aec=1`;
  const args = buildAmStartArgs("ABCD1234", viewer);
  assert.deepEqual(args.slice(0, 7), ["-s", "ABCD1234", "shell", "am", "start", "-a", VIEW_ACTION]);
  assert.equal(args[args.length - 1], BROWSER_PKG);
  const dIdx = args.indexOf("-d");
  assert.ok(dIdx > 0);
  const quoted = args[dIdx + 1];
  assert.ok(quoted.startsWith("'") && quoted.endsWith("'"), "URL must be single-quoted for the device shell");
  assert.ok(quoted.includes("&mode=xr"), "raw ampersands must ride inside the quotes");
  // quoting escapes embedded single quotes
  assert.equal(quoteAdbShellArg("a'b"), `'a'\\''b'`);
});

test("(qv12) dry-run plans everything, executes nothing", async () => {
  const { fn, calls } = stubExec();
  const plan = await planView({ ...BASE_OPTS }, { fetchFn: stubFetch(liveStatus()), execFn: fn });
  assert.equal(plan.dryRun, true);
  assert.equal(new URL(plan.viewerUrl).hostname, "127.0.0.1");
  assert.ok(plan.viewerUrl.includes("mode=xr"));
  assert.ok(plan.viewerUrl.includes("micCodec=mulaw"));
  assert.ok(plan.viewerUrl.includes(HASH), "live hash must be in the URL");
  assert.ok(!/[?&]token=/.test(plan.viewerUrl));
  assert.equal(plan.serial, "ABCD1234");
  assert.equal(plan.reverse, "create");
  assert.equal(plan.hashSource, "live /api/status certHash");
  // dry-run probes via read-only adb queries only (devices + reverse --list)
  assert.ok(calls.every((c) => c[1] === "devices" || c.includes("--list")), `dry-run ran a mutating command: ${JSON.stringify(calls)}`);
  assert.ok(plan.commands.some((c) => c.includes("reverse")), "plan must show the reverse command");
  assert.ok(plan.commands.some((c) => c.includes("am")), "plan must show the am start command");
});

test("(qv13) live run skips reverse when it matches, still opens browser", async () => {
  const { fn, calls } = stubExec({ reverse: "ABCD1234 tcp:8080 tcp:8080\n" });
  const plan = await planView({ ...BASE_OPTS, dryRun: false }, { fetchFn: stubFetch(liveStatus()), execFn: fn });
  assert.equal(plan.reverse, "skip");
  assert.ok(!calls.some((c) => c.includes("reverse") && !c.includes("--list")), "matching reverse must not be re-created");
  const probe = calls.find((c) => c.includes("getprop"));
  assert.ok(probe, "launch must confirm ro.product.model");
  assert.deepEqual(probe.slice(0, 2), ["adb", "-s"]);
  const am = calls.find((c) => c.includes("am"));
  assert.ok(am, "am start must run");
  assert.equal(am[am.length - 1], BROWSER_PKG);
});

test("(qv14) occupied reverse fails safe; opus rejected; 401 explains pairing", async () => {
  const { fn } = stubExec({ reverse: "ABCD1234 tcp:8080 tcp:9999\n" });
  await assert.rejects(
    planView({ ...BASE_OPTS, dryRun: false }, { fetchFn: stubFetch(liveStatus()), execFn: fn }),
    /occupied/,
  );
  await assert.rejects(
    planView({ ...BASE_OPTS, micCodec: "opus" }, { fetchFn: stubFetch(liveStatus()), execFn: fn.fn ?? fn }),
    /Opus is skipped/,
  );
  await assert.rejects(
    planView({ ...BASE_OPTS }, { fetchFn: stubFetch({}, { httpStatus: 401 }), execFn: fn }),
    /pair the headset/,
  );
});

test("(qv15) no hardcoded private identifiers in the CLI source", () => {
  const src = readFileSync(path.join(HERE, "..", "quest-viewer.mjs"), "utf8");
  for (const re of [/\b192\.168\.\d+\.\d+\b/, /\b10\.\d+\.\d+\.\d+\b/, /\b172\.(1[6-9]|2\d|3[01])\.\d+\.\d+\b/]) {
    assert.ok(!re.test(src), `hardcoded private IP matching ${re}`);
  }
  assert.ok(!/ABCD-?1234|quest-serial-[a-z0-9]+/i.test(src), "hardcoded device serial");
});

test("(qv16) status URL must be loopback without credentials", async () => {
  validateStatusUrl("http://127.0.0.1:8080/api/status");
  validateStatusUrl("http://localhost:8080/api/status");
  assert.throws(() => validateStatusUrl("http://192.0.2.10:8080/api/status"), /loopback/);
  assert.throws(() => validateStatusUrl("http://user:pass@127.0.0.1:8080/api/status"), /userinfo/);
  assert.throws(() => validateStatusUrl("ftp://127.0.0.1/api/status"), /scheme/);
  const { fn } = stubExec();
  await assert.rejects(
    planView(
      { ...BASE_OPTS, statusUrl: "http://192.0.2.10:8080/api/status" },
      { fetchFn: stubFetch(liveStatus()), execFn: fn },
    ),
    /loopback/,
  );
  await assert.rejects(
    planView(
      { ...BASE_OPTS, statusUrl: "http://user@127.0.0.1:8080/api/status" },
      { fetchFn: stubFetch(liveStatus()), execFn: fn },
    ),
    /userinfo/,
  );
});

test("(qv17) launch confirms a Quest model, rejects anything else", async () => {
  assert.ok(isQuestModel("Quest 3"));
  assert.ok(isQuestModel("Quest 3S"));
  assert.ok(!isQuestModel("Pixel 8"));
  assert.ok(!isQuestModel(""));
  assert.deepEqual(buildGetPropArgs("ABCD1234"), ["-s", "ABCD1234", "shell", "getprop", "ro.product.model"]);
  const { fn } = stubExec({ model: "Quest 3\n" });
  assert.equal(await confirmQuestDevice(fn, "adb", "ABCD1234"), "Quest 3");
  const { fn: badFn } = stubExec({ model: "Pixel 8\n" });
  await assert.rejects(confirmQuestDevice(badFn, "adb", "ABCD1234"), /not a Quest headset/);
  // live launch with a non-Quest model must refuse before am start
  const { fn: liveBad, calls } = stubExec({ model: "Pixel 8\n" });
  await assert.rejects(
    planView({ ...BASE_OPTS, dryRun: false }, { fetchFn: stubFetch(liveStatus()), execFn: liveBad }),
    /not a Quest headset/,
  );
  assert.ok(!calls.some((c) => c.includes("am")), "must not launch the browser on the wrong device");
});

test("(qv18) mismatched activeURL origin is fatal, matching origin launches", async () => {
  const { fn } = stubExec();
  await assert.rejects(
    planView(
      { ...BASE_OPTS, dryRun: true },
      { fetchFn: stubFetch(liveStatus({ activeURL: "https://other.example/clinic" })), execFn: fn },
    ),
    /does not match --url origin/,
  );
  const ok = await planView(
    { ...BASE_OPTS, dryRun: true },
    { fetchFn: stubFetch(liveStatus({ activeURL: "https://exam.example.org/other-path" })), execFn: fn },
  );
  assert.ok(ok.viewerUrl.startsWith("http://127.0.0.1:"));
});

test("(qv19) tokens, access_tokens and userinfo never reach logs", () => {
  assert.ok(!redactToken("http://127.0.0.1:8080/?access_token=secret&x=1").includes("secret"));
  assert.ok(!redactToken("http://user:pass@127.0.0.1:8080/api/status").includes("pass"));
  assert.ok(!redactToken("http://127.0.0.1:8080/?token=a&access_token=b").match(/token=/));
  const plan = {
    redactedUrl: "http://127.0.0.1:8080/?wt=x&token=should-never-be-here",
    examOrigin: "https://exam.example.org",
    serial: "ABCD1234",
    reverse: "create",
    httpPort: 8080,
    hashSource: "live /api/status certHash",
    dryRun: true,
    warnings: ["note http://user:pass@127.0.0.1:8080/?token=shh"],
    commands: [["adb", "-s", "ABCD1234", "shell", "am", "start", "http://127.0.0.1:8080/?token=shh"]],
  };
  const text = formatPlan(plan);
  assert.ok(!text.includes("shh"), "sensitive value leaked into plan text");
  assert.ok(!text.includes("pass"), "userinfo leaked into plan text");
});

test("(qv20) status fetch carries a timeout and redacts the URL on failure", async () => {
  assert.ok(Number.isInteger(STATUS_FETCH_TIMEOUT_MS) && STATUS_FETCH_TIMEOUT_MS > 0);
  let seenInit;
  const slowFetch = async (url, init) => {
    seenInit = init;
    const err = new Error("aborted");
    err.name = "TimeoutError";
    throw err;
  };
  await assert.rejects(
    planView({ ...BASE_OPTS }, { fetchFn: slowFetch, execFn: stubExec().fn }),
    /timed out/,
  );
  // normal stub sees the abort signal plumbed through
  let gotSignal = false;
  await planView(
    { ...BASE_OPTS },
    {
      fetchFn: async (url, init) => {
        gotSignal = Boolean(init?.signal);
        return { ok: true, status: 200, json: async () => liveStatus() };
      },
      execFn: stubExec().fn,
    },
  );
  assert.ok(gotSignal || seenInit !== undefined, "fetch should receive an abort signal");
});

test("(qv21) raster -> layerScale mapping", () => {
  assert.equal(LAYER_SCALE_DEFAULT, 1.1);
  assert.deepEqual(CLINIC_LAYER_SCALE_BY_RASTER, { 1680: 1.1, 1792: 1.1, 2048: 1.22, 2176: 1.3 });
  assert.equal(layerScaleForRaster(1680), 1.1);
  assert.equal(layerScaleForRaster(1792), 1.1);
  assert.equal(layerScaleForRaster(2048), 1.22);
  assert.equal(layerScaleForRaster(2176), 1.3);
  assert.throws(() => layerScaleForRaster(1024), /invalid raster/);
  assert.throws(() => layerScaleForRaster("bogus"), /invalid raster/);
});

test("(qv22) clinic raster resolution: explicit > env > default", () => {
  assert.equal(resolveClinicRaster({ explicit: "", env: {} }), 1792);
  assert.equal(resolveClinicRaster({ explicit: "2048", env: {} }), 2048);
  assert.equal(resolveClinicRaster({ explicit: "", env: { CLINIC_RASTER: "2176" } }), 2176);
  assert.throws(() => resolveClinicRaster({ explicit: "1024", env: {} }), /CLINIC_RASTER/);
  assert.throws(() => resolveClinicRaster({ explicit: "", env: { CLINIC_RASTER: "1024" } }), /CLINIC_RASTER/);
  // --raster flag parses through
  assert.equal(parseArgs(["--url", "https://x.example/vr", "--raster", "2048"]).raster, "2048");
});

test("(qv23) viewer URL carries ?layerScale= except for the 1.1 default", () => {
  const base = { scheme: "http", host: "192.0.2.10", port: 8080, wtUrl: "https://192.0.2.10:4433/q72b", hashHex: HASH, caTrusted: false, aec: "1" };
  const def = new URL(buildViewerUrl({ ...base, layerScale: 1.1 }));
  assert.equal(def.searchParams.get("layerScale"), null);
  assert.equal(new URL(buildViewerUrl(base)).searchParams.get("layerScale"), null);
  for (const [raster, scale] of [[2048, 1.22], [2176, 1.3]]) {
    const u = new URL(buildViewerUrl({ ...base, layerScale: scale }));
    assert.equal(u.searchParams.get("layerScale"), String(scale), `raster ${raster}`);
  }
  // layerScale rides last, after aec
  const ordered = buildViewerUrl({ ...base, layerScale: 1.22 });
  assert.ok(ordered.indexOf("aec=1") < ordered.indexOf("layerScale="));
});

test("(qv24) plan wires raster/layerScale into the Quest URL", async () => {
  const { fn } = stubExec();
  const def = await planView({ ...BASE_OPTS }, { fetchFn: stubFetch(liveStatus()), execFn: fn, env: {} });
  assert.equal(def.raster, 1792);
  assert.equal(def.layerScale, 1.1);
  assert.equal(new URL(def.viewerUrl).searchParams.get("layerScale"), null);
  const hi = await planView(
    { ...BASE_OPTS },
    { fetchFn: stubFetch(liveStatus()), execFn: fn, env: { CLINIC_RASTER: "2048" } },
  );
  assert.equal(hi.raster, 2048);
  assert.equal(hi.layerScale, 1.22);
  assert.equal(new URL(hi.viewerUrl).searchParams.get("layerScale"), "1.22");
  const over = await planView(
    { ...BASE_OPTS, raster: "2176" },
    { fetchFn: stubFetch(liveStatus()), execFn: fn, env: { CLINIC_RASTER: "2048" } },
  );
  assert.equal(over.raster, 2176);
  assert.equal(new URL(over.viewerUrl).searchParams.get("layerScale"), "1.3");
});

test("(qv25) layerScale range 1..1.35 is enforced on explicit URLs", () => {
  assert.equal(LAYER_SCALE_MIN, 1);
  assert.equal(LAYER_SCALE_MAX, 1.35);
  assert.equal(validateLayerScale(1), 1);
  assert.equal(validateLayerScale(1.1), 1.1);
  assert.equal(validateLayerScale("1.22"), 1.22);
  assert.equal(validateLayerScale(1.35), 1.35);
  for (const bad of [0.99, 1.36, 0, -1, NaN, Infinity, "bogus", "", null]) {
    assert.throws(() => validateLayerScale(bad), /invalid layerScale/);
  }
  const base = { scheme: "http", host: "192.0.2.10", port: 8080, wtUrl: "https://192.0.2.10:4433/q72b", hashHex: HASH, caTrusted: false, aec: "1" };
  assert.throws(() => buildViewerUrl({ ...base, layerScale: 0.9 }), /invalid layerScale/);
  assert.throws(() => buildViewerUrl({ ...base, layerScale: 1.36 }), /invalid layerScale/);
  assert.throws(() => buildViewerUrl({ ...base, layerScale: "bogus" }), /invalid layerScale/);
  // Boundary values still build.
  assert.ok(new URL(buildViewerUrl({ ...base, layerScale: 1 })).searchParams.get("layerScale") === "1");
  assert.ok(new URL(buildViewerUrl({ ...base, layerScale: 1.35 })).searchParams.get("layerScale") === "1.35");
});

test("(qv26) calibrated IWER dims follow 2*round(1680*s) x round(1760*s)", () => {
  assert.equal(IWER_EYE_CAP, 2400);
  assert.equal(IWER_CALIB_BASE_W, 1680);
  assert.equal(IWER_CALIB_BASE_H, 1760);
  assert.deepEqual(expectedCalibratedDims(1.1), { width: 3696, height: 1936 });
  assert.deepEqual(expectedCalibratedDims(1.22), { width: 4100, height: 2147 });
  assert.deepEqual(expectedCalibratedDims(1.3), { width: 4368, height: 2288 });
  assert.throws(() => expectedCalibratedDims(0.5), /invalid layerScale/);
  assert.throws(() => expectedCalibratedDims(2), /invalid layerScale/);
});

test("(qv27) e2e harness reuses viewer scale helpers and pins the eye cap", () => {
  const src = readFileSync(path.join(HERE, "quest-voice-e2e.mjs"), "utf8");
  // No duplicated mapping: single source of truth lives in quest-viewer.mjs.
  assert.ok(src.includes("from '../quest-viewer.mjs'"), "e2e must import scale helpers from quest-viewer.mjs");
  assert.ok(!/export const CLINIC_LAYER_SCALE_BY_RASTER = \{/.test(src), "duplicated raster map must go");
  assert.ok(!/export function layerScaleForRaster/.test(src), "duplicated layerScaleForRaster must go");
  assert.ok(!/export function resolveClinicRaster/.test(src), "duplicated resolveClinicRaster must go");
  assert.ok(!/eyeResForRaster/.test(src), "per-raster eye res must go (cap is fixed)");
  // setEyeRes is a cap, never the raster: always 2400,2400.
  assert.ok(src.includes("IWER_EYE_CAP"), "e2e must use the shared IWER_EYE_CAP");
  assert.ok(/setEyeRes\(\$\{?IWER_EYE_CAP|setEyeRes\(IWER_EYE_CAP|setEyeRes\(2400,\s*2400\)/.test(src), "setEyeRes must pin the 2400 cap");
  // Runtime geometry check + range rejection must exist.
  assert.ok(src.includes("expectedCalibratedDims"), "e2e must validate calibrated dims");
  assert.ok(src.includes("calibratedDimsOk"), "e2e must record the dims check");
  assert.ok(src.includes("layerDimsAllTurns"), "dims mismatch must fail the run");
  assert.ok(src.includes("validateLayerScale"), "explicit URL scales must be range-checked");
});

test("(qv28) calibratedDimsOk takes explicit raster: square tex, projection layer", () => {
  // Hardware-trial shape: decoded transport tex is RASTER x RASTER square,
  // projection layer is the calibrated size for the scale.
  assert.equal(
    calibratedDimsOk(
      { texWidth: 2176, texHeight: 2176, layerWidth: 4368, layerHeight: 2288 },
      1.3,
      2176,
    ),
    true,
  );
  assert.equal(
    calibratedDimsOk(
      { texWidth: 1792, texHeight: 1792, layerWidth: 3696, layerHeight: 1936 },
      1.1,
      1792,
    ),
    true,
  );
  // Old bug shape: tex compared to projection sizes must now fail.
  assert.equal(
    calibratedDimsOk(
      { texWidth: 4368, texHeight: 2288, layerWidth: 4368, layerHeight: 2288 },
      1.3,
      2176,
    ),
    false,
  );
  // Negative: non-square or wrong-raster tex fails even when the layer matches.
  assert.equal(
    calibratedDimsOk(
      { texWidth: 2176, texHeight: 2048, layerWidth: 4368, layerHeight: 2288 },
      1.3,
      2176,
    ),
    false,
  );
  assert.equal(
    calibratedDimsOk(
      { texWidth: 2048, texHeight: 2048, layerWidth: 4368, layerHeight: 2288 },
      1.3,
      2176,
    ),
    false,
  );
  // Negative: correct tex but wrong projection layer fails.
  assert.equal(
    calibratedDimsOk(
      { texWidth: 2176, texHeight: 2176, layerWidth: 3696, layerHeight: 1936 },
      1.3,
      2176,
    ),
    false,
  );
  // Negative: missing/invalid raster and scale fail closed; nulls fail.
  assert.equal(
    calibratedDimsOk(
      { texWidth: 2176, texHeight: 2176, layerWidth: 4368, layerHeight: 2288 },
      1.3,
    ),
    false,
  );
  assert.equal(
    calibratedDimsOk(
      { texWidth: 2176, texHeight: 2176, layerWidth: 4368, layerHeight: 2288 },
      1.3,
      "bogus",
    ),
    false,
  );
  assert.equal(
    calibratedDimsOk(
      { texWidth: 2176, texHeight: 2176, layerWidth: 4368, layerHeight: 2288 },
      0.5,
      2176,
    ),
    false,
  );
  assert.equal(calibratedDimsOk(null, 1.3, 2176), false);
  assert.equal(
    calibratedDimsOk(
      { texWidth: null, texHeight: 2176, layerWidth: 4368, layerHeight: 2288 },
      1.3,
      2176,
    ),
    false,
  );
});

test("adb reverse lists are scoped to the requested Quest even with a USB transport label", () => {
  for (const prefix of ["UsbFfs ", ""]) {
    const parse = target => parseAdbReverseList(prefix + "tcp:8080 " + target, "QUEST");
    assert.equal(reverseDecision(parse("tcp:8080"), "QUEST", "tcp:8080"), "skip");
    assert.throws(() => reverseDecision(parse("tcp:9999"), "QUEST", "tcp:8080"), /occupied/);
  }
});

test("(qv29) am start Error lines on stdout fail instead of reporting executed", async () => {
  const cases = [
    "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW }\n",
    "Starting: Intent { act=android.intent.action.VIEW }\nError type 3\nError: Activity class does not exist.\n",
  ];
  for (const stdout of cases) {
    const { fn } = stubExec({ amStart: { stdout, stderr: "" } });
    await assert.rejects(
      planView({ ...BASE_OPTS, dryRun: false }, { fetchFn: stubFetch(liveStatus()), execFn: fn }),
      (err) => {
        assert.match(err.message, /Quest Browser did not open/);
        assert.match(err.message, /check that com\.oculus\.browser is installed and enabled/);
        return true;
      },
    );
  }
  // The second shape keeps its informative line in the thrown error.
  const { fn } = stubExec({ amStart: { stdout: cases[1], stderr: "" } });
  await assert.rejects(
    planView({ ...BASE_OPTS, dryRun: false }, { fetchFn: stubFetch(liveStatus()), execFn: fn }),
    /Error: Activity class does not exist\./,
  );
});

test("(qv30) am start Error on stderr fails; Warning lines resolve as warnings; Starting is clean", async () => {
  const stderrExec = stubExec({
    amStart: { stdout: "Starting: Intent { act=android.intent.action.VIEW }\n", stderr: "Error: Activity class does not exist.\n" },
  });
  await assert.rejects(
    planView({ ...BASE_OPTS, dryRun: false }, { fetchFn: stubFetch(liveStatus()), execFn: stderrExec.fn }),
    (err) => {
      assert.match(err.message, /Quest Browser did not open/);
      assert.match(err.message, /Error: Activity class does not exist\./);
      assert.match(err.message, /com\.oculus\.browser is installed and enabled/);
      return true;
    },
  );

  const warningLine =
    "Warning: Activity not started, intent has been delivered to currently running top-most instance.";
  const warnExec = stubExec({
    amStart: { stdout: `Starting: Intent { act=android.intent.action.VIEW }\n${warningLine}\n`, stderr: "" },
  });
  const warnPlan = await planView(
    { ...BASE_OPTS, dryRun: false },
    { fetchFn: stubFetch(liveStatus()), execFn: warnExec.fn },
  );
  assert.ok(
    warnPlan.warnings.some((w) => w.includes("Activity not started, intent has been delivered")),
    `warning must be listed, got: ${JSON.stringify(warnPlan.warnings)}`,
  );

  const okExec = stubExec({
    amStart: { stdout: "Starting: Intent { act=android.intent.action.VIEW }\n", stderr: "" },
  });
  const okPlan = await planView(
    { ...BASE_OPTS, dryRun: false },
    { fetchFn: stubFetch(liveStatus()), execFn: okExec.fn },
  );
  assert.deepEqual(okPlan.warnings, [], "normal Starting output adds no warning");
});

test("(qv31) tokens in am start device output are redacted from errors and warnings", async () => {
  const secret = "supersecret-device-token";
  const errExec = stubExec({
    amStart: {
      stdout: `Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW } ?token=${secret}\n`,
      stderr: "",
    },
  });
  await assert.rejects(
    planView({ ...BASE_OPTS, dryRun: false }, { fetchFn: stubFetch(liveStatus()), execFn: errExec.fn }),
    (err) => {
      assert.match(err.message, /Quest Browser did not open/);
      assert.ok(!err.message.includes(secret), "token leaked into the thrown error");
      return true;
    },
  );

  const warnExec = stubExec({
    amStart: {
      stdout: `Warning: Activity not started, intent has been delivered to currently running top-most instance. ?token=${secret}\n`,
      stderr: "",
    },
  });
  const plan = await planView(
    { ...BASE_OPTS, dryRun: false },
    { fetchFn: stubFetch(liveStatus()), execFn: warnExec.fn },
  );
  assert.ok(plan.warnings.some((w) => w.includes("Warning:")));
  assert.ok(!plan.warnings.join("\n").includes(secret), "token leaked into plan warnings");
  assert.ok(!formatPlan(plan).includes(secret), "token leaked into formatted plan");
});
