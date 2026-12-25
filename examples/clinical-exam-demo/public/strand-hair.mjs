// Real OpenClinXR strand hair for the clinical cast.
//
// Loads the vendored ESM bundle (public/vendor/strand-hair/index.js,
// exporting attachStrandHair) and the groom index
// (public/actors/strand-hair.json, keyed by role) after the actors are
// added to the scene. Default is on when the bundle/index/grooms are
// available; ?hair=cards disables it. Any failure leaves the existing
// card/texture hair untouched and is recorded per role on
// window.__clinicHair for CDP inspection.

export const HAIR_ROLES = Object.freeze(["patient", "nurse"]);
export const INDEX_URL = new URL("./actors/strand-hair.json", import.meta.url);
export const BUNDLE_URL = new URL("./vendor/strand-hair/index.js", import.meta.url);
const MODULE_DIR = new URL(".", import.meta.url);

function currentSearch() {
  try {
    return globalThis.location?.search ?? "";
  } catch {
    return "";
  }
}

function hostObject() {
  const w = globalThis.window;
  return w && typeof w === "object" ? w : globalThis;
}

// On unless ?hair=cards. ?hair=strand and any other/absent value mean
// "when available" (brief), not a GPU gate.
export function hairWanted(search) {
  let s = search == null ? "" : String(search);
  const q = s.indexOf("?");
  if (q >= 0) s = s.slice(q + 1);
  try {
    return new URLSearchParams(s).get("hair") !== "cards";
  } catch {
    return true;
  }
}

export function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name || String(error);
  if (typeof error === "string" && error) return error;
  try {
    const m = error?.message;
    if (typeof m === "string" && m) return m;
    const text = String(error);
    return text && text !== "undefined" ? text : "unknown error";
  } catch {
    return "unknown error";
  }
}

/** Validate/normalize one index entry to the StrandHairAttachment shape. */
export function validateAttachment(entry, role = "") {
  const fail = (why) => {
    throw new Error(`strand hair: invalid attachment${role ? ` for ${role}` : ""}: ${why}`);
  };
  if (!entry || typeof entry !== "object") fail("entry missing");
  const { file, color, headBone, headLocalToBone } = entry;
  if (typeof file !== "string" || !file.trim()) fail("file missing");
  if (typeof headBone !== "string" || !headBone.trim()) fail("headBone missing");
  if (typeof color !== "string" || !color.trim()) fail("color missing");
  if (!Array.isArray(headLocalToBone) || headLocalToBone.length !== 16) {
    fail("headLocalToBone needs 16 numbers");
  }
  const matrix = headLocalToBone.map((v) => {
    if (typeof v !== "number" && typeof v !== "string") fail("headLocalToBone needs 16 numbers");
    const n = Number(v);
    if (!Number.isFinite(n)) fail("headLocalToBone needs 16 finite numbers");
    return n;
  });
  return { file, color, headBone, headLocalToBone: matrix };
}

// Groom files live under ./actors. Accepts a bare file name, "./actors/<name>",
// "./<name>" (relative to the index), or an absolute/remote URL.
export function groomUrlFor(file, indexUrl = INDEX_URL, baseUrl = MODULE_DIR) {
  const raw = String(file);
  if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(raw) || raw.startsWith("/")) {
    return new URL(raw, baseUrl).href;
  }
  const clean = raw.replace(/^\.\//, "");
  if (clean.startsWith("actors/")) return new URL(clean, baseUrl).href;
  return new URL(clean, indexUrl).href;
}
export { groomUrlFor as resolveGroomUrl };

function blankEntry(role, search, now) {
  return {
    role,
    state: hairWanted(search) ? "pending" : "disabled",
    attached: false,
    error: null,
    file: null,
    updatedAt: now(),
  };
}

export function createHairStatus(search = currentSearch(), now = () => Date.now()) {
  const status = {};
  for (const role of HAIR_ROLES) status[role] = blankEntry(role, search, now);
  return status;
}

export function publishHairStatus(status) {
  try {
    hostObject().__clinicHair = status;
  } catch {
    /* status publishing must never break the scene */
  }
  return status;
}

export function ensureHairStatus(search = currentSearch(), now = () => Date.now()) {
  const host = hostObject();
  const existing = host.__clinicHair;
  if (existing && typeof existing === "object") {
    for (const role of HAIR_ROLES) {
      const entry = existing[role];
      if (!entry || typeof entry !== "object") {
        existing[role] = blankEntry(role, search, now);
      }
    }
    return existing;
  }
  return publishHairStatus(createHairStatus(search, now));
}

export function setHairRoleStatus(status, role, patch = {}, now = () => Date.now()) {
  if (!status || typeof status !== "object") return status;
  if (!HAIR_ROLES.includes(role)) return status;
  const prev = status[role] && typeof status[role] === "object" ? status[role] : blankEntry(role, "", now);
  status[role] = {
    ...prev,
    ...patch,
    role,
    updatedAt: Number.isFinite(patch.updatedAt) ? patch.updatedAt : now(),
  };
  publishHairStatus(status);
  return status;
}

