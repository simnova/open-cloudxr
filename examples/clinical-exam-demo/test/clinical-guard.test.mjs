import test from "node:test";
import assert from "node:assert/strict";
import {validateActorOutput,scopeForActor,isLatestVitalsRequest,correctionPromptFor,isLocationSeverityQuestion} from "../llm-actor.mjs";

test("a nurse can report a missing result without inventing an interpretation", () => {
  const accepted = text => validateActorOutput("nurse", text, "What did the tracing show?").ok;
  assert.equal(accepted("No E C G result is available yet."), true);
  assert.equal(accepted("No lab results are available yet."), true);
  assert.equal(accepted("An E C G is available."), false);
  assert.equal(accepted("No E C G result is available yet. His tracing shows normal sinus rhythm."), false);
  assert.equal(accepted("No lab results are available but the E K G came back normal."), false);
  assert.equal(accepted("The lab result was high."), false);
});

test("a leading follow-up can ask about two charted symptoms",()=>{
  const scope=scopeForActor("patient","You weren't damp and the pain didn't spread anywhere, right?");
  assert.match(scope,/sweat/i);
  assert.match(scope,/jaw/i);
});

test("a combined location and severity answer must cover both parts",()=>{
  const question="Where is the pain, and how bad is it right now?";
  const valid=answer=>validateActorOutput("patient",answer,question).ok;
  assert.equal(valid("A heavy pressure in my chest."),false);
  assert.equal(valid("The pressure is six out of ten."),false);
  assert.equal(valid("The pressure in my chest is six out of ten."),true);
  assert.equal(validateActorOutput("patient","I don't know those numbers.","What's your blood pressure and heart rate?").ok,true);
});

test("nurse owns test status and Robert can describe onset plus exertion",()=>{
  assert.equal(validateActorOutput("nurse","He can describe it best.","Is his tracing back?").ok,false);
  assert.equal(validateActorOutput("nurse","He can describe it best.","Does he have nausea?").ok,true);
  const both=scopeForActor("patient","When did it start, does walking affect it?");
  assert.match(both,/yesterday afternoon/);
  assert.match(both,/walking makes it worse/i);
});

test("nurse first-person check is clause-scoped",()=>{
  const q="How is the patient doing?";
  assert.equal(validateActorOutput("nurse","I am with him and he has chest pressure.",q).ok,true);
  assert.equal(validateActorOutput("nurse","I have chest pressure and he is resting.",q).ok,false);
  assert.equal(validateActorOutput("nurse","I am with him and my chest hurts.",q).ok,false);
});

test("nurse cannot launder uncharted facts with a deferral",()=>{
  const q="Does the pain go to his jaw and how bad is it?";
  assert.equal(validateActorOutput("nurse","He has jaw pain, six out of ten; he can describe it best.",q).ok,false);
  assert.equal(validateActorOutput("nurse","I do not have that information; he can describe it best.",q).ok,true);
});

test("bare vitals numbers do not trigger the vitals scope",()=>{
  const bare36=scopeForActor("patient","What does 36 mean?");
  assert.doesNotMatch(bare36,/charted values|138 over 86/i);
  const bare138=scopeForActor("patient","What about 138?");
  assert.doesNotMatch(bare138,/charted values|138 over 86/i);
  const full=scopeForActor("patient","What is his 138 over 86?");
  assert.match(full,/charted values|138 over 86/i);
});

test("nurse uncharted facts fail even on vitals questions",()=>{
  assert.equal(validateActorOutput("nurse","He is dizzy and clammy. He can describe it best.","What are his vitals?").ok,false);
  assert.equal(validateActorOutput("nurse","His blood pressure is 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees.","What are his vitals?").ok,true);
});

test("explicit latest vitals requests require grounded BP plus rate",()=>{
  const q="What are the latest vitals and pulse?";
  const valid=answer=>validateActorOutput("nurse",answer,q).ok;
  assert.equal(valid("His blood pressure is 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees."),true);
  assert.equal(valid("His BP is 138/86, HR 92."),true);
  assert.equal(valid("His pulse is 92 and blood pressure 138 over 86."),true);
  assert.equal(valid("His chief complaint is chest pressure since yesterday afternoon."),false);
  assert.equal(valid("His blood pressure is 120 over 80, heart rate 92."),false);
  assert.equal(valid("His blood pressure is 138 over 86, heart rate 72."),false);
  assert.equal(valid("His blood pressure is 138 over 86."),false);
  assert.equal(valid("His heart rate is 92."),false);
  assert.equal(validateActorOutput("nurse","His chief complaint is chest pressure since yesterday afternoon.",q).reason,"nurse-latest-vitals-omission");
  assert.equal(validateActorOutput("nurse","His blood pressure is 120 over 80, heart rate 92.",q).reason,"nurse-latest-vitals-wrong");
  const signs="What are his vital signs?";
  assert.equal(validateActorOutput("nurse","His blood pressure is 138 over 86, heart rate 92.",signs).ok,true);
  assert.equal(validateActorOutput("nurse","His chief complaint is chest pressure since yesterday afternoon.",signs).ok,false);
});

