import {test} from "node:test";
import assert from "node:assert/strict";
import {createExamHolder, pushHistory, applyAdvance, MAX_HISTORY_TURNS} from "../server.mjs";

test("The monitor reveals only individual confirmed readings and remembers across model history eviction",()=>{
  const room = createExamHolder();
  applyAdvance(room);
  applyAdvance(room);
  assert.equal(room.state.chartVitals, "");
  pushHistory(room,"patient","What's your blood pressure?","My blood pressure is 138 over 86.");
  pushHistory(room,"nurse","What's his blood pressure?","It's not 138 over 86.");
  pushHistory(room,"nurse","What's his blood pressure?","His blood pressure was 138 over 72.");
  assert.equal(room.state.chartVitals, "");
  pushHistory(room,"nurse","What's his blood pressure?","138 over 86.");
  assert.equal(room.state.chartVitals,"BP 138/86");
  pushHistory(room,"nurse","What's his pulse?","Heart rate is 92.");
  for(let i=0;i<MAX_HISTORY_TURNS+1;i++) pushHistory(room,"patient","Hello","Hi");
  assert.equal(room.state.chartVitals,"BP 138/86, HR 92");
  assert.equal(room.history.length, MAX_HISTORY_TURNS);
});

test("The scene distinguishes discussing an ECG from the nurse agreeing to arrange one",()=>{
  const room = createExamHolder();
  pushHistory(room,"nurse","Can we get an ECG?","An ECG needs to be ordered first.");
  pushHistory(room,"patient","Please order an ECG","I'll get it.");
  assert.equal(room.state.ecgRequested,false);
  pushHistory(room,"nurse","Can we get an ECG?","I'll arrange one now.");
  assert.equal(room.state.ecgRequested,true);
});
