import {test} from "node:test";
import assert from "node:assert/strict";
import {createExamHolder, pushHistory, applyAdvance, resetEncounter, MAX_HISTORY_TURNS} from "../server.mjs";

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

test("A vaguer follow-up never loses charted detail, in either order",()=>{
  // [label, expected, detailed turn, vague turn]
  const cases=[
    ["Chest","Pressure 6/10 exertional",
      ["patient","Where is the pain?","Pressure, 6 of 10, worse on exertion."],
      ["patient","Do you still have the chest pain?","Yes, I still feel pressure in my chest."]],
    ["Onset","Yesterday afternoon",
      ["patient","When did it start?","It started yesterday afternoon."],
      ["patient","Is the pain still there today?","Yes, the pressure is still here today."]],
    ["Radiation","Left jaw",
      ["patient","Does it spread to your jaw?","Yes, it goes to my left jaw."],
      ["patient","Does it spread to your jaw?","Yes, to my jaw."]],
    ["Allergy","Penicillin (rash)",
      ["patient","Any allergies?","Penicillin gives me a rash."],
      ["patient","Any allergies?","It is penicillin."]],
    ["Breathing","Short of breath walking",
      ["patient","Any trouble breathing?","A little short of breath walking in."],
      ["patient","Any trouble breathing?","Yes, I am short of breath."]],
  ];
  for(const [label,expected,detailed,vague] of cases){
    for(const turns of [[detailed,vague],[vague,detailed]]){
      const room=createExamHolder();
      for(const turn of turns) pushHistory(room,...turn);
      assert.equal(room.findings.get(label),expected,`${label}: ${turns[0][2]}`);
    }
  }
});

test("Chest detail reported across turns accumulates (severity + exertional)",()=>{
  const severity=["patient","Where is the pain?","Pressure, 6 of 10 in my chest."];
  const exertional=["patient","Does the chest pressure get worse on exertion?","Yes, pressure in my chest, worse on exertion."];
  for(const turns of [[severity,exertional],[exertional,severity]]){
    const room=createExamHolder();
    for(const turn of turns) pushHistory(room,...turn);
    assert.equal(room.findings.get("Chest"),"Pressure 6/10 exertional");
  }
});

test("Onset only moves to a more specific value",()=>{
  const room=createExamHolder();
  pushHistory(room,"patient","When did it start?","It started today.");
  assert.equal(room.findings.get("Onset"),"Today");
  pushHistory(room,"patient","When did it start?","It started yesterday.");
  assert.equal(room.findings.get("Onset"),"Yesterday");
  pushHistory(room,"patient","Is the pain still there today?","Yes, the pressure is still here today.");
  assert.equal(room.findings.get("Onset"),"Yesterday");
  pushHistory(room,"patient","When did it start?","Yesterday afternoon.");
  assert.equal(room.findings.get("Onset"),"Yesterday afternoon");
});

test("An explicitly stated Tightness is not diluted to the default Pressure",()=>{
  const tight=["patient","Where is the pain?","Tightness in my chest, 6 of 10."];
  const vague=["patient","Do you still have the chest pain?","I still feel it in my chest."];
  const exertional=["patient","Does the chest pressure get worse on exertion?","Yes, worse when I walk."];
  for(const turns of [[tight,vague],[vague,tight]]){
    const room=createExamHolder();
    for(const turn of turns) pushHistory(room,...turn);
    assert.equal(room.findings.get("Chest"),"Tightness 6/10");
  }
  const room=createExamHolder();
  pushHistory(room,...tight);
  pushHistory(room,...exertional);
  assert.equal(room.findings.get("Chest"),"Tightness 6/10 exertional");
});

test("An explicit negation correction replaces the charted detail",()=>{
  // [label, expected after correction, detailed turn, correction turn]
  const cases=[
    ["Onset","Today",
      ["patient","When did it start?","It started yesterday."],
      ["patient","When did it start?","It didn't start yesterday, it was today."]],
    ["Onset","Yesterday",
      ["patient","When did it start?","It started yesterday afternoon."],
      ["patient","When did it start?","Not yesterday afternoon, just yesterday."]],
    ["Radiation","Jaw",
      ["patient","Does it spread to your jaw?","Yes, it goes to my left jaw."],
      ["patient","Does it spread to your jaw?","Not my left jaw, just my jaw."]],
    ["Allergy","Penicillin",
      ["patient","Any allergies?","Penicillin gives me a rash."],
      ["patient","Any allergies?","No rash, it is penicillin."]],
    ["Breathing","Short of breath",
      ["patient","Any trouble breathing?","A little short of breath walking in."],
      ["patient","Any trouble breathing?","Short of breath, not when walking."]],
  ];
  for(const [label,expected,detailed,correction] of cases){
    const room=createExamHolder();
    pushHistory(room,...detailed);
    pushHistory(room,...correction);
    assert.equal(room.findings.get(label),expected,`${label}: ${correction[2]}`);
  }
});

test("resetEncounter clears every finding",()=>{
  const room=createExamHolder();
  pushHistory(room,"patient","Where is the pain?","Pressure, 6 of 10, worse on exertion.");
  pushHistory(room,"patient","When did it start?","It started yesterday afternoon.");
  pushHistory(room,"patient","Does it spread to your jaw?","Yes, it goes to my left jaw.");
  pushHistory(room,"patient","Any allergies?","Penicillin gives me a rash.");
  assert.ok(room.findings.size>0);
  resetEncounter(room);
  assert.equal(room.findings.size,0);
});

test("The scene distinguishes discussing an ECG from the nurse agreeing to arrange one",()=>{
  const room = createExamHolder();
  pushHistory(room,"nurse","Can we get an ECG?","An ECG needs to be ordered first.");
  pushHistory(room,"patient","Please order an ECG","I'll get it.");
  assert.equal(room.state.ecgRequested,false);
  pushHistory(room,"nurse","Can we get an ECG?","I'll arrange one now.");
  assert.equal(room.state.ecgRequested,true);
});

for (const offset of [201, 501]) {
  test(`Chart full turns past character ${offset} while bounding model history`, () => {
    const prefix = "Thank you. ".repeat(Math.ceil(offset / 11));
    assert.ok(prefix.length > offset);
    const room = createExamHolder();
    pushHistory(room, "nurse", prefix + "Please tell me his blood pressure, heart rate, oxygen and temperature?",
      prefix + "Blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36.8.");
    assert.equal(room.state.chartVitals, "BP 138/86, HR 92, SpO2 97%, T 36.8C");
    assert.equal(room.state.examPhase, "vitals");
    pushHistory(room, "patient", prefix + "Do you have any allergies to medicines?",
      prefix + "Penicillin gives me a rash.");
    assert.equal(room.findings.get("Allergy"), "Penicillin (rash)");
    assert.equal(room.state.examPhase, "summary");
    pushHistory(room, "patient", "Any allergies?", prefix + "No rash, it is penicillin.");
    assert.equal(room.findings.get("Allergy"), "Penicillin");
    for (const turn of room.history) {
      assert.ok(turn.question.length <= 200);
      assert.ok(turn.answer.length <= 200);
    }
  });
}
