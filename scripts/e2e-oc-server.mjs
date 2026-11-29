#!/usr/bin/env node
/**
 * llama-sync live-verification scratch lifecycle (testing.md §3.1, §3.2).
 *
 * Brings up (or adopts, stops, wipes) the isolated opencode instance that
 * live verification runs against: `opencode serve --service` on a
 * loopback port with **all four** XDG homes under the scratch root
 * (config, state, data, cache — the data root holds opencode's database
 * and the plugin's `ctx.storage` rows, so a shared data root would write
 * into the daily service's database; testing.md §3.1), with a single
 * plugin entry (this repo as a local-directory development entry) written
 * to the scratch config. By default the config has **no providers
 * section**: the plugin provisions the provider record itself from its
 * options (`options: { <id>: { url: <baseURL> } }`; design.md §7.1).
 * `--legacy-config` writes the pre-map config instead (a
 * `providers.<id>` entry plus the legacy flat plugin options with a
 * `providerID` key) to verify the back-compat path.
 *
 * Two provider modes, one at a time (the script configures one provider
 * per scratch — its readiness probe watches a single provider id):
 *
 *   --provider <id>=<baseURL>   the real verification service; the plugin
 *                               reads its inventory from it (read-only
 *                               probes only — the plugin never loads a
 *                               model).
 *   --mock                      a built-in mock llama.cpp router on
 *                               127.0.0.1:<mock-port> serving a fixed
 *                               model list and a props payload (default:
 *                               this repo's pre-b11944 fixture,
 *                               src/test/fixtures/router-props-loaded-
 *                               legacy.json — the degradation shape);
 *                               `--props <file>` overrides the payload.
 *                               Every mock request (plus any
 *                               Authorization header) is appended to
 *                               mock-requests.log; POST /__frame emits a
 *                               chosen SSE frame (default the wildcard
 *                               models_reload frame) to open streams.
 *
 * Ready means: the API answers AND the plugin has published the provider
 * (≥1 model visible under the provider id in /api/model) — the plugin
 * activates lazily on first provider/model traffic, which the script's
 * own readiness probe is what triggers (design.md §9.2).
 *
 * Idempotent and ownership-guarded: an already-running scratch on the
 * port is reused only when its XDG homes sit under the same scratch root
 * (and its recorded mode matches — otherwise: --restart); any other
 * process on the port is refused, never touched. The server generates
 * the Basic-auth password itself (opencode 2.4.1 ignores
 * OPENCODE_SERVER_PASSWORD) and persists it to
 * <scratch>/xdg/state/opencode/service.json; the script recovers it from
 * there and prints it (reused/adopted instances: service.json → manifest
 * → process environment).
 *
 * Dependency-free: Node ≥ 20, core modules only (fetch, net,
 * child_process, fs).
 *
 * Usage:
 *   node scripts/e2e-oc-server.mjs (--provider <id>=<baseURL> | --mock) [flags]
 *   node scripts/e2e-oc-server.mjs (--stop | --wipe)          # no provider
 *                                                               argument
 *
 *   --scratch <dir>       scratch root (default <repo>/tmp/e2e-oc-server,
 *                         the gitignored `tmp` directory at the repo
 *                         root)
 *   --port <n>            opencode port (default 8090, loopback only)
 *   --mock-port <n>       mock router port (default 8091)
 *   --props <file>        mock props payload (default: the repo's
 *                         router-props-loaded-legacy.json fixture)
 *   --bin <path>          opencode binary (default: $OPENCODE_BIN,
 *                         `opencode` on PATH, ~/.opencode/bin/opencode)
 *   --ready-timeout <ms>  plugin-publish readiness window (default 120000)
 *   --legacy-config       write the pre-map scratch config (a
 *                         providers.<id> entry + the legacy flat plugin
 *                         options) instead of the provisioned form —
 *                         verifies the back-compat path
 *   --foreground          after ensuring up: tail serve.log; Ctrl-C
 *                         detaches (the scratch keeps running)
 *   --restart             stop the running scratch first, then start
 *   --stop                stop the scratch (opencode + mock router), keep
 *                         the tree, exit 0
 *   --wipe                stop, then delete the scratch root (refused
 *                         when the root was not created by this script)
 *
 * Exit codes: 0 up/stopped · 1 readiness failure (the server is up but
 * the plugin never published — log tail printed) · 2 setup failure
 * (port held by a foreign process, mode drift, binary not found,
 * spawn/adopt failure).
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TAG = "[e2e-oc-server]";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PROPS = path.join(REPO_ROOT, "src", "test", "fixtures", "router-props-loaded-legacy.json");
const fail = (code, msg) => {
  console.error(`${TAG} FAIL: ${msg}`);
  process.exit(code);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── argv ─────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
};
const has = (name) => argv.includes(name);

if (has("--serve-mock")) {
  // Internal: the detached mock-router child (spawned by the parent with
  // --port/--props/--log plus the scratch XDG homes in its environment).
  const mockReqLogPath = arg("--log", path.join(REPO_ROOT, "tmp", "mock-requests.log"));
  fs.mkdirSync(path.dirname(mockReqLogPath), { recursive: true });
  runMockServer(
    Number(arg("--port", "8091")),
    arg("--props", DEFAULT_PROPS),
    mockReqLogPath,
  );
  // The server keeps the event loop alive; suspend here so none of the
  // parent's argv validation below runs.
  await new Promise(() => {});
}

const opts = {
  scratch: arg("--scratch", path.join(REPO_ROOT, "tmp", "e2e-oc-server")),
  port: Number(arg("--port", "8090")),
  mockPort: Number(arg("--mock-port", "8091")),
  props: arg("--props", DEFAULT_PROPS),
  bin: arg("--bin", process.env.OPENCODE_BIN ?? null),
  readyTimeout: Number(arg("--ready-timeout", "120000")),
  foreground: has("--foreground"),
  restart: has("--restart"),
  stop: has("--stop"),
  wipe: has("--wipe"),
  legacyConfig: has("--legacy-config"),
};
if (!Number.isInteger(opts.port) || opts.port <= 0) fail(2, "--port must be a positive integer");
if (!Number.isInteger(opts.mockPort) || opts.mockPort <= 0) fail(2, "--mock-port must be a positive integer");

const xdg = {
  config: path.join(opts.scratch, "xdg", "config"),
  state: path.join(opts.scratch, "xdg", "state"),
  data: path.join(opts.scratch, "xdg", "data"),
  cache: path.join(opts.scratch, "xdg", "cache"),
};
const configPath = path.join(xdg.config, "opencode", "opencode.jsonc");
const serviceJsonPath = path.join(xdg.state, "opencode", "service.json");
const manifestPath = path.join(opts.scratch, "manifest.json");
const logFile = path.join(opts.scratch, "serve.log");
const mockLog = path.join(opts.scratch, "mock-router.log");
const mockReqLog = path.join(opts.scratch, "mock-requests.log");

// --stop / --wipe need no provider argument: they act on port ownership
// plus the recorded manifest, whatever mode the scratch is in.
if (opts.stop || opts.wipe) {
  const m = readManifest();
  stopAll();
  if (opts.wipe) {
    if (!m) {
      fail(2, `no e2e manifest in ${opts.scratch} — refusing to wipe a directory this script did not create`);
    }
    fs.rmSync(opts.scratch, { recursive: true, force: true });
    console.log(`${TAG} wiped ${opts.scratch}`);
  }
  process.exit(0);
}

const providerArg = arg("--provider", null);
const mockMode = has("--mock");
if (mockMode === (providerArg !== null)) fail(2, "exactly one of --provider <id>=<baseURL> or --mock is required");
if (providerArg && !providerArg.includes("=")) fail(2, "--provider takes <id>=<baseURL>");
const providerID = mockMode ? "mock" : providerArg.split("=")[0];
const baseURL = mockMode ? `http://127.0.0.1:${opts.mockPort}/v1` : providerArg.split("=").slice(1).join("=");
const mode = mockMode ? "mock" : "provider";
const configStyle = opts.legacyConfig ? "legacy" : "provisioned";

// ── helpers ──────────────────────────────────────────────────────────────

/** Process listening on the port ({ pid, name }) or null. */
function pidOnPort(port) {
  let out;
  try {
    out = execFileSync("ss", ["-tlnp"], { encoding: "utf8" });
  } catch {
    return null;
  }
  const line = out
    .split("\n")
    .find((l) => l.startsWith("LISTEN") && new RegExp(`:${port}(\\s|$)`).test(l));
  if (!line) return null;
  const pid = (line.match(/pid=(\d+)/) ?? [])[1];
  const name = (line.match(/\(\("([^"]+)",pid=/) ?? [])[1];
  return pid ? { pid: Number(pid), name: name ?? "?" } : null;
}

/** One value from /proc/<pid>/environ, or null. */
function readEnv(pid, key) {
  try {
    const env = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
    const entry = env.split("\0").find((e) => e.startsWith(key + "="));
    return entry ? entry.slice(key.length + 1) : null;
  } catch {
    return null;
  }
}

/**
 * True when the process is our scratch: its XDG homes sit under the
 * scratch root (the mock router inherits them too). Anything else on the
 * port is foreign and must never be touched.
 */
function underRoot(p) {
  return p === opts.scratch || p.startsWith(opts.scratch + path.sep);
}
function isScratchProcess(pid) {
  const st = readEnv(pid, "XDG_STATE_HOME");
  const data = readEnv(pid, "XDG_DATA_HOME");
  return (st !== null && underRoot(st)) || (data !== null && underRoot(data));
}

/** The environment every child (opencode, mock router) runs with. */
function scratchEnv() {
  return {
    ...process.env,
    XDG_CONFIG_HOME: xdg.config,
    XDG_STATE_HOME: xdg.state,
    XDG_DATA_HOME: xdg.data,
    XDG_CACHE_HOME: xdg.cache,
  };
}

/** The server-generated Basic-auth password from service.json, or null. */
function readServicePassword() {
  try {
    const svc = JSON.parse(fs.readFileSync(serviceJsonPath, "utf8"));
    return typeof svc.password === "string" && svc.password ? svc.password : null;
  } catch {
    return null;
  }
}

/** service.json is written by `serve --service` at boot; wait for it. */
async function waitForServicePassword() {
  const deadline = Date.now() + 15000;
  for (;;) {
    const pw = readServicePassword();
    if (pw) return pw;
    if (Date.now() > deadline)
      fail(2, `service.json never appeared at ${serviceJsonPath} — serve.log tail:\n${logTail(logFile)}`);
    await sleep(250);
  }
}

function readManifest() {
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return null;
  }
}

function writeManifest(m) {
  fs.mkdirSync(opts.scratch, { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2) + "\n");
}

/** Poll until the URL answers; any status (even 401) proves it is up. */
async function waitForHttp(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url);
      await res.body?.cancel();
      return res.status;
    } catch {
      if (Date.now() > deadline) throw new Error(`${label} not ready after ${timeoutMs} ms (${url})`);
      await sleep(250);
    }
  }
}