// Published at import so CDP can poll from page load, before actors finish.
export const clinicHairStatus = ensureHairStatus();

export function hasStrandHair(target) {
  if (!target || typeof target.traverse !== "function") return false;
  let found = false;
  try {
    target.traverse((o) => {
      if (o && o.name === "strand_hair") found = true;
    });
  } catch {
    return false;
  }
  return found;
}

/**
 * One-open-per-task gate. XR/stereo renders the scene twice per frame
 * (once per eye) inside a single task; hair.update must step the sim
 * once per frame, so the second synchronous call is dropped while the
 * second eye still renders normally. The gate reopens in a microtask
 * at task end, in time for the next frame.
 */
export function createFrameGate(scheduleReset) {
  const schedule = typeof scheduleReset === "function"
    ? scheduleReset
    : (cb) => {
        if (typeof queueMicrotask === "function") queueMicrotask(cb);
        else Promise.resolve().then(cb).catch(() => {});
      };
  let open = true;
  let scheduled = false;
  return {
    tryEnter() {
      if (!open) return false;
      open = false;
      if (!scheduled) {
        scheduled = true;
        schedule(() => {
          open = true;
          scheduled = false;
        });
      }
      return true;
    },
    get isOpen() {
      return open;
    },
  };
}

// Both runtime grooms ship a full close-up tier and a middle tier that
// preserves the nurse's simulated guides. A dead band prevents changes on
// successive frames when the viewer leans near the transition.
export function bedsideLod(distance, previous) {
  return distance > (previous === 1 ? 0.85 : 1.05) ? 1 : 0;
}

export function wrapHairUpdateForStereo(hair, gate = createFrameGate(), role) {
  if (!hair || typeof hair.update !== "function") return hair;
  if (hair.__clinicStereoGate) return hair;
  const original = hair.update;
  let lod = null;
  const wrapped = function wrappedUpdate(...args) {
    if (!gate.tryEnter()) return undefined;
    const cam = args[0]?.matrixWorld?.elements;
    const head = hair.object?.matrixWorld?.elements;
    if (cam && head && typeof hair.setLod === "function") {
      const distance = Math.hypot(cam[12]-head[12], cam[13]-head[13], cam[14]-head[14]);
      const next = bedsideLod(distance, lod);
      if (Number.isFinite(distance) && lod !== next) {
        try {
          hair.setLod(next);
          lod = next;
          if (clinicHairStatus[role]) clinicHairStatus[role].lod = lod;
        } catch {
          // Single-tier grooms can keep the renderer's built-in selection.
          lod = next;
        }
      }
    }
    return original.apply(this, args);
  };
  try {
    hair.update = wrapped;
    hair.__clinicStereoGate = gate;
  } catch {
    return hair;
  }
  return hair;
}

async function fetchChecked(fetchImpl, url) {
  const response = await fetchImpl(url);
  if (!response || response.ok === false) {
    throw new Error(`strand hair: ${url} answered ${response?.status ?? "no response"}`);
  }
  return response;
}

async function defaultImportBundle() {
  return import(BUNDLE_URL.href);
}

function resolveAttachFn(mod) {
  const fn = mod?.attachStrandHair
    ?? mod?.default?.attachStrandHair
    ?? (typeof mod?.default === "function" ? mod.default : undefined);
  if (typeof fn !== "function") {
    throw new Error("strand hair: bundle does not export attachStrandHair");
  }
  return fn;
}

function normalizeActors(actors) {
  const out = [];
  const seen = new Set();
  for (const a of actors ?? []) {
    if (!a) continue;
    const role = a.role ?? a.name;
    if (!HAIR_ROLES.includes(role) || seen.has(role)) continue;
    seen.add(role);
    const target = a.group ?? a.actor ?? a.object ?? a;
    out.push({ role, target });
  }
  return out;
}

const attachedActors = new WeakSet();
const inflightActors = new WeakMap();

function attachRoleOnce(target, work) {
  if (attachedActors.has(target)) {
    return Promise.resolve({ state: "attached", attached: true, error: null, file: null, existing: true });
  }
  const existing = inflightActors.get(target);
  if (existing) return existing;
  const promise = (async () => {
    try {
      const outcome = await work();
      if (outcome?.state === "attached") attachedActors.add(target);
      return outcome;
    } finally {
      inflightActors.delete(target);
    }
  })();
  inflightActors.set(target, promise);
  return promise;
}

function entryFile(index, role) {
  const file = index?.[role]?.file;
  return typeof file === "string" && file ? file : null;
}

