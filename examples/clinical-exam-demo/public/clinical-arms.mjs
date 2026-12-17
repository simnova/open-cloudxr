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
export function poseArms({role,bones,group}, gesture = "rest") {
  const seated = role === "patient";
  for(const side of ["L","R"]) {
    const sign = side === "L" ? 1 : -1;
    const shoulder = bones["upperarm01."+side], elbow = bones["lowerarm01."+side];
    const wrist = bones["wrist."+side], start = at(shoulder);
    const a = start.distanceTo(at(elbow)), b = at(elbow).distanceTo(at(wrist));
    const chest = seated && side === "R" && gesture === "chest";
    const target = chest ? new V(-.114,.905,.213) :
      seated ? new V(.147*sign,.767,.232) : new V(.227*sign,.89,.123);
    const dir = target.add(new V(group.position.x,0,group.position.z)).sub(start);
    const d = Math.min(dir.length(),a+b-.002);
    dir.normalize();
    const pole = new V(sign*(seated ? .49 : .22),-1,-.75).projectOnPlane(dir).normalize();
    const reach = (a*a-b*b+d*d)/(2*d);
    const upper = dir.clone().multiplyScalar(reach).addScaledVector(pole,Math.sqrt(Math.max(0,a*a-reach*reach)));
    aim(shoulder,elbow,upper);
    aim(elbow,wrist,dir.multiplyScalar(d).sub(upper));
    if (chest) placeHand(bones,side,new V(.75,.64,-.15),new V(-.6,.75,0));
    else if (seated) placeHand(bones,side,new V(-sign*.22,-.105,1),new V(-sign,0,0));
    else placeHand(bones,side,new V(-sign*.14,-1,.16),new V(-sign*.42,0,1));
  }
}
