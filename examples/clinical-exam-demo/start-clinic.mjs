// Local Apple Silicon demo supervisor. Only stop children we started ourselves.
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describeProfile, READY_TIMEOUT_MS, selectClinicProfile } from "./clinic-profile.mjs";

export function selectSttService(env = process.env) {
  const backend = (env.CLINIC_STT_BACKEND || "whisper").trim().toLowerCase();
  if (backend === "parakeet") return { label: "Parakeet", script: "stt-parakeet.py" };
  if (backend === "whisper") return { label: "Whisper", script: "stt-mlx.py" };
  throw Error(
    `CLINIC_STT_BACKEND must be "whisper" or "parakeet" (got ${JSON.stringify(env.CLINIC_STT_BACKEND)})`,
  );
}

export function applyRoundsPreset(env = {}, exists = existsSync) {
  const next = { ...env };
  const isWhisper = selectSttService(next).script === "stt-mlx.py";
  // Apple Silicon preset. Respect explicit model and stream overrides.
  // Only Whisper rounds may be pointed at the local Whisper weights; giving
  // that path to Parakeet would make it try to load the wrong model.
  if (isWhisper && !next.STT_MODEL && exists(".models/whisper-base.en-mlx/weights.npz"))
    next.STT_MODEL_PATH ||= ".models/whisper-base.en-mlx";
  if (!next.CLINIC_LLM_MODEL && !next.CLINIC_GGUF) next.CLINIC_LLM_SIZE ||= "4b";
  next.CLINIC_FAST_DIALOG ??= "1";
  next.CLINIC_LOW_LATENCY ??= "1";
  next.CLINIC_RASTER ||= "2176";
  next.CLINIC_BITRATE ||= "15";
  next.CLINIC_HOST_HZ ||= "72";
  return next;
}

