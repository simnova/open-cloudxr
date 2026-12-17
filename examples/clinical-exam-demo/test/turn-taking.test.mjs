import {test} from "node:test";
import assert from "node:assert/strict";
import {onceEnvelope} from "../public/clinical-cast.mjs";

test("acknowledgement stops at rest and cannot repeat during a long answer",()=>{
  for(const t of [-10,0,.6,.7,1,2,10,NaN,Infinity]) assert.equal(onceEnvelope(t),0);
  assert.equal(onceEnvelope(.3),1);
  assert.equal(onceEnvelope(.1,0),0);
  assert.ok(onceEnvelope(.12) < onceEnvelope(.24));
  assert.ok(onceEnvelope(.42) > onceEnvelope(.54));
});
