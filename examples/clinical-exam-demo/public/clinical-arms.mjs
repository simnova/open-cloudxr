// Each MPFB limb has helper bones for skin twist. Keep the two halves of
// each segment rigid together. The elbow is the only hinge of the forearm.
import { Vector3 as V, Quaternion as Q } from "three";
const at = bone => bone.getWorldPosition(new V());
function rotateWorld(bone, rotation) {
  const parent = bone.parent.getWorldQuaternion(new Q());
  const local = parent.clone().invert().multiply(rotation).multiply(parent);
  bone.quaternion.premultiply(local).normalize();
}
function aim(bone, tip, toward) {
  const from = at(tip).sub(at(bone)).normalize();
  rotateWorld(bone, new Q().setFromUnitVectors(from, toward.clone().normalize()));
}
function placeHand(bones, side, forward, across) {
  const hand = bones['wrist.'+side];
  const near = bones['finger2-1.'+side], far = bones['finger5-1.'+side];
  const axis = forward.clone().normalize();
  aim(hand, bones['finger3-1.'+side], axis);
  const span = at(near).sub(at(far)).projectOnPlane(axis).normalize();
  const desired = across.clone().projectOnPlane(axis).normalize();
  const twist = Math.atan2(axis.dot(span.clone().cross(desired)), span.dot(desired));
  rotateWorld(hand, new Q().setFromAxisAngle(axis,twist));
}
// Natural physiological finger curl cascade (index -> pinky progressively
// more curled, fingers adducted near-parallel ~12° total fan, thumb softly
// opposed). Computed in world space from the hand's anatomical index->pinky
// axis so curl always flexes cleanly into the palm regardless of wrist pose.
const CURL_DEG = {
  2: [11, 15, 9],  // index
  3: [14, 20, 11], // middle
  4: [18, 24, 13], // ring
  5: [22, 28, 15], // pinky
};
// Inter-finger adduction toward middle finger (removes stiff T-pose splay).
const ADDUCT_DEG = { 2: -7, 3: 0, 4: 6, 5: 11 };
const DEG = Math.PI / 180;

function poseFingers(bones, side, scale = 1, adductScale = 1, thumbScale = scale) {
  const f2 = bones["finger2-1." + side];
  const f5 = bones["finger5-1." + side];
  const w = bones["wrist." + side];
  if (!f2 || !f5 || !w) return;
  const f3 = bones["finger3-1." + side] || f2;
  const fwd = at(f3).sub(at(w)).normalize();
  const across = at(f2).sub(at(f5)).normalize(); // pinky -> index
  // Right-hand rule: on the right hand, fwd x (index-pinky) points out the
  // back of the hand, so palmDir is -1 for R and +1 for L.
  const palmDir = new V().crossVectors(fwd, across).normalize().multiplyScalar(side === "L" ? 1 : -1);
  const curlAxis = across.clone().multiplyScalar(side === "L" ? -1 : 1);
  // Verify sign using finger3-2 -> finger3-3 displacement: must move toward palm.
  const f32 = bones["finger3-2." + side];
  const f33 = bones["finger3-3." + side];
  if (f32 && f33) {
    const seg = at(f33).sub(at(f32));
    const moved = seg.clone().applyAxisAngle(curlAxis, 0.2).sub(seg);
    if (moved.dot(palmDir) < 0) curlAxis.negate();
  }
  const splaySign = side === "L" ? 1 : -1;
  for (const fi of [2, 3, 4, 5]) {
    const [a1, a2, a3] = CURL_DEG[fi];
    const angs = [a1, a2, a3];
    for (let seg = 1; seg <= 3; seg++) {
      const b = bones[`finger${fi}-${seg}.${side}`];
      if (!b) continue;
      if (seg === 1 && ADDUCT_DEG[fi] !== 0) {
        rotateWorld(b, new Q().setFromAxisAngle(palmDir, ADDUCT_DEG[fi] * adductScale * splaySign * DEG));
      }
      rotateWorld(b, new Q().setFromAxisAngle(curlAxis, angs[seg - 1] * scale * DEG));
      b.updateMatrixWorld(true);
    }
  }
  // Thumb: closer to index (remove wide C-loop) but only gently opposed,
  // so it stays naturally visible resting alongside the fingers.
  const t1 = bones["finger1-1." + side];
  const t2 = bones["finger1-2." + side];
  const t3 = bones["finger1-3." + side];
  if (t1 && t2) {
    // Adduct thumb toward index finger (around palmDir) + mild palm opposition.
    rotateWorld(t1, new Q().setFromAxisAngle(palmDir, -13 * splaySign * DEG));
    const thumbAxis = fwd.clone().multiplyScalar(side === "L" ? 1 : -1);
    const tSeg = at(t2).sub(at(t1));
    const tMoved = tSeg.clone().applyAxisAngle(thumbAxis, 0.2).sub(tSeg);
    if (tMoved.dot(palmDir) < 0) thumbAxis.negate();
    rotateWorld(t1, new Q().setFromAxisAngle(thumbAxis, 10 * thumbScale * DEG));
    t1.updateMatrixWorld(true);
  }
  if (t2) {
    rotateWorld(t2, new Q().setFromAxisAngle(curlAxis, 8 * thumbScale * DEG));
    t2.updateMatrixWorld(true);
  }
  if (t3) {
    rotateWorld(t3, new Q().setFromAxisAngle(curlAxis, 7 * thumbScale * DEG));
    t3.updateMatrixWorld(true);
  }
}

