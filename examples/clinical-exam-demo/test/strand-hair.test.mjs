// strand-hair: real OpenClinXR strand hair wiring for the clinical cast.
// Headless: injected fetch/bundle/attach fakes, no GLBs, no renderer,
// no network. Run with: node --test test/strand-hair.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  INDEX_URL,
  bedsideLod,
  attachClinicalHair,
  createFrameGate,
  createHairStatus,
  ensureHairStatus,
  groomUrlFor,
  hairWanted,
  validateAttachment,
  wrapHairUpdateForStereo,
} from "../public/strand-hair.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HAIR_SRC = path.join(HERE, "..", "public", "strand-hair.mjs");
const CAST_SRC = path.join(HERE, "..", "public", "clinical-cast.mjs");

const MATRIX = [1, 0, 0, 0, 0, 1, 0, 0.1, 0, 0, 1, 0.2, 0, 0, 0, 1];
const INDEX = {
  patient: {
    file: "mpfb-gown-ed-robert-hayes.cxrhair",
    color: "#8a7f74",
    headBone: "head",
    headLocalToBone: [...MATRIX],
    source: "fixture",
  },
  nurse: {
    file: "mpfb-clinical-nurse-adult.cxrhair",
    color: "#927a5e",
    headBone: "head",
    headLocalToBone: [...MATRIX],
  },
};

function fakeGroup(name, children = []) {
  const group = {
    name,
    children,
    traverse(cb) {
      cb(group);
      for (const child of children) cb(child);
    },
  };
  return group;
}

function castPair() {
  const patientGroup = fakeGroup("patient");
  const nurseGroup = fakeGroup("nurse");
  return {
    patientGroup,
    nurseGroup,
    actors: [
      { role: "patient", group: patientGroup },
      { role: "nurse", group: nurseGroup },
    ],
  };
}

const jsonRes = (obj) => ({ ok: true, status: 200, json: async () => obj });
const bytesRes = (buf = new ArrayBuffer(4)) => ({
  ok: true,
  status: 200,
  arrayBuffer: async () => buf,
});

function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    calls.push(u);
    for (const route of routes) {
      if (u.includes(route.match)) {
        return typeof route.response === "function" ? route.response(u) : route.response;
      }
    }
    return { ok: false, status: 404 };
  };
  return { fetchImpl, calls };
}

function okRoutes({ index = INDEX, groomDelayMs = 0 } = {}) {
  return [
    { match: "strand-hair.json", response: jsonRes(index) },
    {
      match: ".cxrhair",
      response: async () => {
        if (groomDelayMs) await new Promise((r) => setTimeout(r, groomDelayMs));
        return bytesRes();
      },
    },
  ];
}

function fakeAttach({ failFor = new Set() } = {}) {
  const calls = [];
  const hairs = new Map();
  const attachImpl = (actor, bytes, attachment) => {
    calls.push({ actor, bytes, attachment });
    if (failFor.has(actor.name)) throw new Error(`boom for ${actor.name}`);
    const hair = {
      calls: 0,
      lastArgs: null,
      update(...args) {
        hair.calls++;
        hair.lastArgs = args;
      },
    };
    hairs.set(actor.name, hair);
    return hair;
  };
  return { attachImpl, calls, hairs };
}