function logTail(file, lines = 15) {
  try {
    return fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "(no log)";
  }
}

/**
 * Poll /api/model until ≥1 model is published under the provider id.
 * This first call is also what triggers the plugin's lazy activation
 * (design.md §9.2).
 */
async function waitUntilPublished(auth) {
  const deadline = Date.now() + opts.readyTimeout;
  for (;;) {
    let n = 0;
    try {
      const res = await fetch(`http://127.0.0.1:${opts.port}/api/model`, {
        headers: { authorization: auth },
      });
      if (res.ok) {
        const body = await res.json();
        n = (body.data ?? []).filter((m) => m.providerID === providerID).length;
      }
    } catch {
      // server not answering yet
    }
    if (n > 0) return n;
    if (Date.now() > deadline) {
      fail(
        1,
        `the server is up but the plugin never published ${providerID} within ${opts.readyTimeout} ms — serve.log tail:\n${logTail(logFile)}`,
      );
    }
    await sleep(1000);
  }
}

function resolveBin() {
  if (opts.bin) return opts.bin;
  try {
    return execFileSync("which", ["opencode"], { encoding: "utf8" }).trim();
  } catch {
    /* not on PATH */
  }
  const home = path.join(os.homedir(), ".opencode", "bin", "opencode");
  if (fs.existsSync(home)) return home;
  fail(2, "no opencode binary found — pass --bin <path> or set OPENCODE_BIN");
}