export function poseArms({role,bones,group}, gesture = "rest") {
  const seated = role === "patient";
  for(const side of ["L","R"]) {
    const sign = side === "L" ? 1 : -1;
    const shoulder = bones["upperarm01."+side], elbow = bones["lowerarm01."+side];
    const wrist = bones["wrist."+side], start = at(shoulder);
    const a = start.distanceTo(at(elbow)), b = at(elbow).distanceTo(at(wrist));
    const chest = seated && side === "R" && gesture === "chest";
    const nurseSpeak = !seated && side === "R" && gesture === "speak";
    let target;
    if (chest) {
      target = new V(-.114, .905, .213);
    } else if (nurseSpeak) {
      // Natural bedside speaking pose: right hand raised toward
      // lower-chest height, out to the side of — and still well forward
      // of — the belly so it never reads as holding her stomach in a
      // frontal view, palm open toward the examiner. The lateral +
      // forward placement keeps the elbow bend (and the wrist's
      // ~34 cm travel from rest) inside their bounds (the speak-clip
      // arm deltas are attenuated in clinical-cast.mjs so the raised
      // pose stays clean).
      target = new V(-.271, 1.162, .343);
    } else if (seated) {
      // Lift hands ~1.8 cm so pads rest gently on the blanket (asymmetric L/R).
      target = side === "L" ? new V(.147, .786, .232) : new V(-.156, .789, .220);
    } else {
      // Relaxed bedside stand with slight L/R asymmetry.
      target = side === "L" ? new V(.227, .896, .132) : new V(-.224, .890, .120);
    }
    const dir = target.add(new V(group.position.x,0,group.position.z)).sub(start);
    const d = Math.min(dir.length(),a+b-.002);
    dir.normalize();
    const pole = nurseSpeak
      ? new V(.08, -1.0, -.80).projectOnPlane(dir).normalize()
      : new V(sign*(seated ? .49 : .22),-1,-.75).projectOnPlane(dir).normalize();
    const reach = (a*a-b*b+d*d)/(2*d);
    const upper = dir.clone().multiplyScalar(reach).addScaledVector(pole,Math.sqrt(Math.max(0,a*a-reach*reach)));
    aim(shoulder,elbow,upper);
    // Speaking gesture only: share the forearm supination twist across the
    // shoulder and elbow (each around its own long axis, joint positions
    // unchanged) so the open palm comes from the whole arm rather than a
    // large twist concentrated in any single joint.
    if (nurseSpeak) rotateWorld(shoulder, new Q().setFromAxisAngle(upper.clone().normalize(), 0.7));
    const fore = dir.multiplyScalar(d).sub(upper);
    aim(elbow,wrist,fore);
    if (nurseSpeak) rotateWorld(elbow, new Q().setFromAxisAngle(fore.clone().normalize(), 0.5));
    if (chest) placeHand(bones,side,new V(.75,.64,-.15),new V(-.6,.75,0));
    // Speaking hand: fingers toward the examiner (forward, neutral to
    // slightly out to her right and drooping ~29°) so the palm (A x F
    // for the right hand) tilts up-and-forward toward the examiner
    // instead of lying flat like a tray or pointing across her belly —
    // an open bedside presenting gesture, wrist flexed only ~30° from
    // the forearm.
    else if (nurseSpeak) placeHand(bones,side,new V(.02,-.48,.88),new V(-.97,-.01,.22));
    // Seated lap hands: fingers pitched down to lie softly along the
    // sloping blanket instead of pointing straight out.
    else if (seated) placeHand(bones,side,new V(-sign*.16,-.28,1),new V(-sign,0,0));
    else placeHand(bones,side,new V(-sign*.08,-1,.07),new V(-sign*.35,0,1));
    const asym = side === "L" ? 1.0 : 0.88;
    // Finger curl budget: the bind pose already semi-curls (~35°) and
    // poseBody adds ~22° (nurse) / ~15° (patient) on top, so poseFingers
    // must EXTEND the nurse's standing hands back (-0.32) to land at a
    // relaxed ~40° total instead of a clawed ~77°. Lap hands keep a
    // softer, stronger drape (0.8, stronger adduction so the fingers
    // group instead of splaying, thumb opposition eased so the thumb
    // rests visibly alongside the index on the blanket). (Live
    // speaking fingers come from this rest pose plus the small open
    // bias in clinical-cast.mjs; the speak-bake scale only documents
    // the intended relaxed grouped hand.)
    const asymR = side === "L" ? 1.0 : 0.85;
    const curlScale = chest ? 0.45 : nurseSpeak ? -0.15 : seated ? 0.8 * asymR : -0.32 * asym;
    const adductScale = seated ? 1.8 : 1.0;
    const thumbScale = seated ? 0.25 * asymR : curlScale;
    poseFingers(bones, side, curlScale, adductScale, thumbScale);
  }
}
