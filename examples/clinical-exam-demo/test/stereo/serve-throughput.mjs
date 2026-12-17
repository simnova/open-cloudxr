// Loopback-only static server for the Clinical stereo test bench.
// Serves the demo public assets read-only + bench files under /__bench/ on an
// ephemeral 127.0.0.1 port. No browser launching here: the coordinator
// drives window.__bench.run() via CDP, or opens the printed URL manually.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const JOB_DIR = path.dirname(fileURLToPath(import.meta.url));
const LIVE_PUBLIC = path.resolve(JOB_DIR, "..", "..", "public");
const BENCH_ALLOW = new Set(["stereo-throughput.html", "stereo-throughput.mjs", "stats.mjs"]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".wasm": "application/wasm",
  ".bin": "application/octet-stream",
  ".png": "image/png",
  ".jpg": "image/jpeg",
};

export function resolveLocalPath(urlPath) {
  const clean = decodeURIComponent(String(urlPath || "/").split("?")[0]);
  if (clean.startsWith("/__bench/")) {
    const name = clean.slice("/__bench/".length);
    if (!BENCH_ALLOW.has(name)) return null;
    return path.join(JOB_DIR, name);
  }
  let rel = clean.startsWith("/") ? clean.slice(1) : clean;
  if (rel === "") rel = "index.html";
  const full = path.normalize(path.join(LIVE_PUBLIC, rel));
  if (full !== LIVE_PUBLIC && !full.startsWith(LIVE_PUBLIC + path.sep)) return null;
  return full;
}

export function startServer() {
  const server = http.createServer((req, res) => {
    try {
      if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); res.end(); return; }
      const file = resolveLocalPath(req.url || "/");
      if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); return;
      }
      res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream" });
      if (req.method === "GET") fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
      else res.end();
    } catch { try { res.writeHead(500); res.end(); } catch { /* ignore */ } }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

if (process.argv[1]?.endsWith("serve-throughput.mjs")) {
  startServer().then(
    (s) => console.log(`Clinical stereo test: http://127.0.0.1:${s.address().port}/__bench/stereo-throughput.html`),
    (e) => { console.error("server failed:", e?.message || e); process.exit(1); },
  );
}
