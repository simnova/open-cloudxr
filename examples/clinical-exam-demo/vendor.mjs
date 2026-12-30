// Copy the @colyseus/sdk browser bundle into public/vendor/colyseus.js so
// public/index.html needs zero external references. Run after pnpm install:
//   pnpm run vendor
// @colyseus/sdk 0.18.x ships a UMD build at dist/colyseus.js (its package
// "browser" field) which registers window.Colyseus via a classic script tag.
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const candidates = [
  "node_modules/@colyseus/sdk/dist/colyseus.js",
  "node_modules/@colyseus/sdk/build/index.mjs",
  "node_modules/@colyseus/sdk/build/index.cjs",
];

const srcRel = candidates.find((c) => existsSync(path.join(here, c)));
if (!srcRel) {
  console.error(
    "[vendor] @colyseus/sdk browser bundle not found under node_modules/. " +
      "Run `pnpm install --frozen-lockfile` first.",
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
  "build/three.module.js", "build/three.core.js",
  "examples/jsm/loaders/GLTFLoader.js", "examples/jsm/utils/BufferGeometryUtils.js",
  "examples/jsm/utils/SkeletonUtils.js", "examples/jsm/libs/meshopt_decoder.module.js",
  "LICENSE",
]) {
  const dst = path.join(destDir, "three", file);
  mkdirSync(path.dirname(dst), { recursive: true });
  copyFileSync(path.join(here, "node_modules/three", file), dst);
}
copyFileSync(path.join(here, "gaze.mjs"), path.join(destDir, "gaze.mjs"));
