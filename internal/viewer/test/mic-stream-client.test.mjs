// mic-stream-client.test.mjs — spawns the real example client against a
// node:http mock on 127.0.0.1 (ephemeral port) and checks --raw behaviour
// when the stdout consumer is well-behaved, exits early, or stalls.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

const scriptPath = fileURLToPath(
  new URL("../../../examples/mic-stream-client.mjs", import.meta.url),
);
const TOKEN = "test-token-must-not-be-printed";
const CONTENT_TYPE = "audio/L16; rate=16000; channels=1";

async function startMock(handler, options = {}) {
  const handlerFn = (req, res) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(() => {
        if (!res.headersSent) res.writeHead(500);
        if (!res.writableEnded) res.end();
      });
  };
  const server = options.key
    ? createHttpsServer({ key: options.key, cert: options.cert }, handlerFn)
    : createServer(handlerFn);
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("clientError", (_err, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    baseUrl: `${options.key ? "https" : "http"}://127.0.0.1:${port}`,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function spawnClient(args, nodeArgs = []) {
  const env = { ...process.env, OPENCLOUDXR_TOKEN: TOKEN };
  delete env.NODE_EXTRA_CA_CERTS;
  const child = spawn(process.execPath, [...nodeArgs, scriptPath, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stderr.on("error", () => {});
  child.stdout.on("error", () => {});
  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  child.once("error", () => {});
  return { child, stderr: () => stderr, exitPromise };
}

function killIfRunning(child) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
}

async function waitForExit(client, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      client.exitPromise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`client did not exit within ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } catch (err) {
    killIfRunning(client.child);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Streams `chunk` until the client goes away, honouring drain the way a
// well-behaved server would; onChunk (if given) counts bytes handed to
// write() so tests can bound how much a stalled client let through.
async function pumpForever(res, chunk, onChunk) {
  let stopped = false;
  res.on("close", () => {
    stopped = true;
  });
  while (!stopped && !res.destroyed && !res.writableEnded) {
    let ok;
    try {
      onChunk?.(chunk.length);
      ok = res.write(chunk);
    } catch {
      break;
    }
    if (!ok) {
      try {
        await once(res, "drain");
      } catch {
        break;
      }
    } else {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

function assertNoLeakOrStack(stderr) {
  assert.equal(stderr.includes(TOKEN), false, "token leaked to stderr");
  assert.doesNotMatch(stderr, /EPIPE|Unhandled/);
  assert.doesNotMatch(stderr, /\n\s+at\s+\S+/);
}

async function getUnusedPort() {
  const server = createTcpServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(() => resolve()));
  return port;
}

test(
  "raw bytes match across odd-sized chunks (odd trailing byte dropped); server end before --duration exits 1",
  { timeout: 15000 },
  async () => {
    const payload = Buffer.alloc(10001);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 97 + 13) & 0xff;
    const expected = payload.subarray(0, payload.length - (payload.length % 2));
    let seenAuth;
    let seenUrl;
    const mock = await startMock(async (req, res) => {
      seenAuth = req.headers.authorization;
      seenUrl = req.url;
      res.writeHead(200, { "content-type": CONTENT_TYPE });
      const sizes = [1, 3, 2, 7, 1024, 5, 333, 1, 64];
      let offset = 0;
      let n = 0;
      while (offset < payload.length) {
        const size = sizes[n++ % sizes.length];
        const chunk = payload.subarray(offset, offset + size);
        offset += chunk.length;
        if (!res.write(chunk)) await once(res, "drain").catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      res.end();
    });
    const client = spawnClient([
      "--raw",
      `--url=${mock.baseUrl}`,
      "--duration=10",
    ]);
    const chunks = [];
    client.child.stdout.on("data", (chunk) => chunks.push(chunk));
    try {
      const { code, signal } = await waitForExit(client, 10000);
      assert.equal(signal, null, client.stderr());
      // The mock ends the body long before --duration=10 elapses, which is
      // now reported as a server-ended stream rather than a clean finish.
      assert.equal(code, 1, client.stderr());
      assert.match(client.stderr(), /^mic stream ended by server$/m);
      assert.deepEqual(Buffer.concat(chunks), Buffer.from(expected));
      assert.equal(seenAuth, `Bearer ${TOKEN}`);
      assert.match(seenUrl, /^\/api\/mic\/stream\?rate=16000$/);
      assertNoLeakOrStack(client.stderr());
    } finally {
      killIfRunning(client.child);
      await mock.close();
    }
  },
);

test(
  "early consumer exit exits 0 silently (EPIPE handled)",
  { timeout: 15000 },
  async () => {
    const mock = await startMock(async (req, res) => {
      res.writeHead(200, { "content-type": CONTENT_TYPE });
      await pumpForever(res, Buffer.alloc(64 * 1024, 0x2a));
    });
    const client = spawnClient(["--raw", `--url=${mock.baseUrl}`]);
    let received = 0;
    let gone = false;
    client.child.stdout.on("data", (chunk) => {
      received += chunk.length;
      if (!gone && received >= 1000) {
        gone = true;
        // Simulate `| head -c 1000`: the consumer vanishes mid-stream.
        client.child.stdout.destroy();
      }
    });
    try {
      const { code, signal } = await waitForExit(client, 8000);
      assert.equal(gone, true);
      assert.equal(signal, null, client.stderr());
      assert.equal(code, 0, client.stderr());
      assertNoLeakOrStack(client.stderr());
    } finally {
      killIfRunning(client.child);
      await mock.close();
    }
  },
);

// Which error a vanished reader causes depends on the platform and on timing, so
// force each one instead of waiting for it to happen.
for (const [errorCode, wantExit] of [
  ["EPIPE", 0],
  ["ENOTCONN", 0],
  ["ECONNRESET", 0],
  ["EIO", 1],
]) {
  test(
    `stdout write failing with ${errorCode} exits ${wantExit}`,
    { timeout: 15000 },
    async () => {
      const mock = await startMock(async (req, res) => {
        res.writeHead(200, { "content-type": CONTENT_TYPE });
        await pumpForever(res, Buffer.alloc(4096, 0x2a));
      });
      const preload = `process.stdout._write = (chunk, encoding, done) =>
        done(Object.assign(new Error("write ${errorCode}"), { code: "${errorCode}" }));`;
      const client = spawnClient(
        ["--raw", `--url=${mock.baseUrl}`],
        [`--import=data:text/javascript,${encodeURIComponent(preload)}`],
      );
      client.child.stdout.resume();
      try {
        const { code, signal } = await waitForExit(client, 8000);
        assert.equal(signal, null, client.stderr());
        assert.equal(code, wantExit, client.stderr());
        assert.equal(client.stderr().includes("mic stream error"), wantExit === 1);
        assertNoLeakOrStack(client.stderr());
      } finally {
        killIfRunning(client.child);
        await mock.close();
      }
    },
  );
}

test(
  "stalled consumer: --duration still exits on time and server sends stay bounded",
  { timeout: 15000 },
  async () => {
    let sentBytes = 0;
    const mock = await startMock(async (req, res) => {
      res.writeHead(200, { "content-type": CONTENT_TYPE });
      await pumpForever(res, Buffer.alloc(16 * 1024, 0x5a), (n) => {
        sentBytes += n;
      });
    });
    const startedAt = Date.now();
    const client = spawnClient([
      "--raw",
      `--url=${mock.baseUrl}`,
      "--duration=2",
    ]);
    // Never read stdout: the consumer has stalled. Without drain handling
    // the client would keep consuming the HTTP body into memory and this
    // mock (which itself honours drain) could send unbounded bytes.
    client.child.stdout.pause();
    try {
      const { code, signal } = await waitForExit(client, 8000);
      const elapsed = Date.now() - startedAt;
      assert.equal(signal, null, client.stderr());
      assert.equal(code, 0, client.stderr());
      assert.ok(elapsed >= 1800, `exited too early: ${elapsed}ms`);
      assert.ok(elapsed < 5000, `exited too late: ${elapsed}ms`);
      assert.ok(sentBytes > 0, "mock never sent anything");
      // Only pipe/socket buffers' worth can be in flight once the client
      // waits for drain; an unthrottled loopback mock sends far more.
      assert.ok(
        sentBytes < 8 * 1024 * 1024,
        `server sent ${sentBytes} bytes despite stalled consumer`,
      );
      assertNoLeakOrStack(client.stderr());
    } finally {
      killIfRunning(client.child);
      await mock.close();
    }
  },
);

test(
  "SIGINT while stdout is stalled exits 130 instead of hanging",
  { timeout: 15000 },
  async () => {
    let sentBytes = 0;
    const mock = await startMock(async (req, res) => {
      res.writeHead(200, { "content-type": CONTENT_TYPE });
      await pumpForever(res, Buffer.alloc(16 * 1024, 0x5a), (n) => {
        sentBytes += n;
      });
    });
    const client = spawnClient(["--raw", `--url=${mock.baseUrl}`]);
    client.child.stdout.pause();
    try {
      // Let the pipe fill and the client settle into its drain wait.
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.ok(sentBytes > 0, "mock never sent anything");
      client.child.kill("SIGINT");
      const { code, signal } = await waitForExit(client, 8000);
      assert.equal(signal, null, client.stderr());
      assert.equal(code, 130, client.stderr());
      assert.match(client.stderr(), /^stopped$/m);
      assert.ok(
        sentBytes < 8 * 1024 * 1024,
        `server sent ${sentBytes} bytes despite stalled consumer`,
      );
      assertNoLeakOrStack(client.stderr());
    } finally {
      killIfRunning(client.child);
      await mock.close();
    }
  },
);

test("HTTP 401 exits 1", { timeout: 15000 }, async () => {
  const mock = await startMock(async (req, res) => {
    res.writeHead(401);
    res.end();
  });
  const client = spawnClient(["--raw", `--url=${mock.baseUrl}`]);
  const chunks = [];
  client.child.stdout.on("data", (chunk) => chunks.push(chunk));
  try {
    const { code, signal } = await waitForExit(client, 8000);
    assert.equal(signal, null, client.stderr());
    assert.equal(code, 1, client.stderr());
    assert.match(client.stderr(), /HTTP 401/);
    assert.equal(Buffer.concat(chunks).length, 0);
    assertNoLeakOrStack(client.stderr());
  } finally {
    killIfRunning(client.child);
    await mock.close();
  }
});

test(
  "connection refused exits 1 with ECONNREFUSED on one stderr line",
  { timeout: 15000 },
  async () => {
    const port = await getUnusedPort();
    const client = spawnClient([
      "--raw",
      `--url=http://127.0.0.1:${port}`,
    ]);
    const chunks = [];
    client.child.stdout.on("data", (chunk) => chunks.push(chunk));
    try {
      const { code, signal } = await waitForExit(client, 8000);
      assert.equal(signal, null, client.stderr());
      assert.equal(code, 1, client.stderr());
      assert.match(client.stderr(), /^mic stream error:.*ECONNREFUSED.*$/m);
      assert.doesNotMatch(client.stderr(), /NODE_EXTRA_CA_CERTS/);
      assert.equal(Buffer.concat(chunks).length, 0);
      assertNoLeakOrStack(client.stderr());
    } finally {
      killIfRunning(client.child);
    }
  },
);

