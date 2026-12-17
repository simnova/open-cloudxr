// Copy the colyseus.js browser bundle into public/vendor/colyseus.js so
// public/index.html needs zero external references. Run after npm install:
//   npm run vendor
// colyseus.js 0.16.x ships a UMD build at dist/colyseus.js (its package
// "browser" field) which registers window.Colyseus via a classic script tag.
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const candidates = [
  "node_modules/colyseus.js/dist/colyseus.js",
  "node_modules/colyseus.js/build/esm/index.mjs",
  "node_modules/colyseus.js/build/cjs/index.js",
];

const srcRel = candidates.find((c) => existsSync(path.join(here, c)));
if (!srcRel) {
  console.error(
    "[vendor] colyseus.js browser bundle not found under node_modules/. " +
      "Run `npm install` first.",
  );
  process.exit(1);
}

const destDir = path.join(here, "public", "vendor");
mkdirSync(destDir, { recursive: true });
const dest = path.join(destDir, "colyseus.js");
copyFileSync(path.join(here, srcRel), dest);
console.log(
  `[vendor] copied ${srcRel} -> public/vendor/colyseus.js ` +
    `(${statSync(dest).size} bytes)`,
);

// Keep browser dependencies local and ship only the loader modules we use.
for (const file of [
  "build/three.module.min.js", "build/three.core.min.js",
  "examples/jsm/loaders/GLTFLoader.js", "examples/jsm/utils/BufferGeometryUtils.js",
  "examples/jsm/utils/SkeletonUtils.js", "examples/jsm/libs/meshopt_decoder.module.js",
  "LICENSE",
]) {
  const dst = path.join(destDir, "three", file);
  mkdirSync(path.dirname(dst), { recursive: true });
  copyFileSync(path.join(here, "node_modules/three", file), dst);
}
copyFileSync(path.join(here, "gaze.mjs"), path.join(destDir, "gaze.mjs"));