/**
 * Reused/adopted instance: the server-generated password from
 * service.json, else the manifest's, else the process environment's.
 */
function recoverPassword(pid, manifestPassword) {
  const pw = readServicePassword() ?? manifestPassword ?? (pid ? readEnv(pid, "OPENCODE_SERVER_PASSWORD") : null);
  if (!pw) {
    fail(2, "could not recover the Basic-auth password from the running instance — re-run with --restart");
  }
  return pw;
}

function writeConfig() {
  // Provisioned form (default): no providers section — the plugin
  // provisions the provider record itself from its options (design.md
  // §7.1). Legacy form: the pre-map config (a providers entry plus the
  // flat options with a providerID key), for back-compat verification.
  const cfg =
    configStyle === "legacy"
      ? {
          providers: {
            [providerID]: {
              name: providerID,
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { baseURL },
            },
          },
          plugins: [{ package: REPO_ROOT, options: { providerID } }],
        }
      : {
          plugins: [{ package: REPO_ROOT, options: { [providerID]: { url: baseURL } } }],
        };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n");
}

// ── mock router (built in; see --serve-mock) ─────────────────────────────

function runMockServer(port, propsPath, reqLogPath) {
  let props;
  try {
    props = JSON.parse(fs.readFileSync(propsPath, "utf8"));
  } catch (e) {
    fail(2, `mock props payload ${propsPath} unreadable: ${e.message}`);
  }
  const models = {
    data: [
      {
        id: "mock-model",
        status: {
          value: "loaded",
          args: ["/usr/local/bin/llama-server", "--alias", "mock-model", "--ctx-size", "160000"],
        },
        created: 1790803842,
      },
    ],
  };
  const sseClients = new Set();
  const log = (line) => fs.appendFileSync(reqLogPath, `${line}\n`);
  const stamp = () => new Date().toTimeString().slice(0, 8);

  function send(sock, status, body, headers = { "content-type": "application/json", connection: "close" }) {
    const data = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    sock.write(
      `HTTP/1.1 ${status}\r\n` +
        Object.entries({ ...headers, "content-length": String(data.length) })
          .map(([k, v]) => `${k}: ${v}`)
          .join("\r\n") +
        "\r\n\r\n",
    );
    sock.end(data);
  }

  function route(sock, method, rawPath, body, auth) {
    const p = new URL(rawPath, "http://127.0.0.1").pathname;
    log(`${stamp()} ${method} ${rawPath}${auth ? ` [authorization: ${auth}]` : ""}`);
    if (method === "GET" && (p === "/v1/models" || p === "/models" || p === "/health")) {
      send(sock, 200, p === "/health" ? { ok: true } : models);
      return;
    }
    if (method === "GET" && p === "/props") {
      send(sock, 200, props);
      return;
    }
    if (method === "POST" && p === "/__frame") {
      // Body is one frame object; missing/malformed → the default frame.
      let frame = null;
      if (body) {
        try {
          const parsed = JSON.parse(body);
          if (parsed && typeof parsed === "object") frame = parsed;
        } catch {
          /* malformed body → default frame */
        }
      }
      if (frame === null) frame = { model: "*", event: "models_reload" };
      const payload = `data: ${JSON.stringify(frame)}\n\n`;
      for (const c of sseClients) c.write(payload);
      send(sock, 202, { emitted: sseClients.size });
      return;
    }
    if (method === "GET" && p === "/models/sse") {
      sock.write("HTTP/1.1 200\r\ncontent-type: text/event-stream\r\nconnection: keep-alive\r\n\r\n");
      sseClients.add(sock);
      sock.on("close", () => sseClients.delete(sock));
      return;
    }
    send(sock, 404, { error: "not found" });
  }

  const srv = net.createServer((sock) => {
    // A client (or an HTTP client's keep-alive pool) may RST at any time;
    // a per-connection error must never take the whole mock down.
    sock.on("error", (e) => {
      sseClients.delete(sock);
      log(`${stamp()} ERROR ${e.code ?? e.message}`);
    });
    // Requests may arrive split across chunks (or more than one per
    // chunk), so buffer until headers + content-length are complete.
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let sep;
      while ((sep = buf.indexOf("\r\n\r\n")) >= 0) {
        const head = buf.slice(0, sep);
        const [line] = head.split("\r\n");
        const [method, rawPath] = line.split(" ");
        if (!method || !rawPath) {
          sock.destroy();
          return;
        }
        const len = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
        if (buf.length < sep + 4 + len) break; // body not complete yet
        const body = buf.slice(sep + 4, sep + 4 + len);
        buf = buf.slice(sep + 4 + len);
        const auth =
          head.split("\r\n").find((l) => /^authorization:\s*/i.test(l))?.replace(/^authorization:\s*/i, "") ?? null;
        try {
          route(sock, method, rawPath, body, auth);
        } catch (e) {
          log(`${stamp()} ERROR ${e.code ?? e.message}`);
          sock.destroy();
          return;
        }
        if (sseClients.has(sock)) break; // SSE stream: no further requests
      }
    });
  });
  srv.on("error", (e) => {
    log(`${stamp()} ERROR ${e.message}`);
    process.exit(1);
  });
  srv.listen(port, "127.0.0.1");
}