test(
  "untrusted certificate exits 1 with cert code and NODE_EXTRA_CA_CERTS hint",
  { timeout: 30000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mic-stream-cert-"));
    let mock;
    try {
      const keyPath = join(dir, "key.pem");
      const certPath = join(dir, "cert.pem");
      try {
        await execFileAsync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            keyPath,
            "-out",
            certPath,
            "-days",
            "1",
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
          ],
          { timeout: 20000 },
        );
      } catch (err) {
        if (err?.code === "ENOENT") {
          t.skip("openssl not available to generate a runtime test certificate");
          return;
        }
        throw err;
      }
      const [key, cert] = await Promise.all([
        readFile(keyPath),
        readFile(certPath),
      ]);
      mock = await startMock(
        async (req, res) => {
          res.writeHead(200, { "content-type": CONTENT_TYPE });
          res.end(Buffer.alloc(64));
        },
        { key, cert },
      );
      const client = spawnClient(["--raw", `--url=${mock.baseUrl}`]);
      const chunks = [];
      client.child.stdout.on("data", (chunk) => chunks.push(chunk));
      try {
        const { code, signal } = await waitForExit(client, 8000);
        assert.equal(signal, null, client.stderr());
        assert.equal(code, 1, client.stderr());
        assert.match(
          client.stderr(),
          /DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE/,
        );
        assert.match(
          client.stderr(),
          /NODE_EXTRA_CA_CERTS=<clinic-config>\/ca\.crt/,
        );
        // The hint must sit on the same single error line as the code.
        assert.match(client.stderr(), /^mic stream error:.*$/m);
        assert.equal(
          client
            .stderr()
            .split(/\r?\n/)
            .filter((line) => line.includes("mic stream error:")).length,
          1,
        );
        assert.equal(Buffer.concat(chunks).length, 0);
        assertNoLeakOrStack(client.stderr());
      } finally {
        killIfRunning(client.child);
      }
    } finally {
      await mock?.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "server-ended stream without --duration exits 1",
  { timeout: 15000 },
  async () => {
    const payload = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
    const mock = await startMock(async (req, res) => {
      res.writeHead(200, { "content-type": CONTENT_TYPE });
      res.end(payload);
    });
    const client = spawnClient(["--raw", `--url=${mock.baseUrl}`]);
    const chunks = [];
    client.child.stdout.on("data", (chunk) => chunks.push(chunk));
    try {
      const { code, signal } = await waitForExit(client, 8000);
      assert.equal(signal, null, client.stderr());
      assert.equal(code, 1, client.stderr());
      assert.match(client.stderr(), /^mic stream ended by server$/m);
      assert.deepEqual(Buffer.concat(chunks), payload);
      assertNoLeakOrStack(client.stderr());
    } finally {
      killIfRunning(client.child);
      await mock.close();
    }
  },
);

test(
  "server-ended stream before --duration elapses exits 1",
  { timeout: 15000 },
  async () => {
    const payload = Buffer.from([9, 0, 8, 0, 7, 0]);
    const mock = await startMock(async (req, res) => {
      res.writeHead(200, { "content-type": CONTENT_TYPE });
      res.write(payload);
      setTimeout(() => res.end(), 50);
    });
    const client = spawnClient([
      "--raw",
      `--url=${mock.baseUrl}`,
      "--duration=10",
    ]);
    const chunks = [];
    client.child.stdout.on("data", (chunk) => chunks.push(chunk));
    try {
      const { code, signal } = await waitForExit(client, 8000);
      assert.equal(signal, null, client.stderr());
      assert.equal(code, 1, client.stderr());
      assert.match(client.stderr(), /^mic stream ended by server$/m);
      assert.deepEqual(Buffer.concat(chunks), payload);
      assertNoLeakOrStack(client.stderr());
    } finally {
      killIfRunning(client.child);
      await mock.close();
    }
  },
);
