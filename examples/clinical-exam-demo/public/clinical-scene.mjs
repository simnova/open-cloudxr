import {createRoom} from "./clinical-room.mjs";
import {createActors} from "./clinical-cast.mjs";
import {addEquipment} from "./addEquipment.mjs";
import {applyMacHighEnd} from "./mac-highend.mjs";
import {applyLookPatch} from "./clinical-light.mjs";
import {createCue} from "./clinical-cue.mjs";
import {addBlanket} from "./clinical-blanket.mjs";

// Both the demo and the offscreen stereo benchmark use the same scene and clock.
export async function createClinic(scene, renderer, {shadows = true} = {}) {
  const room = createRoom(scene);
  addBlanket(scene);
  applyLookPatch(scene);
  const [actors, gear] = await Promise.all([
    createActors(scene),
    addEquipment(scene,{assetBase:new URL("./xr-assets/medical-equipment/", import.meta.url).href}),
  ]);
  await gear.ready;
  const lighting = shadows ? applyMacHighEnd(scene,renderer,{
    exposure:1.09, envIntensity:.39, shadowMapSize:1536, shadowHz:12,
    fill:{color:0xe3edff,intensity:1.02},
  }) : null;
  const cue = createCue(scene);
  return {
    heads: actors.heads,
    update(frame) {
      actors.update(frame);
      room.update(frame);
      gear.update(frame);
      lighting?.update({nowMs:frame.time*1000});
      cue.update(frame,actors.heads);
    },
  };
}