// ── stop ─────────────────────────────────────────────────────────────────

function stopProcess(pid, label) {
  console.log(`${TAG} stopping ${label} (pid ${pid})…`);
  try {
    process.kill(pid, "SIGTERM");
  } catch (e) {
    fail(2, `SIGTERM to ${label} failed: ${e.message}`);
  }
  const end = Date.now() + 10000;
  while (process_alive(pid) && Date.now() < end) {
    // Busy-wait is deliberate: the SIGKILL fallback needs a synchronous
    // wait, and it runs at most ~10 s.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  }
  if (process_alive(pid)) {
    console.log(`${TAG} still up after SIGTERM — SIGKILL`);
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}

function process_alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopAll() {
  const opencode = pidOnPort(opts.port);
  if (opencode) {
    if (!isScratchProcess(opencode.pid)) {
      fail(2, `pid ${opencode.pid} (${opencode.name}) on :${opts.port} is not a scratch under ${opts.scratch} — stop it manually`);
    }
    stopProcess(opencode.pid, "opencode");
  } else {
    console.log(`${TAG} nothing listening on :${opts.port} — nothing to stop`);
  }
  const mock = pidOnPort(opts.mockPort);
  if (mock) {
    if (isScratchProcess(mock.pid)) stopProcess(mock.pid, "mock router");
    else console.log(`${TAG} pid ${mock.pid} on :${opts.mockPort} is not scratch-managed — left running`);
  }
}

// ── start ────────────────────────────────────────────────────────────────

function spawnDetached(cmd, args, env, logPath) {
  const fd = fs.openSync(logPath, "a");
  const child = spawn(cmd, args, {
    detached: true,
    stdio: ["ignore", fd, fd],
    env,
  });
  child.unref();
  fs.closeSync(fd);
  return child.pid;
}

/** Spawn the built-in mock router detached; returns its pid. */
function spawnMock() {
  return spawnDetached(
    process.execPath,
    [
      fileURLToPath(import.meta.url),
      "--serve-mock",
      "--port",
      String(opts.mockPort),
      "--props",
      opts.props,
      "--log",
      mockReqLog,
    ],
    scratchEnv(),
    mockLog,
  );
}

/** Spawn the built-in mock router detached and wait until it answers. */
async function ensureMock(label) {
  const mockPid = spawnMock();
  await waitForHttp(`http://127.0.0.1:${opts.mockPort}/health`, 5000, "mock router").catch((e) =>
    fail(2, `${e.message} — mock-router.log tail:\n${logTail(mockLog)}`),
  );
  console.log(`${TAG} mock router ${label} on 127.0.0.1:${opts.mockPort} (pid ${mockPid})`);
  return mockPid;
}

async function startFresh() {
  for (const d of Object.values(xdg)) fs.mkdirSync(d, { recursive: true });
  writeConfig();
  const bin = resolveBin();
  const mockPid = mockMode ? await ensureMock("up") : null;
  const pid = spawnDetached(
    bin,
    ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(opts.port)],
    scratchEnv(),
    logFile,
  );
  console.log(`${TAG} scratch opencode starting (pid ${pid}, :${opts.port})`);
  await waitForHttp(`http://127.0.0.1:${opts.port}/api/provider`, 30000, "opencode server").catch((e) => {
    fail(2, `${e.message} — serve.log tail:\n${logTail(logFile)}`);
  });
  const pw = await waitForServicePassword();
  writeManifest({
    tool: "llama-sync-e2e-oc-server",
    mode,
    providerID,
    baseURL,
    configStyle,
    port: opts.port,
    mockPort: opts.mockPort,
    props: mockMode ? opts.props : null,
    bin,
    pid,
    mockPid,
    password: pw,
    createdAt: new Date().toISOString(),
  });
  const auth = `Basic ${Buffer.from(`opencode:${pw}`).toString("base64")}`;
  const n = await waitUntilPublished(auth);
  return { pid, pw, models: n };
}

// ── main ─────────────────────────────────────────────────────────────────

let running = pidOnPort(opts.port);
let reused = false;
let pw = null;
let pid = null;
let models = 0;

if (opts.restart && running) {
  if (!isScratchProcess(running.pid)) {
    fail(2, `pid ${running.pid} (${running.name}) on :${opts.port} is not a scratch under ${opts.scratch} — stop it manually`);
  }
  stopAll();
  // stopAll left the port free and the pid dead (isScratchProcess cannot
  // read a dead process's environ) — continue into a fresh start.
  running = null;
}

if (running) {
  if (!isScratchProcess(running.pid)) {
    fail(2, `pid ${running.pid} (${running.name}) on :${opts.port} is not a scratch under ${opts.scratch} — use --port or stop it manually`);
  }
  const m = readManifest();
  if (
    m &&
    (m.mode !== mode ||
      m.providerID !== providerID ||
      m.baseURL !== baseURL ||
      m.port !== opts.port ||
      m.configStyle !== configStyle)
  ) {
    fail(
      2,
      `the running scratch is in ${m.mode} mode for provider "${m.providerID}" (config: ${m.configStyle ?? "provisioned"}) — re-run with --restart for ${mode} mode (config: ${configStyle})`,
    );
  }
  pw = recoverPassword(running.pid, m?.password ?? null);
  pid = running.pid;
  reused = true;
  console.log(
    `${TAG} scratch already running (pid ${pid}, :${opts.port}) — reusing${m ? "" : " (adopted: no e2e manifest; writing one)"}`,
  );
  if (!m) {
    writeManifest({
      tool: "llama-sync-e2e-oc-server",
      mode,
      providerID,
      baseURL,
      configStyle,
      port: opts.port,
      mockPort: opts.mockPort,
      props: mockMode ? opts.props : null,
      bin: null,
      pid,
      mockPid: null,
      password: pw,
      createdAt: new Date().toISOString(),
    });
  }
  if (mockMode) {
    // The mock router is a separate child process and may have gone away;
    // the scratch config still points at it, so bring it back if it is down.
    const mockLive = pidOnPort(opts.mockPort);
    if (mockLive && !isScratchProcess(mockLive.pid)) {
      fail(2, `pid ${mockLive.pid} (${mockLive.name}) on :${opts.mockPort} is not scratch-managed — stop it and re-run`);
    }
    if (!mockLive) {
      await ensureMock("restarted");
    }
  }
  const auth = `Basic ${Buffer.from(`opencode:${pw}`).toString("base64")}`;
  models = await waitUntilPublished(auth);
} else {
  ({ pid, pw, models } = await startFresh());
}

// ── summary ──────────────────────────────────────────────────────────────

console.log("");
console.log(`${TAG} ── scratch ready ──`);
console.log(`${TAG}   api             : http://127.0.0.1:${opts.port}  (pid ${pid}, ${reused ? "reused" : "fresh"})`);
console.log(`${TAG}   basic auth      : opencode / ${pw}`);
console.log(`${TAG}   provider        : ${providerID} → ${baseURL}` + (mockMode ? `  (props: ${opts.props})` : ""));
console.log(`${TAG}   models visible  : ${models} (published by the plugin)`);
if (mockMode) console.log(`${TAG}   mock requests   : tail -f ${mockReqLog}`);
console.log(`${TAG}   log             : tail -f ${logFile}`);
console.log(
  `${TAG}   probe           : curl -su opencode:${pw} http://127.0.0.1:${opts.port}/api/model | jq '.data[] | select(.providerID=="${providerID}")'`,
);
console.log(`${TAG}   stop            : node scripts/e2e-oc-server.mjs --stop`);

if (opts.foreground) {
  console.log(`${TAG} foreground: tailing ${logFile} (Ctrl-C detaches — the scratch keeps running)…`);
  let off = 0;
  try {
    off = fs.statSync(logFile).size;
  } catch {
    /* log not written yet */
  }
  const tick = () => {
    try {
      const size = fs.statSync(logFile).size;
      if (size > off) {
        const fd = fs.openSync(logFile, "r");
        const buf = Buffer.alloc(size - off);
        fs.readSync(fd, buf, 0, buf.length, off);
        fs.closeSync(fd);
        process.stdout.write(buf);
        off = size;
      } else if (size < off) {
        off = size; // rotated/truncated
      }
    } catch {
      /* transient — keep polling */
    }
  };
  const timer = setInterval(tick, 500);
  process.on("SIGINT", () => {
    clearInterval(timer);
    process.exit(0);
  });
} else {
  process.exit(0);
}