test("latest vitals guard stays narrow and retries with topic correction",()=>{
  assert.equal(isLatestVitalsRequest("What are the latest vitals and pulse?"),true);
  assert.equal(isLatestVitalsRequest("What are his vital signs?"),true);
  assert.equal(isLatestVitalsRequest("What is his pulse?"),false);
  assert.equal(isLatestVitalsRequest("What were his earlier vitals?"),false);
  assert.equal(isLatestVitalsRequest("Are his vitals stable?"),false);
  const single="What is his pulse?";
  assert.equal(validateActorOutput("nurse","His pulse is 92.",single).ok,true);
  assert.equal(validateActorOutput("nurse","I do not have that information; he can describe it best.","What were his earlier vitals?").ok,true);
  assert.equal(validateActorOutput("patient","I do not know those numbers, the nurse has those.","What are the latest vitals and pulse?").ok,true);
  assert.equal(validateActorOutput("patient","My blood pressure is 138 over 86.","What are the latest vitals and pulse?").ok,false);
  for (const reason of ["nurse-latest-vitals-omission","nurse-latest-vitals-wrong"]) {
    const prompt=correctionPromptFor("nurse",reason);
    assert.match(prompt,/138 over 86/);
    assert.match(prompt,/heart rate 92/);
    assert.match(prompt,/chief complaint/i);
  }
  assert.match(scopeForActor("nurse","What are the latest vitals and pulse?"),/138 over 86/);
});

test("lab readings do not trigger full-set vitals and rate needs a label",()=>{
  assert.equal(isLatestVitalsRequest("What are his current lab readings?"),false);
  assert.equal(isLatestVitalsRequest("What are his vitals?"),true);
  assert.equal(isLatestVitalsRequest("What are his current vitals?"),true);
  assert.equal(isLatestVitalsRequest("What is his blood pressure?"),false);
  const labQ="What are his current lab readings?";
  const labScope=scopeForActor("nurse",labQ);
  assert.match(labScope,/not available yet/i);
  assert.doesNotMatch(labScope,/138 over 86/);
  assert.equal(validateActorOutput("nurse","No lab results are available yet.",labQ).ok,true);
  const vitalsQ="What are his vitals?";
  assert.equal(validateActorOutput("nurse","His blood pressure is 138 over 86, heart rate 92.",vitalsQ).ok,true);
  assert.equal(validateActorOutput("nurse","His blood pressure is 138 over 86, room 92.",vitalsQ).ok,false);
});

test("latest vitals temperature reading is anchored on the captured value",()=>{
  const q="What are the latest vitals and pulse?";
  const valid=(answer)=>validateActorOutput("nurse",answer,q);
  assert.equal(valid("His blood pressure is 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees.").ok,true);
  assert.equal(valid("His blood pressure is 138 over 86, heart rate 92, oxygen 97 percent, temp 36.8.").ok,true);
  assert.equal(valid("His blood pressure is 138 over 86, heart rate 92, oxygen 97 percent, temperature 136 point 8 degrees.").ok,false);
  assert.equal(valid("His blood pressure is 138 over 86, heart rate 92, oxygen 97 percent, temperature 136.8.").ok,false);
  assert.equal(valid("His blood pressure is 138 over 86, heart rate 92, oxygen 97 percent, temperature 36.81.").ok,false);
  assert.equal(valid("His blood pressure is 138 over 86, heart rate 92, oxygen 97 percent, temperature 136 point 8 degrees.").reason,"nurse-latest-vitals-wrong");
  assert.equal(valid("His blood pressure is 138 over 86, heart rate 92, oxygen 97 percent, temperature 36.81.").reason,"nurse-latest-vitals-wrong");
});