async function captureWarn(fn) {
  const original = console.warn;
  const calls = [];
  console.warn = (...args) => calls.push(args);
  try {
    return { result: await fn(), calls };
  } finally {
    console.warn = original;
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("(strand0) hairWanted: default on, only ?hair=cards disables", () => {
  assert.equal(hairWanted(""), true);
  assert.equal(hairWanted("?hair=strand"), true);
  assert.equal(hairWanted("?hair=cards"), false);
  assert.equal(hairWanted("?quality=light&hair=cards"), false);
  assert.equal(hairWanted("?hair=other"), true, "unknown values fall back to default-on");
  assert.equal(hairWanted(null), true);
  assert.equal(hairWanted(undefined), true);
  assert.equal(hairWanted("http://127.0.0.1:2567/?hair=cards"), false);
});

test("(strand1) validateAttachment + groomUrlFor", () => {
  assert.deepEqual(validateAttachment(INDEX.patient, "patient"), {
    file: "mpfb-gown-ed-robert-hayes.cxrhair",
    color: "#8a7f74",
    headBone: "head",
    headLocalToBone: MATRIX,
  }, "normalized shape drops index extras like source");
  assert.throws(() => validateAttachment(null, "patient"), /entry missing/);
  assert.throws(() => validateAttachment({ ...INDEX.patient, file: "" }), /file missing/);
  assert.throws(() => validateAttachment({ ...INDEX.patient, headBone: "" }), /headBone missing/);
  assert.throws(() => validateAttachment({ ...INDEX.patient, color: undefined }), /color missing/);
  assert.throws(
    () => validateAttachment({ ...INDEX.patient, headLocalToBone: [1, 2, 3] }),
    /16 numbers/,
  );
  assert.throws(
    () => validateAttachment({ ...INDEX.patient, headLocalToBone: [...MATRIX.slice(0, 15), NaN] }),
    /finite/,
  );

  assert.ok(String(INDEX_URL).endsWith("/actors/strand-hair.json"));
  const idx = "http://clinic.test/actors/strand-hair.json";
  const base = "http://clinic.test/";
  assert.equal(groomUrlFor("a.cxrhair", idx, base), "http://clinic.test/actors/a.cxrhair");
  assert.equal(groomUrlFor("./a.cxrhair", idx, base), "http://clinic.test/actors/a.cxrhair");
  assert.equal(groomUrlFor("./actors/a.cxrhair", idx, base), "http://clinic.test/actors/a.cxrhair");
  assert.equal(groomUrlFor("actors/a.cxrhair", idx, base), "http://clinic.test/actors/a.cxrhair");
  assert.equal(groomUrlFor("/75/a.cxrhair", idx, base), "http://clinic.test/75/a.cxrhair");
});

test("(strand2) status factory, ensure + window publish", () => {
  const plain = createHairStatus("?hair=strand", () => 42);
  assert.deepEqual(Object.keys(plain).sort(), ["nurse", "patient"]);
  assert.equal(plain.patient.state, "pending");
  assert.equal(plain.patient.attached, false);
  assert.equal(plain.patient.error, null);
  assert.equal(plain.patient.updatedAt, 42);
  assert.equal(plain.nurse.role, "nurse");

  const disabled = createHairStatus("?hair=cards");
  assert.equal(disabled.patient.state, "disabled");
  assert.equal(disabled.nurse.state, "disabled");

  const previousWindow = globalThis.window;
  globalThis.window = {};
  try {
    const ensured = ensureHairStatus("?hair=cards");
    assert.equal(globalThis.window.__clinicHair, ensured);
    assert.equal(ensured.patient.state, "disabled");
    delete ensured.nurse;
    const again = ensureHairStatus("?hair=cards");
    assert.equal(again, ensured, "existing status object is reused");
    assert.equal(again.nurse.state, "disabled", "missing role entry recreated");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    delete globalThis.__clinicHair;
  }
});

test("(strand3) frame gate + stereo wrap: one sim step per frame/task", async () => {
  const resets = [];
  const gate = createFrameGate((cb) => resets.push(cb));
  assert.equal(gate.isOpen, true);
  assert.equal(gate.tryEnter(), true);
  assert.equal(gate.tryEnter(), false, "second eye in same task is dropped");
  assert.equal(resets.length, 1);
  resets[0]();
  assert.equal(gate.isOpen, true);
  assert.equal(gate.tryEnter(), true, "next frame passes again");

  let original = 0;
  const hair = {
    update(...args) {
      original++;
      assert.ok(args.length >= 0);
    },
  };
  const resets2 = [];
  wrapHairUpdateForStereo(hair, createFrameGate((cb) => resets2.push(cb)));
  hair.update("camL");
  hair.update("camR");
  assert.equal(original, 1);
  resets2[0]();
  hair.update("camNext");
  assert.equal(original, 2);

  // Default microtask gate: second synchronous call dropped, next task passes.
  let count = 0;
  const hair2 = { update: () => count++ };
  wrapHairUpdateForStereo(hair2);
  hair2.update();
  hair2.update();
  assert.equal(count, 1);
  await tick();
  hair2.update();
  assert.equal(count, 2);
  // Re-wrapping is a no-op.
  const wrappedOnce = hair2.update;
  wrapHairUpdateForStereo(hair2);
  assert.equal(hair2.update, wrappedOnce);
});

test("(strand4) success: both roles attached after scene-add inputs, bundle untouched when attachImpl injected", async () => {
  const { actors, patientGroup, nurseGroup } = castPair();
  const { fetchImpl, calls } = fakeFetch(okRoutes());
  const { attachImpl, calls: attachCalls, hairs } = fakeAttach();
  const scene = {};
  const status = createHairStatus("", () => 7);
  const result = await attachClinicalHair({
    scene,
    actors,
    search: "",
    fetchImpl,
    attachImpl,
    importBundle: async () => {
      throw new Error("bundle import must be skipped when attachImpl is injected");
    },
    status,
    now: () => 99,
  });

  assert.equal(result, status);
  assert.equal(status.patient.state, "attached");
  assert.equal(status.patient.attached, true);
  assert.equal(status.patient.error, null);
  assert.equal(status.patient.file, "mpfb-gown-ed-robert-hayes.cxrhair");
  assert.equal(status.patient.updatedAt, 99);
  assert.equal(status.nurse.state, "attached");
  assert.equal(status.nurse.file, "mpfb-clinical-nurse-adult.cxrhair");
  assert.equal(JSON.parse(JSON.stringify(status)).patient.state, "attached", "status is CDP-serializable");

  assert.equal(attachCalls.length, 2);
  const byActor = new Map(attachCalls.map((c) => [c.actor.name, c]));
  assert.equal(byActor.get("patient").actor, patientGroup);
  assert.equal(byActor.get("nurse").actor, nurseGroup);
  assert.ok(byActor.get("patient").bytes instanceof ArrayBuffer);
  assert.deepEqual(byActor.get("patient").attachment, {
    file: "mpfb-gown-ed-robert-hayes.cxrhair",
    color: "#8a7f74",
    headBone: "head",
    headLocalToBone: MATRIX,
  });

  assert.equal(calls.filter((u) => u.includes("strand-hair.json")).length, 1, "index fetched once");
  assert.ok(calls.some((u) => u.endsWith("/actors/mpfb-gown-ed-robert-hayes.cxrhair")));
  assert.ok(calls.some((u) => u.endsWith("/actors/mpfb-clinical-nurse-adult.cxrhair")));
  assert.equal(typeof scene.onBeforeRender, "function", "scene noop guard installed for bundle chaining");

  // Stereo: two synchronous updates step the sim once; both eyes still render.
  const hair = hairs.get("patient");
  hair.update("left");
  hair.update("right");
  assert.equal(hair.calls, 1);
  await tick();
  hair.update("next-frame");
  assert.equal(hair.calls, 2);
});

test("(strand5) ?hair=cards disables without fetch/import/attach", async () => {
  const { actors } = castPair();
  let fetches = 0;
  let imports = 0;
  let attaches = 0;
  const status = createHairStatus("?hair=cards");
  const result = await attachClinicalHair({
    actors,
    search: "?hair=cards",
    fetchImpl: async () => {
      fetches++;
      return bytesRes();
    },
    importBundle: async () => {
      imports++;
      return {};
    },
    attachImpl: () => {
      attaches++;
    },
    status,
  });
  assert.equal(result.patient.state, "disabled");
  assert.equal(result.nurse.state, "disabled");
  assert.equal(result.patient.attached, false);
  assert.equal(result.patient.error, null);
  assert.equal(fetches, 0);
  assert.equal(imports, 0);
  assert.equal(attaches, 0);
});

test("(strand6) bundle failures fall back per role with errors recorded", async () => {
  {
    const { actors } = castPair();
    const status = createHairStatus("");
    const { result, calls } = await captureWarn(() => attachClinicalHair({
      actors,
      search: "",
      fetchImpl: async () => {
        throw new Error("fetch must not run");
      },
      importBundle: async () => {
        throw new Error("bundle 404");
      },
      status,
    }));
    assert.equal(result, status);
    assert.equal(result.patient.state, "fallback");
    assert.equal(result.nurse.state, "fallback");
    assert.equal(result.patient.error, "bundle 404");
    assert.equal(result.patient.attached, false);
    assert.ok(calls.some((args) => String(args[0]).includes("[strand-hair] keeping card hair")));
  }
  {
    const { actors } = castPair();
    const status = createHairStatus("");
    const { result } = await captureWarn(() => attachClinicalHair({
      actors,
      search: "",
      fetchImpl: async () => jsonRes(INDEX),
      importBundle: async () => ({}),
      status,
    }));
    assert.equal(result.patient.error, "strand hair: bundle does not export attachStrandHair");
    assert.equal(result.nurse.state, "fallback");
  }
});

test("(strand7) index failure and missing role are per-role fallbacks", async () => {
  {
    const { actors } = castPair();
    const { fetchImpl } = fakeFetch([
      { match: "strand-hair.json", response: { ok: false, status: 404 } },
    ]);
    const { attachImpl, calls } = fakeAttach();
    const status = createHairStatus("");
    const { result } = await captureWarn(() => attachClinicalHair({
      actors, search: "", fetchImpl, attachImpl, status,
    }));
    assert.equal(result.patient.state, "fallback");
    assert.match(result.patient.error, /404/);
    assert.match(result.nurse.error, /404/);
    assert.equal(calls.length, 0);
  }
  {
    const { actors } = castPair();
    const { fetchImpl } = fakeFetch(okRoutes({ index: { patient: INDEX.patient } }));
    const { attachImpl, calls } = fakeAttach();
    const status = createHairStatus("");
    const { result } = await captureWarn(() => attachClinicalHair({
      actors, search: "", fetchImpl, attachImpl, status,
    }));
    assert.equal(result.patient.state, "attached");
    assert.equal(result.nurse.state, "fallback");
    assert.match(result.nurse.error, /no attachment for nurse/);
    assert.equal(calls.length, 1, "only the patient attaches");
  }
});

test("(strand8) groom failure / invalid attachment affect only that role", async () => {
  {
    const { actors } = castPair();
    const { fetchImpl } = fakeFetch([
      { match: "strand-hair.json", response: jsonRes(INDEX) },
      { match: "mpfb-gown-ed-robert-hayes.cxrhair", response: bytesRes() },
      { match: "mpfb-clinical-nurse-adult.cxrhair", response: { ok: false, status: 500 } },
    ]);
    const { attachImpl } = fakeAttach();
    const status = createHairStatus("");
    const { result } = await captureWarn(() => attachClinicalHair({
      actors, search: "", fetchImpl, attachImpl, status,
    }));
    assert.equal(result.patient.state, "attached");
    assert.equal(result.nurse.state, "fallback");
    assert.match(result.nurse.error, /500/);
    assert.equal(result.nurse.file, "mpfb-clinical-nurse-adult.cxrhair");
  }
  {
    const badIndex = {
      patient: INDEX.patient,
      nurse: { ...INDEX.nurse, headLocalToBone: [1, 2, 3] },
    };
    const { actors } = castPair();
    const { fetchImpl } = fakeFetch(okRoutes({ index: badIndex }));
    const { attachImpl, calls } = fakeAttach();
    const status = createHairStatus("");
    const { result } = await captureWarn(() => attachClinicalHair({
      actors, search: "", fetchImpl, attachImpl, status,
    }));
    assert.equal(result.patient.state, "attached");
    assert.equal(result.nurse.state, "fallback");
    assert.match(result.nurse.error, /headLocalToBone needs 16 numbers/);
    assert.equal(calls.length, 1, "invalid nurse attachment never reaches attach");
  }
});

test("(strand9) attach throw keeps that role on cards, other role attaches", async () => {
  const { actors } = castPair();
  const { fetchImpl } = fakeFetch(okRoutes());
  const { attachImpl, calls } = fakeAttach({ failFor: new Set(["nurse"]) });
  const status = createHairStatus("");
  const { result, calls: warns } = await captureWarn(() => attachClinicalHair({
    actors, search: "", fetchImpl, attachImpl, status,
  }));
  assert.equal(result.patient.state, "attached");
  assert.equal(result.nurse.state, "fallback");
  assert.equal(result.nurse.error, "boom for nurse");
  assert.equal(result.nurse.attached, false);
  assert.equal(calls.length, 2, "both roles attempted independently");
  assert.ok(warns.some((args) => args[0] === "[strand-hair] keeping card hair" && args[1] === "nurse"));
});

test("(strand10) double attachment prevented (sequential, concurrent, pre-existing)", async () => {
  {
    const { actors } = castPair();
    const { fetchImpl, calls } = fakeFetch(okRoutes());
    const { attachImpl, calls: attachCalls } = fakeAttach();
    const status = createHairStatus("");
    const opts = { actors, search: "", fetchImpl, attachImpl, status };
    await attachClinicalHair(opts);
    const fetchCount = calls.length;
    const second = await attachClinicalHair(opts);
    assert.equal(second.patient.state, "attached");
    assert.equal(attachCalls.length, 2, "second call attaches nothing new");
    assert.equal(calls.length, fetchCount, "second call does no fetching");
  }
  {
    const { actors } = castPair();
    const { fetchImpl } = fakeFetch(okRoutes({ groomDelayMs: 10 }));
    const { attachImpl, calls: attachCalls } = fakeAttach();
    const status = createHairStatus("");
    const opts = { actors, search: "", fetchImpl, attachImpl, status };
    await Promise.all([attachClinicalHair(opts), attachClinicalHair(opts)]);
    assert.equal(attachCalls.length, 2, "concurrent calls attach each role once");
    assert.equal(status.patient.state, "attached");
    assert.equal(status.nurse.state, "attached");
  }
  {
    const patientGroup = fakeGroup("patient", [{ name: "strand_hair" }]);
    const nurseGroup = fakeGroup("nurse");
    const { fetchImpl, calls } = fakeFetch(okRoutes());
    const { attachImpl, calls: attachCalls } = fakeAttach();
    const status = createHairStatus("");
    const result = await attachClinicalHair({
      actors: [
        { role: "patient", group: patientGroup },
        { role: "nurse", group: nurseGroup },
      ],
      search: "",
      fetchImpl,
      attachImpl,
      status,
    });
    assert.equal(result.patient.state, "attached", "pre-existing strand_hair counts as attached");
    assert.equal(result.nurse.state, "attached");
    assert.equal(attachCalls.length, 1, "only the nurse is attached");
    assert.ok(!calls.some((u) => u.includes("mpfb-gown-ed-robert-hayes.cxrhair")));
  }
});

test("(strand11) bundle module shapes resolve attachStrandHair", async () => {
  for (const makeMod of [
    (fn) => ({ attachStrandHair: fn }),
    (fn) => ({ default: { attachStrandHair: fn } }),
  ]) {
    const { actors } = castPair();
    const { fetchImpl } = fakeFetch(okRoutes());
    const { attachImpl, calls } = fakeAttach();
    const status = createHairStatus("");
    const result = await attachClinicalHair({
      actors,
      search: "",
      fetchImpl,
      importBundle: async () => makeMod(attachImpl),
      status,
    });
    assert.equal(result.patient.state, "attached");
    assert.equal(result.nurse.state, "attached");
    assert.equal(calls.length, 2);
  }
});

test("(strand12) window.__clinicHair published during integration (CDP surface)", async () => {
  const previousWindow = globalThis.window;
  globalThis.window = {};
  try {
    const { actors } = castPair();
    const { fetchImpl } = fakeFetch(okRoutes());
    const { attachImpl } = fakeAttach();
    const result = await attachClinicalHair({
      actors,
      search: "",
      fetchImpl,
      attachImpl,
    });
    assert.equal(globalThis.window.__clinicHair, result);
    assert.equal(globalThis.window.__clinicHair.patient.state, "attached");
    assert.equal(globalThis.window.__clinicHair.nurse.state, "attached");
    assert.deepEqual(
      JSON.parse(JSON.stringify(globalThis.window.__clinicHair)).patient.file,
      "mpfb-gown-ed-robert-hayes.cxrhair",
    );
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    delete globalThis.__clinicHair;
  }
});

test("(strand13) source contract: cast wiring + lazy bundle import", () => {
  const hairSrc = readFileSync(HAIR_SRC, "utf8");
  const castSrc = readFileSync(CAST_SRC, "utf8");

  assert.match(hairSrc, /vendor\/strand-hair\/index\.js/, "bundle URL");
  assert.match(hairSrc, /actors\/strand-hair\.json/, "index URL");
  assert.match(hairSrc, /__clinicHair/, "CDP status global");
  assert.ok(!/from\s+["']\.\/vendor\/strand-hair/.test(hairSrc), "bundle must not be a static import");
  assert.ok(!/^\s*import\s+["']\.\/vendor\/strand-hair/m.test(hairSrc), "bundle import stays dynamic");
  assert.match(hairSrc, /import\(BUNDLE_URL\.href\)/, "dynamic bundle import");
  assert.match(hairSrc, /attachStrandHair/, "uses the bundle export");

  assert.match(castSrc, /from\s+["']\.\/strand-hair\.mjs["']/, "cast imports strand-hair.mjs");
  const addAt = castSrc.indexOf("scene.add(patient.group");
  const hairAt = castSrc.indexOf("attachClinicalHair({scene");
  assert.ok(addAt >= 0 && hairAt > addAt, "strand hair loads after scene add");
  assert.match(castSrc, /void attachClinicalHair\(/, "fire-and-forget, never blocks first frame");
  assert.match(castSrc, /styleHair\(\{role,gltf/, "card fallback styling unchanged");
});

test("bedside grooms retain simulation and switch to full detail on approach", () => {
  assert.equal(bedsideLod(1.8, null), 1);
  assert.equal(bedsideLod(0.96, 1), 1);
  assert.equal(bedsideLod(0.8, 1), 0);
  assert.equal(bedsideLod(0.96, 0), 0);
  assert.equal(bedsideLod(1.1, 0), 1);
});

test("a partial attachment rolls back the groom and each card's original visibility", async () => {
  const visible = { isSkinnedMesh:true, visible:true };
  const hidden = { isSkinnedMesh:true, visible:false };
  const actor = fakeGroup("patient", [visible, hidden]);
  let removed = false;
  const {fetchImpl} = fakeFetch(okRoutes());
  const {result} = await captureWarn(() => attachClinicalHair({
    actors:[{role:"patient",group:actor}], status:createHairStatus(""), fetchImpl,
    attachImpl: group => {
      visible.visible = false;
      hidden.visible = true;
      group.getObjectByName = name => name === "strand_hair"
        ? {removeFromParent() { removed = true; }} : null;
      throw Error("incompatible skin");
    },
  }));
  assert.equal(result.patient.state, "fallback");
  assert.equal(removed, true);
  assert.equal(visible.visible, true);
  assert.equal(hidden.visible, false);
});
