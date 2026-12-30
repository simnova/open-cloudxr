// Runs the click script that internal/urlbridge/auto_enter.go sends to --url pages.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../../urlbridge/auto_enter.go", import.meta.url), "utf8");
const script = source.match(/const autoEnterClickJS = `([^`]+)`/)[1];

function page(elements) {
  const clicked = [];
  const nodes = elements.map(({ selector, text = "", disabled = false }) => ({
    selector,
    textContent: text,
    disabled,
    getAttribute: () => null,
    click: () => clicked.push(text || selector),
  }));
  const context = vm.createContext({
    window: {},
    document: { querySelectorAll: (selector) => nodes.filter((n) => n.selector === selector) },
  });
  return { clicked, nodes, run: () => vm.runInContext(script, context) };
}

test("clicks real Enter-VR labels", () => {
  for (const text of ["Enter VR", "ENTER XR", "EnterVR", "Start AR", "VR", "Click to enter VR now"]) {
    const p = page([{ selector: "button", text }]);
    assert.equal(p.run(), `CLICKED:${text}`);
  }
});

test("leaves look-alike links alone", () => {
  for (const text of ["Start article", "Start Arcade", "Center area", "Restart VR", "Learn more"]) {
    const p = page([{ selector: "a", text }]);
    assert.equal(p.run(), "WAITING", text);
    assert.deepEqual(p.clicked, []);
  }
});

test("a text-matched control is clicked at most 30 times per page", () => {
  const p = page([{ selector: "button", text: "Enter VR" }]);
  for (let i = 0; i < 40; i++) p.run();
  assert.equal(p.clicked.length, 30);
});

test("a disabled button does not use up the clicks", () => {
  const p = page([{ selector: "button", text: "Enter VR", disabled: true }]);
  for (let i = 0; i < 100; i++) assert.equal(p.run(), "WAITING");
  p.nodes[0].disabled = false;
  assert.equal(p.run(), "CLICKED:Enter VR");
});

test("a dedicated VR button is retried without a limit", () => {
  const p = page([{ selector: "#VRButton" }]);
  for (let i = 0; i < 100; i++) assert.equal(p.run(), "CLICKED:#VRButton");
});