test("latest vitals pulse label needs word boundaries and oxygen rejects partial numbers",()=>{
  const q="What are the latest vitals and pulse?";
  const valid=(answer)=>validateActorOutput("nurse",answer,q);
  assert.equal(valid("His blood pressure is 138 over 86, heart rate 92, oxygen 197 percent, temperature 36 point 8 degrees.").ok,false);
  assert.equal(valid("His blood pressure is 138 over 86, heart rate 92, oxygen 197 percent, temperature 36 point 8 degrees.").reason,"nurse-latest-vitals-wrong");
  assert.equal(valid("His blood pressure is 138 over 86, impulses 92, oxygen 97 percent, temperature 36 point 8 degrees.").ok,false);
});

test("nurse never claims an order state on lab or ECG questions",()=>{
  const labQ="What are his current lab readings?";
  const rejected=[
    "I do not have any lab results at this time. They haven't been ordered or received yet.",
    "His labs have been ordered.",
    "They were not ordered.",
    "We have ordered the troponin.",
    "His labs are ordered.",
    "They are not ordered.",
    "They aren't ordered.",
  ];
  for (const text of rejected) {
    assert.equal(validateActorOutput("nurse",text,labQ).ok,false,text);
    assert.equal(validateActorOutput("nurse",text,labQ).reason,"nurse-lab-claim",text);
  }
  assert.equal(validateActorOutput("nurse","No lab results are available yet.",labQ).ok,true);
  assert.equal(validateActorOutput("nurse","No lab results are available yet. One must be ordered first.",labQ).ok,true);
  assert.equal(validateActorOutput("nurse","No lab results available yet.",labQ).ok,true);
  const bothQ="Maria, is an ECG or any lab result available yet?";
  assert.equal(validateActorOutput("nurse","No E C G or lab result is available yet.",bothQ).ok,true);
  assert.equal(validateActorOutput("nurse","No, the E C G and lab results are not available yet.",bothQ).ok,true);
  assert.equal(validateActorOutput("nurse","E C G and lab results are available.",bothQ).ok,false);
  assert.equal(validateActorOutput("nurse","No blood work available yet.",labQ).ok,true);
  assert.equal(validateActorOutput("nurse","No blood work is available yet.",labQ).ok,true);
  assert.equal(validateActorOutput("nurse","No troponin is available yet.",labQ).ok,true);
  assert.equal(validateActorOutput("nurse","No troponin is available. He has jaw pain.",labQ).ok,false);
  assert.equal(validateActorOutput("nurse","No labs available yet.",labQ).ok,true);
  assert.equal(validateActorOutput("nurse","No labs are available yet.",labQ).ok,true);
  assert.equal(validateActorOutput("nurse","No lab results available yet. The lab result was high.",labQ).ok,false);
  const ecgQ="Is his tracing back?";
  assert.equal(validateActorOutput("nurse","They have been ordered.",ecgQ).reason,"nurse-lab-claim");
  assert.equal(validateActorOutput("nurse","The ECG is ordered.",ecgQ).reason,"nurse-lab-claim");
  const spacedQ="Is the E C G ordered?";
  assert.equal(validateActorOutput("nurse","The E C G is ordered.",spacedQ).reason,"nurse-lab-claim");
  assert.equal(validateActorOutput("nurse","No E C G result available yet.",spacedQ).ok,true);
});

test("garbled how-that-is combined location+severity stays conservative",()=>{
  const garbled="Where does it hurt and how that is the pressure right now?";
  assert.equal(isLocationSeverityQuestion(garbled),true);
  assert.match(scopeForActor("patient",garbled),/BOTH/i);
  const valid=answer=>validateActorOutput("patient",answer,garbled).ok;
  assert.equal(valid("A heavy pressure in my chest."),false);
  assert.equal(valid("The pressure is six out of ten."),false);
  assert.equal(valid("The pressure in my chest is six out of ten."),true);
  assert.equal(isLocationSeverityQuestion("Where is the pain, and how bad is it right now?"),true);
  assert.equal(isLocationSeverityQuestion("Where does it hurt and how bad's the pressure right now?"),true);
  assert.equal(isLocationSeverityQuestion("Where does it hurt and how long has it lasted?"),false);
  assert.equal(isLocationSeverityQuestion("Where does it hurt and how many times today?"),false);
  assert.equal(isLocationSeverityQuestion("Where does it hurt and how that is treated?"),false);
  assert.equal(isLocationSeverityQuestion("How that is the pressure right now?"),false);
});
