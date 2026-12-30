// macgear — premium dressed ER equipment layer: shared layout (no deps).
//
// Single source of truth for placement, asset identity and protected zones.
// Imported by addEquipment.mjs (runtime), gen-preview.mjs (schematic) and
// test-equipment.mjs (focused checks). No DOM, no three.js here so the
// layout can be validated in plain node.
//
// Coordinate frame (matches clinical-room.mjs / live/public):
//   floor y=0, viewer start (0,1.6,0) looking -Z.
//   patient seated x=-0.38 z=-1.65 | nurse standing x=0.68 z=-1.85
//   monitor stand (-1.02,-1.30) | mayo tray (0.22,-0.92)
//   front (head) wall inner face z=-3.20 | right wall inner face x=+2.60
//   door opening on right wall z in [-0.10, 0.90]

export const VIEWER = { x: 0, y: 1.55, z: 0.65 };

// ---------------------------------------------------------------- assets
// Identity + integrity pins. Source of truth: PROVENANCE.md + sidecars under
// /path/to/openclinxr/apps/ui-xr/public/xr-assets/medical-equipment/
// (READ ONLY reference). Expected hashes below equal the ledger values.
export const ASSET_MANIFEST = [
  {
    id: "ecg-cart-12-lead",
    file: "ecg-cart-12-lead.glb",
    bytes: 1794068,
    sha256: "01e11ed0cb790f532d010026c3d0ede770c54f17ddb25740c4c3a5dc3e6e9266",
    // Measured from the GLB JSON chunk (POSITION accessor min/max):
    localMin: [-0.27532, -0.45835, -0.24243],
    localMax: [0.29084, 0.49999, 0.22607],
    role: "12-lead ECG cart, parked by right wall",
    license: "TRELLIS.2 local derivative (MIT pipeline), repo-generated conditioning; see ecg-cart-12-lead.provenance.json. No in-scene attribution obligation.",
  },
  {
    id: "iv-pole-with-pump",
    file: "iv-pole-with-pump.glb",
    bytes: 6116,
    sha256: "778b1173cc6c8732e55c4949c24789a517fe993c6f3a46f1f80fb1ff5f829c2c",
    role: "IV pole + infusion pump, parked in right-wall equipment bay",
    license: "Repo-authored Blender fixture (tools/openclinxr/evidence/medical-equipment-artifacts.ts). No third-party attribution obligation.",
  },
];

// --------------------------------------------------------------- placement
// ECG cart parked against the RIGHT wall, right of the nurse, angled so its
// front (local +Z) faces into the room toward the nurse/viewer.
// World half-extents after yaw: ex~0.29, ez~0.33.
export const ECG_CART = {
  pos: { x: 2.26, y: 0, z: -1.25 },
  yaw: -Math.PI / 2 + 0.18,
  liftY: 0.45835, // -localMin.y so the baked mesh sits on the floor
  wallGapM: 0.05, // cart max-x 2.55 vs wall face 2.60
};

// IV pole parked in the same right-wall bay, clear of the door swing
// (opening z in [-0.10,0.90]) and of the steps card (z -1.93..-1.28).
export const IV_POLE = {
  pos: { x: 2.2, y: 0, z: -0.52 },
  yaw: 0.4, // pump faces into the room
};

// Wall dressing (all generic: no values, no findings, no invented results).
export const WALL_DRESSING = {
  // "12-LEAD ECG" placard on the right wall by the cart (faces -X), clear of
  // the visit-steps card (z -1.93..-1.28).
  placard: { pos: { x: 2.584, y: 1.72, z: -1.04 }, size: [0.42, 0.21] },
  // Blank medical-gas panel + coiled hose on the FRONT wall (faces +Z).
  gasPanel: { pos: { x: -0.6, y: 1.55, z: -3.185 }, size: [0.5, 0.2] },
  hoseLoop: { pos: { x: -0.6, y: 1.24, z: -3.14 }, r: 0.12 },
  // Low power outlet strip on the right wall behind the cart (faces -X).
  outletStrip: { pos: { x: 2.584, y: 0.35, z: -1.25 }, size: [0.4, 0.12] },
};

// Obstacles for sightline tests, as tight boxes {min:[x,y,z],max:[x,y,z]}.
// Cart uses its yawed footprint; IV pole is decomposed (mast/pump/bag/base)
// so wall-placard sightlines passing beside the thin mast still pass.
const CART_EX = 0.29;
const CART_EZ = 0.33;
const CART_TOP = 0.99;
export const OBSTACLES = [
  {
    id: "ecg-cart",
    min: [ECG_CART.pos.x - CART_EX, 0, ECG_CART.pos.z - CART_EZ],
    max: [ECG_CART.pos.x + CART_EX, CART_TOP, ECG_CART.pos.z + CART_EZ],
  },
  {
    id: "iv-base",
    min: [IV_POLE.pos.x - 0.34, 0, IV_POLE.pos.z - 0.34],
    max: [IV_POLE.pos.x + 0.34, 0.1, IV_POLE.pos.z + 0.34],
  },
  {
    id: "iv-mast",
    min: [IV_POLE.pos.x - 0.03, 0.1, IV_POLE.pos.z - 0.03],
    max: [IV_POLE.pos.x + 0.03, 1.9, IV_POLE.pos.z + 0.03],
  },
  {
    id: "iv-pump",
    min: [IV_POLE.pos.x + 0.1, 1.0, IV_POLE.pos.z - 0.04],
    max: [IV_POLE.pos.x + 0.26, 1.2, IV_POLE.pos.z + 0.1],
  },
  {
    id: "iv-bag",
    min: [IV_POLE.pos.x - 0.09, 1.58, IV_POLE.pos.z - 0.05],
    max: [IV_POLE.pos.x + 0.09, 1.84, IV_POLE.pos.z + 0.05],
  },
];

// Sightlines that must stay unblocked (viewer -> target point).
export const SIGHTLINES = [
  { id: "nurse-head", to: [0.68, 1.55, -1.85] },
  { id: "nurse-torso", to: [0.68, 1.1, -1.85] },
  { id: "patient-head", to: [-0.38, 1.15, -1.65] },
  { id: "patient-torso", to: [-0.38, 0.8, -1.65] },
  { id: "monitor-screen", to: [-1.02, 1.3, -1.3] },
  { id: "mayo-tray", to: [0.22, 0.82, -0.92] },
  { id: "steps-card", to: [2.585, 1.62, -1.6] },
  { id: "ecg-placard", to: [2.584, 1.72, -1.04] },
  { id: "gas-panel", to: [-0.6, 1.55, -3.185] },
];

// Keep-out volumes owned by the room/avatars (our obstacles must not touch).
export const KEEP_OUTS = [
  { id: "nurse-stand", min: [0.4, 0, -2.13], max: [0.96, 1.75, -1.57] },
  { id: "patient-seat", min: [-0.68, 0, -1.95], max: [-0.08, 1.35, -1.35] },
  { id: "monitor-stand", min: [-1.37, 0, -1.65], max: [-0.67, 1.6, -0.95] },
  { id: "mayo-tray", min: [-0.08, 0, -1.22], max: [0.52, 0.95, -0.62] },
  { id: "counter-run", min: [1.1, 0, -3.19], max: [2.5, 1.0, -2.51] },
  { id: "waste-bin", min: [2.15, 0, -2.42], max: [2.49, 0.5, -2.08] },
  { id: "door-swing", min: [2.0, 0, -0.1], max: [2.64, 2.1, 0.9] },
  { id: "curtain-panel", min: [-0.83, 0.47, -2.66], max: [0.73, 2.35, -2.44] },
];