const isEntrypoint =
  !!process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const cwd = fileURLToPath(new URL(".", import.meta.url));
  process.chdir(cwd);
  const children = new Set();
  let stopping = false;
  const env = process.env;
  const rounds = process.argv.includes("--rounds");
  if (rounds) {
    try {
      Object.assign(env, applyRoundsPreset(env, existsSync));
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  }
  const loopback = (port) => "http://127.0.0.1:" + port;
  const local = {
    OPENCLINXR_LOCAL_LLAMA_BASE_URL: loopback(18791),
    STT_BASE_URL: loopback(18794),
    STT_CLINICAL_VOCAB: env.STT_CLINICAL_VOCAB ?? "1",
    SPEECH_LOCAL_URL: loopback(18793),
    EXAM_DEMO_URL: loopback(2567),
    OPENCLOUDXR_BASE_URL: loopback(8080),
    PORT: "2567",
    HF_HUB_OFFLINE: "1",
    OMP_NUM_THREADS: "2",
    CLINIC_REQUIRE_GAZE: "1",
  };
  function close(code = 0) {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    for (const proc of Array.from(children).reverse()) proc.kill("SIGTERM");
    setTimeout(() => {
      for (const proc of children) proc.kill("SIGKILL");
    }, 5000).unref();
  }
  process.on("SIGTERM", () => close());
  process.on("SIGINT", () => close());
  const HOST_CDP_PORT_DIR = ".evidence";
  const HOST_CDP_PORT_FILE = HOST_CDP_PORT_DIR + "/host-cdp-port";
  let ownedHostCdpPort = null;
  // Best-effort only: a recorder reads this file when HOST_CDP is unset, so a
  // persistence failure must never affect clinic startup.
  function persistHostCdpPort(portText) {
    const tmp = HOST_CDP_PORT_FILE + ".tmp-" + process.pid;
    try {
      mkdirSync(HOST_CDP_PORT_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, portText, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, HOST_CDP_PORT_FILE);
      ownedHostCdpPort = portText;
    } catch {
      try {
        unlinkSync(tmp);
      } catch {}
    }
  }
  function removeOwnedHostCdpPort() {
    if (!ownedHostCdpPort) return;
    const owned = ownedHostCdpPort;
    ownedHostCdpPort = null;
    try {
      if (readFileSync(HOST_CDP_PORT_FILE, "utf8").trim() === owned) unlinkSync(HOST_CDP_PORT_FILE);
    } catch {}
  }
  function launch(label, command, args, ipc = false, teeHostStderr = false) {
    if (stopping) throw Error("Stopping");
    const proc = spawn(command, args, {
      env: { ...env, ...local },
      stdio: ipc
        ? ["ignore", "inherit", "inherit", "ipc"]
        : teeHostStderr
          ? ["ignore", "inherit", "pipe"]
          : ["ignore", "inherit", "inherit"],
    });
    children.add(proc);
    proc.on("error", (error) => {
      console.error(label, error.message);
      close(1);
    });
    proc.on("close", (code) => {
      children.delete(proc);
      if (!stopping) {
        console.error(label, "stopped", code);
        close(1);
      }
    });
    if (teeHostStderr && proc.stderr) {
      let pending = "";
      let hostClosed = false;
      const scan = (line) => {
        if (hostClosed || !line.includes("urlbridge launched host Chromium")) return;
        const match = /\bcdpPort=(\d+)\b/.exec(line);
        if (!match) return;
        const port = Number(match[1]);
        if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return;
        persistHostCdpPort(String(port));
      };
      const flush = () => {
        if (pending) {
          const line = pending;
          pending = "";
          scan(line);
        }
      };
      proc.stderr.on("data", (chunk) => {
        process.stderr.write(chunk);
        pending += chunk.toString("utf8");
        let newline;
        while ((newline = pending.indexOf("\n")) >= 0) {
          scan(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
        }
        if (pending.length > 8192) pending = "";
      });
      proc.stderr.once("end", flush);
      proc.once("close", () => {
        hostClosed = true;
        removeOwnedHostCdpPort();
      });
    }
    return proc;
  }
  async function ready(url) {
    const deadline = Date.now() + READY_TIMEOUT_MS; // 4min cold start (30B load + MLX warm)
    while (Date.now() < deadline && !stopping) {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => null);
      if (r) {
        await r.body?.cancel();
        if (r.ok) return;
      }
      await delay(1000);
    }
    throw Error("No ready response from " + url + " within " + Math.round(READY_TIMEOUT_MS / 1000) + "s");
  }
  function free(port) {
    return new Promise((resolve, reject) => {
      const socket = createServer();
      socket.once("error", () =>
        reject(Error("Port " + port + " is already in use. Close the previous demo first.")),
      );
      socket.listen(port, "127.0.0.1", () => socket.close(resolve));
    });
  }
  async function main() {
    const profile = selectClinicProfile({ env, demoDir: cwd });
    const sceneURL = new URL("/", local.EXAM_DEMO_URL);
    const hostHz = env.CLINIC_HOST_HZ?.trim();
    if (hostHz) {
      if (!["60", "72", "90"].includes(hostHz)) throw Error("CLINIC_HOST_HZ must be 60, 72 or 90");
      if (hostHz !== "90") sceneURL.searchParams.set("ocxrHostHz", hostHz);
    }
    local.OPENCLINXR_LOCAL_LLAMA_MODEL = profile.llm.alias;
    const gguf = profile.llm.gguf;
    const kokoro = profile.tts.python;
    const stt = env.CLINIC_STT_PYTHON || ".venv-mlx/bin/python";
    const sttService = selectSttService(env);
    const host = env.CLINIC_HOST_BIN || "../../bin/opencloudxr";
    console.log("[clinic]", describeProfile(profile));
    for (const p of [
      gguf,
      kokoro,
      stt,
      host,
      "voice-bridge.mjs",
      "server.mjs",
      "tts-local.py",
      sttService.script,
      "public/clinical-cast.mjs",
      "public/clinical-room.mjs",
    ]) {
      if (!existsSync(p)) throw Error("Missing " + p + ". See README setup.");
    }
    await Promise.all([2567, 8080, 18791, 18793, 18794].map(free));
    execFileSync(process.execPath, ["vendor.mjs"], { stdio: "inherit" });
    if (rounds && !env.OPENCLINXR_RUNTIME_CHECKOUT) {
      execFileSync(process.execPath, ["demo-assets.mjs", "--check"], { stdio: "inherit" });
    } else if (rounds) {
      execFileSync(process.execPath, ["test/prepare-runtime-cast.mjs", env.OPENCLINXR_RUNTIME_CHECKOUT], {
        stdio: "inherit",
      });
      execFileSync(process.execPath, ["prepare-strands.mjs", env.OPENCLINXR_RUNTIME_CHECKOUT], {
        stdio: "inherit",
      });
    }
    const actorCheck = env.OPENCLINXR_RUNTIME_CHECKOUT
      ? ["test/prepare-runtime-cast.mjs", env.OPENCLINXR_RUNTIME_CHECKOUT, "--check"]
      : ["prepare-actors.mjs", "--check"];
    execFileSync(process.execPath, actorCheck, { stdio: "inherit" });
    // Local prompt lookup drafts repeated phrases. The target model still
    // verifies every token. Older llama.cpp builds can run without drafting.
    // MTP (multi-token prediction) is preferred when available: opt in with
    // CLINIC_MTP=1, or auto-detect when CLINIC_LLM_MODEL / the gguf path
    // names a qwen4 model (CLINIC_MTP=0 opts back out). MTP and prompt
    // lookup are never combined: only one --spec-type is passed.
    const llama = env.CLINIC_LLAMA_BIN || "llama-server";
    const draft = [];
    const mtpModelHint = `${env.CLINIC_LLM_MODEL ?? ""} ${env.CLINIC_GGUF ?? ""} ${gguf ?? ""} ${profile.llm.alias ?? ""}`;
    const mtpWanted =
      env.CLINIC_MTP === "1" ||
      (env.CLINIC_MTP !== "0" && env.CLINIC_DRAFT !== "0" && /qwen4/i.test(mtpModelHint));
    if (mtpWanted || (env.CLINIC_LOW_LATENCY === "1" && env.CLINIC_DRAFT !== "0")) {
      let help = "";
      try {
        help = execFileSync(llama, ["--help"], {
          encoding: "utf8",
          timeout: 10000,
          stdio: ["ignore", "pipe", "ignore"],
        });
      } catch {
        console.warn("[clinic] Could not probe speculative drafting support, starting without it.");
      }
      if (mtpWanted && help.includes("draft-mtp")) {
        draft.push("--spec-type", "draft-mtp", "--spec-draft-n-max", "3");
        console.log(
          "[clinic] llama-server MTP drafting enabled (--spec-type draft-mtp --spec-draft-n-max 3).",
        );
      } else if (
        env.CLINIC_LOW_LATENCY === "1" &&
        env.CLINIC_DRAFT !== "0" &&
        [
          "--spec-type",
          "--spec-ngram-simple-size-n",
          "--spec-ngram-simple-size-m",
          "--spec-draft-n-max",
        ].every((flag) => help.includes(flag))
      ) {
        draft.push(
          "--spec-type",
          "ngram-simple",
          "--spec-ngram-simple-size-n",
          "3",
          "--spec-ngram-simple-size-m",
          "32",
          "--spec-draft-n-max",
          "32",
        );
      }
    }
    launch("Qwen", llama, [
      "-m",
      gguf,
      "--host",
      "127.0.0.1",
      "--port",
      "18791",
      "--alias",
      local.OPENCLINXR_LOCAL_LLAMA_MODEL,
      "--ctx-size",
      "4096",
      "--parallel",
      "1",
      "--reasoning",
      "off",
      "--jinja",
      "--no-webui",
      ...draft,
    ]);
    launch(sttService.label, stt, [sttService.script, "--host", "127.0.0.1", "--port", "18794"]);
    launch("Kokoro", kokoro, [
      "tts-local.py",
      "--host",
      "127.0.0.1",
      "--port",
      "18793",
      "--device",
      profile.tts.device,
      // Warm sentence-length synthesis for both voices before enabling the mic.
      ...(rounds ? ["--warm-text", "I am ready to answer your questions when you are ready to begin."] : []),
    ]);
    launch("Exam", process.execPath, ["server.mjs"]);
    await Promise.all([18791, 18793, 18794, 2567].map((port) => ready(loopback(port) + "/health")));
    // Prime the LLM prompt cache for BOTH actor prefixes while the model is
    // healthy but before the host launch, so the first real turn reuses the
    // cached prefix instead of paying a full prefill. Best-effort only: never
    // fails startup. Opt out with CLINIC_WARMUP=0.
    if (env.CLINIC_WARMUP !== "0") {
      try {
        const { warmupActors } = await import("./clinic-warmup.mjs");
        await warmupActors({
          baseUrl: local.OPENCLINXR_LOCAL_LLAMA_BASE_URL,
          model: local.OPENCLINXR_LOCAL_LLAMA_MODEL,
        });
      } catch (error) {
        console.warn("[clinic] prompt-cache warmup skipped:", error?.message || error);
      }
    }
    // The URL bridge taps the page AudioContext. A second system tap can
    // duplicate speech or capture unrelated Mac audio. HTTP stays on USB.
    launch(
      "OpenCloudXR",
      host,
      [
        "serve",
        "--url",
        sceneURL.href,
        "--http",
        "127.0.0.1:8080",
        "--raster",
        String(profile.stream.raster),
        "--bitrate",
        String(profile.stream.bitrate),
        "--audio",
        "--foveation",
        profile.stream.foveation,
        "--no-trace",
      ],
      false,
      rounds,
    );
    await ready(loopback(8080) + "/api/status");
    const status = await (
      await fetch(loopback(8080) + "/api/status", { signal: AbortSignal.timeout(3000) })
    ).json();
    if (new URL(status.activeURL).origin !== local.EXAM_DEMO_URL) throw Error("Unexpected host target");
    const bridge = launch("Speech bridge", process.execPath, ["voice-bridge.mjs"], true);
    // The Go host flushes response headers on subscribe, before any Quest mic data.
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error("Microphone stream subscription timed out")), 15000);
      const done = () => {
        clearTimeout(deadline);
        bridge.off("close", ended);
        bridge.off("message", received);
      };
      function ended() {
        done();
        reject(Error("Speech bridge stopped before subscription"));
      }
      function received(message) {
        if (message === "mic-subscribed") {
          done();
          resolve();
        }
      }
      bridge.on("message", received);
      bridge.once("close", ended);
    });
    console.log("Clinical services ready. Run npm run quest with the Quest connected by USB.");
  }
  main().catch((error) => {
    if (!stopping) {
      console.error(error.message);
      close(1);
    }
  });
}