async function attachOne({ attachFn, fetchImpl, index, indexUrl, baseUrl, role, target }) {
  let file = entryFile(index, role);
  try {
    if (hasStrandHair(target)) {
      return { state: "attached", attached: true, error: null, file, existing: true };
    }
    const entry = index?.[role];
    if (!entry) throw new Error(`strand hair: no attachment for ${role}`);
    const attachment = validateAttachment(entry, role);
    file = attachment.file;
    const url = groomUrlFor(attachment.file, indexUrl, baseUrl);
    const bytes = await (await fetchChecked(fetchImpl, url)).arrayBuffer();
    // An upstream attachment can fail after parenting the groom or hiding
    // cards. Preserve the original look (including the patient's hidden bob).
    const prior = new Map();
    target.traverse?.(o => { if (o.isSkinnedMesh) prior.set(o, o.visible); });
    let hair;
    try {
      hair = await attachFn(target, bytes, attachment);
    } catch (err) {
      for (const [mesh, visible] of prior) mesh.visible = visible;
      target.getObjectByName?.("strand_hair")?.removeFromParent();
      throw err;
    }
    wrapHairUpdateForStereo(hair, createFrameGate(), role);
    return { state: "attached", attached: true, error: null, file };
  } catch (error) {
    try {
      globalThis.console?.warn?.("[strand-hair] keeping card hair", role, error);
    } catch {
      /* ignore */
    }
    return { state: "fallback", attached: false, error: errorMessage(error), file };
  }
}

/**
 * Attach strand hair to the given cast actors (after scene-add).
 * Never rejects: failures are recorded per role in the returned status
 * (also published as window.__clinicHair) and card hair stays intact.
 * Options (fetchImpl/importBundle/attachImpl/indexUrl/baseUrl/status/now)
 * are injectable for headless tests.
 */
export async function attachClinicalHair(options = {}) {
  const scene = options.scene ?? null;
  const search = options.search ?? currentSearch();
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetchImpl ?? ((url) => fetch(url));
  const indexUrl = options.indexUrl ?? INDEX_URL;
  const baseUrl = options.baseUrl ?? MODULE_DIR;
  const status = options.status ?? ensureHairStatus(search, now);
  publishHairStatus(status);
  for (const role of HAIR_ROLES) {
    if (!status[role] || typeof status[role] !== "object") {
      status[role] = blankEntry(role, search, now);
    }
  }

  const items = normalizeActors(options.actors);

  if (!hairWanted(search)) {
    for (const { role } of items) {
      setHairRoleStatus(status, role, {
        state: "disabled",
        attached: false,
        error: null,
        file: status[role]?.file ?? null,
      }, now);
    }
    return status;
  }

  const pending = [];
  for (const item of items) {
    if (attachedActors.has(item.target)) {
      setHairRoleStatus(status, item.role, { state: "attached", attached: true, error: null }, now);
    } else {
      pending.push(item);
    }
  }
  if (!pending.length) return status;

  // attachStrandHair chains the previous scene.onBeforeRender handler.
  if (scene && typeof scene.onBeforeRender !== "function") {
    try {
      scene.onBeforeRender = () => {};
    } catch {
      /* fake/foreign scene objects in tests may reject assignment */
    }
  }
  for (const { role } of pending) {
    setHairRoleStatus(status, role, { state: "loading", attached: false, error: null }, now);
  }

  const failAll = (error) => {
    for (const { role } of pending) {
      setHairRoleStatus(status, role, {
        state: "fallback",
        attached: false,
        error: errorMessage(error),
        file: status[role]?.file ?? null,
      }, now);
    }
    return status;
  };

  let attachFn;
  try {
    if (options.attachImpl) {
      attachFn = options.attachImpl;
    } else {
      const mod = await (options.importBundle ?? defaultImportBundle)();
      attachFn = resolveAttachFn(mod);
    }
  } catch (error) {
    try {
      globalThis.console?.warn?.("[strand-hair] keeping card hair", error);
    } catch {
      /* ignore */
    }
    return failAll(error);
  }

  let index;
  try {
    const response = await fetchChecked(fetchImpl, indexUrl);
    index = await response.json();
    if (!index || typeof index !== "object") {
      throw new Error("strand hair: index is not an object");
    }
  } catch (error) {
    try {
      globalThis.console?.warn?.("[strand-hair] keeping card hair", error);
    } catch {
      /* ignore */
    }
    return failAll(error);
  }

  await Promise.all(pending.map(async ({ role, target }) => {
    const outcome = await attachRoleOnce(target, () => attachOne({
      attachFn, fetchImpl, index, indexUrl, baseUrl, role, target,
    }));
    setHairRoleStatus(status, role, {
      state: outcome.state,
      attached: outcome.attached === true,
      error: outcome.error ?? null,
      file: outcome.file ?? status[role]?.file ?? null,
    }, now);
  }));
  return status;
}

export default attachClinicalHair;
